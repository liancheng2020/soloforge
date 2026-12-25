import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot, isShortModelAlias } from "./crossModelIndependence.js";
import { parseUnifiedDiff, type ParsedDiffFileSummary, type ParsedUnifiedDiff } from "./diffParser.js";
import { redactText, redactUnknown } from "./redaction.js";
import type { SqliteStateStore } from "./stateStore.js";
import type {
  CandidateAuthorizationResult,
  CandidateRecord,
  CandidateStatus,
  EvidenceRecord,
  EvidenceType,
  ExecutionAttemptRecord,
  ExecutionNodeRecord,
  NodeDependencyRecord,
  NodeRole,
  NodeType,
  OrchestrationEventRecord,
  RequirementVersionRecord,
  TaskRecord,
} from "./stateTypes.js";
import {
  isIndependencePolicy,
  isRecord,
  isSafeRelativePosixPath,
  type CrossModelIndependenceReport,
  type IndependencePolicy,
  type NumberedAcceptanceCriterion,
} from "./types.js";
import {
  validateV02BDesignReportContent,
  validateV02BDeveloperReportContent,
  validateV02BReviewReportContent,
  validateV02BSealedTestPlanContent,
  validateV02BVerificationReportContent,
  type V02BIndependenceFacts,
} from "./v02bContracts.js";
import type {
  V02BMinimalFailureHandoff,
  V02BSealedTestPlan,
  V02BVerificationCaseResult,
  V02BVerificationReport,
} from "./v02bVerifier.js";
import { V02COrchestrator } from "./v02cOrchestrator.js";
import { inspectV02CHardChecks } from "./v02cPolicies.js";
import { isV02CFourRoleReport } from "./v02cReport.js";
import type {
  V02CDecisionRecord,
  V02CDisagreementRecord,
  V02CFailureObservation,
  V02CFourRoleReport,
  V02CHardCheckResult,
  V02CPlanRevisionRecord,
} from "./v02cTypes.js";
import { WorkbenchTaskError, type WorkbenchTaskService, type WorkbenchTaskView } from "./workbenchTaskService.js";

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_RAW_EVIDENCE_BYTES = 8 * 1024 * 1024;
const MAX_EVIDENCE_TEXT_CHARS = 120_000;

export type CriterionReviewStatus =
  | "passed"
  | "failed"
  | "insufficient_evidence"
  | "not_executed"
  | "invalidated";

export type CandidateLifecycleRole =
  | "current_final"
  | "historical"
  | "superseded"
  | "invalidated"
  | "rejected";

export type EvidenceImpactScope = "final_candidate_critical" | "historical_non_critical";

export interface ReviewTimelineDependency {
  readonly dependsOnNodeId: string;
  readonly dependsOnNodeKey: string | null;
  readonly dependsOnNodeType: NodeType | null;
  readonly dependencyType: NodeDependencyRecord["dependencyType"];
  readonly requiredStatus: NodeDependencyRecord["requiredStatus"];
  readonly satisfied: boolean;
}

export interface ReviewTimelineAttempt {
  readonly attemptId: string;
  readonly attemptNo: number;
  readonly status: ExecutionAttemptRecord["status"];
  readonly executorKind: string;
  readonly executionMode: ExecutionAttemptRecord["executionMode"];
  readonly provenanceCategory: "mock_role" | "fake_cli_role" | "real_cli_role" | "programmatic_verifier";
  readonly provenanceLabel: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly modelVerificationStatus: ExecutionAttemptRecord["modelVerificationStatus"];
  readonly usageSource: ExecutionAttemptRecord["usageSource"];
  readonly billingMode: ExecutionAttemptRecord["billingMode"];
  readonly exitConfirmed: boolean | null;
  readonly artifactSealed: boolean;
  readonly failureCode: string | null;
  readonly errorSummary: string | null;
  readonly evidenceIds: readonly string[];
}

export interface ReviewTimelineNode {
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly nodeType: NodeType;
  readonly role: NodeRole;
  readonly actorCategory: "role_agent" | "programmatic_verifier";
  readonly requirementVersion: number;
  readonly round: number;
  readonly status: ExecutionNodeRecord["status"];
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly verificationPlanVersion: string | null;
  readonly isRework: boolean;
  readonly isSupplemental: boolean;
  readonly resultSummary: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly dependencies: readonly ReviewTimelineDependency[];
  readonly attempts: readonly ReviewTimelineAttempt[];
}

export interface ReviewEventHighlight {
  readonly seq: number;
  readonly eventId: string;
  readonly eventType: OrchestrationEventRecord["eventType"];
  readonly requirementVersion: number;
  readonly round: number | null;
  readonly nodeId: string | null;
  readonly candidateId: string | null;
  readonly processingResult: OrchestrationEventRecord["processingResult"];
  readonly summary: string;
  readonly createdAt: string;
}

export interface ReviewVerificationRun {
  readonly evidenceId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly isSupersededPlan: boolean;
  readonly integrityValid: boolean;
  readonly validationError: string | null;
  readonly status: string | null;
  readonly passed: boolean | null;
  readonly failureCode: string | null;
  readonly cleanReplayVerified: boolean | null;
  readonly protectedPathsUntouched: boolean | null;
  readonly totalTests: number | null;
  readonly passedTests: number | null;
  readonly failedTests: number | null;
  readonly durationMs: number | null;
  readonly summary: string | null;
  readonly sanitizedError: string | null;
  readonly cases: readonly V02BVerificationCaseResult[];
  readonly minimalFailureHandoff: V02BMinimalFailureHandoff | null;
  readonly createdAt: string;
}

export interface ReviewReviewerRun {
  readonly evidenceId: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly reviewId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly isSupersededPlan: boolean;
  readonly integrityValid: boolean;
  readonly validationError: string | null;
  readonly status: string | null;
  readonly verdict: "approve" | "request_changes" | "blocked" | null;
  readonly reviewerClaimedDeliveryEligible: boolean | null;
  readonly failureCode: string | null;
  readonly summary: string | null;
  readonly reviewerSessionId: string | null;
  readonly developerSessionId: string | null;
  readonly testerSessionId: string | null;
  readonly freshSessionVerified: boolean | null;
  readonly protectedPathsVerifiedUntouched: boolean | null;
  readonly independence: CrossModelIndependenceReport | null;
  readonly persistedIndependenceValid: boolean | null;
  readonly criteriaResults: readonly {
    readonly id: string;
    readonly status: "pass" | "fail" | "insufficient_evidence";
    readonly evidence: string;
  }[];
  readonly risks: readonly string[];
  readonly createdAt: string;
}

export interface ReviewCriterionTesterCase {
  readonly caseId: string;
  readonly title: string;
  readonly expectedBehavior: string;
  readonly verificationPlanVersion: string;
  readonly planRevision: number;
  readonly isCurrentPlan: boolean;
  readonly isAddedInRevision: boolean;
  readonly evidenceId: string;
}

export interface ReviewCriterionProgrammaticCase {
  readonly caseId: string;
  readonly name: string;
  readonly passed: boolean;
  readonly minimalRepro: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string | null;
  readonly verificationPlanVersion: string;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly cleanReplayVerified: boolean;
  readonly protectedPathsUntouched: boolean;
  readonly evidenceId: string;
}

export interface ReviewCriterionReviewerRecord {
  readonly status: "pass" | "fail" | "insufficient_evidence";
  readonly evidence: string;
  readonly verdict: "approve" | "request_changes" | "blocked" | null;
  readonly reviewId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly planRevision: number | null;
  readonly isCurrentPlan: boolean;
  readonly evidenceId: string;
}

export interface ReviewCriterionEvidenceItem {
  readonly id: string;
  readonly description: string;
  readonly verificationMethod: string | null;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly status: CriterionReviewStatus;
  readonly statusReason: string;
  readonly isHistoricalConclusion: boolean;
  readonly hardCheckBlocked: boolean;
  readonly verificationPlanVersion: string | null;
  readonly testerCases: readonly ReviewCriterionTesterCase[];
  readonly currentProgrammaticResults: readonly ReviewCriterionProgrammaticCase[];
  readonly historicalProgrammaticResults: readonly ReviewCriterionProgrammaticCase[];
  readonly verificationLayers: {
    readonly baselineVerification: { readonly recorded: boolean; readonly summary: string };
    readonly candidateVerification: { readonly executed: boolean; readonly passed: boolean | null; readonly summary: string };
    readonly cleanCopyReplay: { readonly executed: boolean; readonly passed: boolean | null; readonly summary: string };
    readonly hardChecks: { readonly executed: boolean; readonly passed: boolean | null; readonly failedIds: readonly string[]; readonly summary: string };
  };
  readonly reviewerCurrent: ReviewCriterionReviewerRecord | null;
  readonly reviewerHistorical: readonly ReviewCriterionReviewerRecord[];
  readonly reviewerRisks: readonly string[];
  readonly provenance: readonly string[];
}

export interface ReviewCandidateReworkTransition {
  readonly previousCandidateId: string;
  readonly previousRound: number;
  readonly previousCandidateDigest: string;
  readonly verificationPlanVersion: string;
  readonly failedCriteria: readonly string[];
  readonly minimalRepro: string;
  readonly expected: string;
  readonly actual: string;
  readonly handoffEvidenceRefs: readonly string[];
  readonly includesTestSourceCode: false;
  readonly changedFilesComparison: {
    readonly previousFiles: readonly string[];
    readonly currentFiles: readonly string[];
    readonly addedInCurrent: readonly string[];
    readonly removedFromPrevious: readonly string[];
    readonly presentInBoth: readonly string[];
  };
  readonly reverifiedUnderPlanVersion: string | null;
  readonly reverificationPassed: boolean | null;
  readonly rereviewVerdict: "approve" | "request_changes" | "blocked" | null;
  readonly reworkResolved: boolean;
}

export interface ReviewCandidateDetail {
  readonly candidateId: string;
  readonly round: number;
  readonly requirementVersion: number;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly status: CandidateStatus;
  readonly lifecycleRole: CandidateLifecycleRole;
  readonly lifecycleLabel: string;
  readonly isCurrentRequirement: boolean;
  readonly isCurrentFinal: boolean;
  readonly changedFiles: readonly string[];
  readonly createdAt: string;
  readonly sealedAt: string | null;
  readonly developerSummary: {
    readonly evidenceId: string | null;
    readonly integrityValid: boolean;
    readonly diagnostic: string | null;
    readonly developerSessionId: string | null;
    readonly unauthorizedPaths: readonly string[];
    readonly symlinkViolations: readonly string[];
    readonly receivedReworkHandoff: V02BMinimalFailureHandoff | null;
  };
  readonly diffSummary: {
    readonly evidenceId: string | null;
    readonly integrityValid: boolean;
    readonly diagnostic: string | null;
    readonly baselineRef: string;
    readonly fileCount: number;
    readonly additions: number;
    readonly deletions: number;
    readonly files: readonly ParsedDiffFileSummary[];
  };
  readonly verificationPlanVersions: readonly string[];
  readonly currentPlanVersion: string | null;
  readonly verifications: readonly ReviewVerificationRun[];
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly reviews: readonly ReviewReviewerRun[];
  readonly threeWayGate: {
    readonly programmaticVerification: {
      readonly status: "passed" | "failed" | "not_run" | "stale" | "invalid_evidence";
      readonly label: string;
      readonly planVersion: string | null;
      readonly summary: string;
    };
    readonly hardChecks: {
      readonly status: "passed" | "failed" | "not_run" | "invalid_evidence";
      readonly label: string;
      readonly failedIds: readonly string[];
      readonly summary: string;
    };
    readonly reviewerJudgment: {
      readonly status: "approved" | "request_changes" | "blocked" | "insufficient_evidence" | "not_run" | "stale" | "invalid_evidence";
      readonly label: string;
      readonly verdict: "approve" | "request_changes" | "blocked" | null;
      readonly summary: string;
    };
    readonly orchestratorAuthorization: CandidateAuthorizationResult;
  };
  readonly reworkTransition: ReviewCandidateReworkTransition | null;
  readonly criteriaEvidence: readonly ReviewCriterionEvidenceItem[];
}

export interface ReviewEvidenceDiagnosticItem {
  readonly evidenceId: string;
  readonly evidenceType: EvidenceType;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly filePath: string;
  readonly valid: boolean;
  readonly scope: EvidenceImpactScope;
  readonly affectedScopeLabel: string;
  readonly reason: string;
}

export interface ReviewCommitSuggestion {
  readonly message: string;
  readonly source: "sealed_review_report" | "deterministic_local_fallback";
  readonly sourceLabel: string;
  readonly note: string;
  readonly eligibleForUse: boolean;
}

export interface ReviewDeliverySummary {
  readonly currentCandidateId: string | null;
  readonly currentCandidateRound: number | null;
  readonly currentCandidateDigest: string | null;
  readonly baselineRef: string;
  readonly changedFiles: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly verificationSummary: {
    readonly executed: boolean;
    readonly passed: boolean | null;
    readonly planVersion: string | null;
    readonly totalCases: number;
    readonly passedCases: number;
    readonly failedCases: number;
    readonly cleanReplayVerified: boolean | null;
    readonly hardChecksPassed: number;
    readonly hardChecksTotal: number;
  };
  readonly reviewSummary: {
    readonly executed: boolean;
    readonly verdict: "approve" | "request_changes" | "blocked" | null;
    readonly reviewerSessionId: string | null;
    readonly freshSessionVerified: boolean | null;
    readonly independencePolicy: string;
    readonly independenceEffectiveLevel: string | null;
    readonly independencePassed: boolean | null;
  };
  readonly remainingRisks: readonly string[];
  readonly unmetConditions: readonly string[];
  readonly authorizationBasis: string;
  readonly fixtureDeliveryEligible: boolean;
  readonly realDeliveryAuthorized: false;
  readonly commitSuggestion: ReviewCommitSuggestion;
}

export interface TaskReviewBundle {
  readonly schemaVersion: "v03b2.task-review.1";
  readonly task: WorkbenchTaskView;
  readonly header: {
    readonly stopReason: string | null;
    readonly orchestratorDecision: string | null;
    readonly activeBlockers: readonly string[];
    readonly currentRequirementVersion: number;
    readonly finalCandidateId: string | null;
    readonly defaultCandidateId: string | null;
    readonly v02cScenario: string | null;
    readonly executionProvenance: {
      readonly simulated: true;
      readonly workbenchMode: "offline_mock_fixture";
      readonly v02cSourceMode: string;
      readonly verifierIsAgent: false;
      readonly roleActorLabel: string;
      readonly verifierLabel: string;
      readonly reviewerLabel: string;
    };
  };
  readonly requirementVersions: readonly {
    readonly version: number;
    readonly status: RequirementVersionRecord["status"];
    readonly rawRequirement: string;
    readonly frozenRequirementSummary: string | null;
    readonly requirementDigest: string | null;
    readonly sourceDesignId: string | null;
    readonly parentVersion: number | null;
    readonly createdAt: string;
    readonly frozenAt: string | null;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  }[];
  readonly timeline: {
    readonly nodes: readonly ReviewTimelineNode[];
    readonly decisions: readonly V02CDecisionRecord[];
    readonly disagreements: readonly V02CDisagreementRecord[];
    readonly planRevisions: readonly V02CPlanRevisionRecord[];
    readonly failureObservations: readonly V02CFailureObservation[];
    readonly events: readonly ReviewEventHighlight[];
    readonly deduplicatedEventCount: number;
    readonly rejectedEventCount: number;
  };
  readonly candidates: readonly ReviewCandidateDetail[];
  readonly fallbackCriteriaEvidence: readonly ReviewCriterionEvidenceItem[];
  readonly evidenceIntegrity: {
    readonly total: number;
    readonly valid: number;
    readonly invalid: number;
    readonly criticalInvalidCount: number;
    readonly historicalInvalidCount: number;
    readonly diagnostics: readonly ReviewEvidenceDiagnosticItem[];
    readonly summary: string;
  };
  readonly deliverySummary: ReviewDeliverySummary;
}

export interface CandidateDiffResponse {
  readonly taskId: string;
  readonly candidateId: string;
  readonly round: number;
  readonly requirementVersion: number;
  readonly candidateDigest: string;
  readonly diffSha256: string;
  readonly baselineRef: string;
  readonly diffBasisNote: string;
  readonly integrityValid: boolean;
  readonly diagnostic: string | null;
  readonly diff: ParsedUnifiedDiff | null;
}

export interface ControlledEvidenceResponse {
  readonly taskId: string;
  readonly evidenceId: string;
  readonly evidenceType: EvidenceType;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly candidateDigest: string | null;
  readonly verificationPlanVersion: string | null;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly filePath: string;
  readonly contentSha256: string;
  readonly createdAt: string;
  readonly integrity: {
    readonly valid: boolean;
    readonly exists: boolean;
    readonly symlinkRejected: boolean;
    readonly digestMatches: boolean;
    readonly reason: string;
  };
  readonly contentFormat: "json" | "text" | "unavailable";
  readonly truncated: boolean;
  readonly content: unknown;
}

export interface WorkbenchReviewServiceOptions {
  readonly stateStore: SqliteStateStore;
  readonly taskService: WorkbenchTaskService;
}

interface SafeFileReadResult {
  readonly ok: boolean;
  readonly exists: boolean;
  readonly symlinkRejected: boolean;
  readonly digestMatches: boolean;
  readonly tooLarge: boolean;
  readonly text: string | null;
  readonly bytes: number;
  readonly actualSha256: string | null;
  readonly reason: string;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function assertSafeId(value: string, field: string): string {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 格式无效。`);
  }
  return value;
}

function readSafeEvidenceFile(
  evidenceBaseDir: string,
  relPath: string,
  expectedSha256: string,
): SafeFileReadResult {
  if (!isSafeRelativePosixPath(relPath)) {
    return {
      ok: false,
      exists: false,
      symlinkRejected: false,
      digestMatches: false,
      tooLarge: false,
      text: null,
      bytes: 0,
      actualSha256: null,
      reason: "证据相对路径不安全，已拒绝读取。",
    };
  }
  let baseReal: string;
  try {
    const baseStat = lstatSync(evidenceBaseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return {
        ok: false,
        exists: false,
        symlinkRejected: baseStat.isSymbolicLink(),
        digestMatches: false,
        tooLarge: false,
        text: null,
        bytes: 0,
        actualSha256: null,
        reason: "任务证据根目录缺失、非目录或为符号链接。",
      };
    }
    baseReal = realpathSync(evidenceBaseDir);
  } catch {
    return {
      ok: false,
      exists: false,
      symlinkRejected: false,
      digestMatches: false,
      tooLarge: false,
      text: null,
      bytes: 0,
      actualSha256: null,
      reason: "任务证据根目录不存在或不可访问。",
    };
  }

  const segments = relPath.split("/");
  let current = baseReal;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    current = path.join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch {
      return {
        ok: false,
        exists: false,
        symlinkRejected: false,
        digestMatches: false,
        tooLarge: false,
        text: null,
        bytes: 0,
        actualSha256: null,
        reason: `证据文件缺失：${relPath}。`,
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        exists: true,
        symlinkRejected: true,
        digestMatches: false,
        tooLarge: false,
        text: null,
        bytes: 0,
        actualSha256: null,
        reason: `证据路径包含符号链接，已拒绝读取：${relPath}。`,
      };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      return {
        ok: false,
        exists: false,
        symlinkRejected: false,
        digestMatches: false,
        tooLarge: false,
        text: null,
        bytes: 0,
        actualSha256: null,
        reason: `证据中间路径不是目录：${relPath}。`,
      };
    }
    if (isLast) {
      if (!stat.isFile()) {
        return {
          ok: false,
          exists: true,
          symlinkRejected: false,
          digestMatches: false,
          tooLarge: false,
          text: null,
          bytes: 0,
          actualSha256: null,
          reason: `证据目标不是常规文件：${relPath}。`,
        };
      }
      if (stat.size > MAX_RAW_EVIDENCE_BYTES) {
        return {
          ok: false,
          exists: true,
          symlinkRejected: false,
          digestMatches: false,
          tooLarge: true,
          text: null,
          bytes: stat.size,
          actualSha256: null,
          reason: `证据文件超过安全大小上限（${String(stat.size)} > ${String(MAX_RAW_EVIDENCE_BYTES)} 字节）。`,
        };
      }
    }
  }

  let targetReal: string;
  try {
    targetReal = realpathSync(current);
  } catch {
    return {
      ok: false,
      exists: false,
      symlinkRejected: false,
      digestMatches: false,
      tooLarge: false,
      text: null,
      bytes: 0,
      actualSha256: null,
      reason: `无法解析证据路径：${relPath}。`,
    };
  }
  const relCheck = path.relative(baseReal, targetReal);
  if (relCheck === "" || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return {
      ok: false,
      exists: true,
      symlinkRejected: true,
      digestMatches: false,
      tooLarge: false,
      text: null,
      bytes: 0,
      actualSha256: null,
      reason: `证据路径逃逸出任务证据目录：${relPath}。`,
    };
  }

  let buf: Buffer;
  try {
    buf = readFileSync(targetReal);
  } catch {
    return {
      ok: false,
      exists: false,
      symlinkRejected: false,
      digestMatches: false,
      tooLarge: false,
      text: null,
      bytes: 0,
      actualSha256: null,
      reason: `无法读取证据文件：${relPath}。`,
    };
  }
  const actualSha256 = sha256Buffer(buf);
  const digestMatches = actualSha256 === expectedSha256;
  if (!digestMatches) {
    return {
      ok: false,
      exists: true,
      symlinkRejected: false,
      digestMatches: false,
      tooLarge: false,
      text: null,
      bytes: buf.length,
      actualSha256,
      reason: `证据 SHA-256 校验不一致（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）。`,
    };
  }
  return {
    ok: true,
    exists: true,
    symlinkRejected: false,
    digestMatches: true,
    tooLarge: false,
    text: buf.toString("utf8"),
    bytes: buf.length,
    actualSha256,
    reason: "ok",
  };
}

function parseJsonObject(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function derivePersistedIndependenceFacts(
  task: TaskRecord,
  developerAttempt: ExecutionAttemptRecord | null,
  reviewerAttempt: ExecutionAttemptRecord | null,
): { readonly ok: true; readonly policy: IndependencePolicy; readonly facts: V02BIndependenceFacts } | { readonly ok: false; readonly reason: string } {
  if (developerAttempt === null || reviewerAttempt === null) {
    return { ok: false, reason: "缺少 Developer 或 Reviewer 的持久化尝试记录。" };
  }
  const policy = task.configSnapshot["independencePolicy"];
  if (!isIndependencePolicy(policy)) {
    return { ok: false, reason: "任务快照缺少有效的 independencePolicy。" };
  }
  const roles = task.configSnapshot["roles"];
  if (!isRecord(roles)) return { ok: false, reason: "任务快照缺少 roles 绑定。" };
  const devCfg = roles["developer"];
  const revCfg = roles["reviewer"];
  if (!isRecord(devCfg) || !isRecord(revCfg)) {
    return { ok: false, reason: "任务快照缺少 developer/reviewer 角色配置。" };
  }
  const devTool = devCfg["toolKind"];
  const revTool = revCfg["toolKind"];
  const devMode = devCfg["executionMode"];
  const revMode = revCfg["executionMode"];
  if (
    typeof devTool !== "string" ||
    typeof revTool !== "string" ||
    typeof devMode !== "string" ||
    typeof revMode !== "string" ||
    devMode !== developerAttempt.executionMode ||
    revMode !== reviewerAttempt.executionMode ||
    devTool !== developerAttempt.executorKind ||
    revTool !== reviewerAttempt.executorKind
  ) {
    return { ok: false, reason: "持久化尝试记录与冻结角色工具/执行模式不一致。" };
  }
  const isVerified = (mode: string, attempt: ExecutionAttemptRecord): boolean =>
    mode === "real_cli" &&
    attempt.executionMode === "real_cli" &&
    attempt.modelVerificationStatus === "verified" &&
    attempt.verifiedUpstreamModel !== null &&
    attempt.verifiedUpstreamModel.trim().length > 0 &&
    !isShortModelAlias(attempt.verifiedUpstreamModel);
  const developerModelVerified = isVerified(devMode, developerAttempt);
  const reviewerModelVerified = isVerified(revMode, reviewerAttempt);
  const observed = (verified: boolean, attempt: ExecutionAttemptRecord): string | null => {
    if (verified && attempt.verifiedUpstreamModel !== null) return attempt.verifiedUpstreamModel.trim();
    const returned = attempt.returnedModel?.trim() ?? "";
    return returned.length > 0 ? returned : null;
  };
  const devObserved = observed(developerModelVerified, developerAttempt);
  const revObserved = observed(reviewerModelVerified, reviewerAttempt);
  let differentModels: boolean | null = null;
  if (devObserved !== null && revObserved !== null) {
    const a = devObserved.toLowerCase();
    const b = revObserved.toLowerCase();
    if (a === b || isSameModelOrVersionSnapshot(a, b) || isSameModelOrVersionSnapshot(b, a)) {
      differentModels = false;
    } else if (!isShortModelAlias(devObserved) && !isShortModelAlias(revObserved)) {
      differentModels = true;
    }
  }
  const devFamily = devObserved !== null ? detectCanonicalModelFamily(devObserved) : null;
  const revFamily = revObserved !== null ? detectCanonicalModelFamily(revObserved) : null;
  const differentModelFamilies =
    devFamily !== null && revFamily !== null ? devFamily.trim().toLowerCase() !== revFamily.trim().toLowerCase() : null;
  return {
    ok: true,
    policy,
    facts: {
      differentTools: devTool !== revTool,
      differentModels,
      differentModelFamilies,
      developerModelVerified,
      reviewerModelVerified,
      developerCanonicalFamily: devFamily,
      reviewerCanonicalFamily: revFamily,
    },
  };
}

function provenanceForAttempt(attempt: ExecutionAttemptRecord): {
  readonly category: ReviewTimelineAttempt["provenanceCategory"];
  readonly label: string;
} {
  if (attempt.executionMode === "programmatic" || attempt.role === "verifier") {
    return { category: "programmatic_verifier", label: "程序实测验证器（非 Agent）" };
  }
  if (attempt.executionMode === "real_cli") {
    return { category: "real_cli_role", label: "真实外部 CLI 角色" };
  }
  if (attempt.executionMode === "fake_cli") {
    return { category: "fake_cli_role", label: "离线替身 CLI 角色" };
  }
  return { category: "mock_role", label: "离线 Mock 角色" };
}

function lifecycleLabelFor(role: CandidateLifecycleRole): string {
  switch (role) {
    case "current_final":
      return "当前最终候选";
    case "historical":
      return "历史候选";
    case "superseded":
      return "已被替代";
    case "invalidated":
      return "已失效";
    case "rejected":
      return "已退回";
  }
}

function summarizeEvent(event: OrchestrationEventRecord): string {
  const payload = event.payload;
  const reason = typeof payload["reason"] === "string" ? redactText(payload["reason"]) : null;
  const status = typeof payload["to"] === "string" ? payload["to"] : typeof payload["status"] === "string" ? payload["status"] : null;
  const parts: string[] = [event.eventType];
  if (status !== null) parts.push(`状态=${status}`);
  if (event.candidateId !== null) parts.push(`候选=${event.candidateId}`);
  if (reason !== null) parts.push(reason.slice(0, 180));
  return parts.join(" · ");
}

function buildDeterministicCommitSuggestion(params: {
  readonly title: string;
  readonly requirement: string | null;
  readonly requirementVersion: number;
  readonly candidate: ReviewCandidateDetail | null;
  readonly eligibleForUse: boolean;
  readonly reviewRecord: Readonly<Record<string, unknown>> | null;
}): ReviewCommitSuggestion {
  if (params.reviewRecord !== null) {
    const rawSuggested = params.reviewRecord["suggestedCommitMessage"] ?? params.reviewRecord["commitMessageDraft"];
    if (typeof rawSuggested === "string" && rawSuggested.trim().length > 0) {
      const cleaned = redactText(rawSuggested.trim());
      return {
        message: cleaned,
        source: "sealed_review_report",
        sourceLabel: "已封存 Reviewer 审阅报告",
        note: params.eligibleForUse
          ? "来自已通过 SHA-256 与结构校验的 Reviewer 审阅报告；仅展示与复制，不会执行 git add/commit/push。"
          : "来自已封存审阅报告，但当前候选尚未满足本地交付条件，仅作草案参考，不得用于提交。",
        eligibleForUse: params.eligibleForUse,
      };
    }
  }

  const rawSubject = redactText(params.title).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const alreadyConventional = /^(feat|fix|docs|refactor|test|chore)(\([^)]+\))?:\s+/.test(rawSubject);
  let subjectLine: string;
  if (alreadyConventional) {
    subjectLine = rawSubject.slice(0, 72);
  } else {
    const reqText = `${rawSubject} ${params.requirement ?? ""}`;
    const looksLikeFix = /(修复|缺陷|故障|bug|error|异常)/i.test(reqText) && !/^(增加|新增|支持|实现)/.test(rawSubject);
    const prefix = looksLikeFix ? "fix" : "feat";
    const body = rawSubject.length > 0 ? rawSubject : "完成本地验证候选改动";
    subjectLine = `${prefix}: ${body}`.slice(0, 72);
  }
  const changedCount = params.candidate?.changedFiles.length ?? 0;
  const fileScope = changedCount > 0
    ? params.candidate!.changedFiles.slice(0, 5).join(", ") + (changedCount > 5 ? ` 等 ${String(changedCount)} 个文件` : "")
    : "尚无封存改动文件";
  const detailLines = [
    subjectLine,
    "",
    `需求版本：R${String(params.requirementVersion)}${params.candidate !== null ? ` · 候选 ${params.candidate.candidateId}（第 ${String(params.candidate.round)} 轮）` : ""}`,
    `变更范围：${fileScope}`,
    "验证口径：离线 Mock 固定样例演练（非真实仓库交付）",
  ];
  return {
    message: detailLines.join("\n"),
    source: "deterministic_local_fallback",
    sourceLabel: "本地确定性生成（非 Reviewer 原始输出）",
    note: params.eligibleForUse
      ? "当前封存审阅报告未包含提交建议字段；该建议基于冻结任务意图与已验证候选信息在本地确定性生成，未调用额外模型，也不会执行 git add/commit/push。"
      : "当前候选尚未满足本地交付条件，此建议仅基于冻结任务信息本地确定性生成供草案参考，不代表允许提交或推送。",
    eligibleForUse: params.eligibleForUse,
  };
}

export class WorkbenchReviewService {
  private readonly stateStore: SqliteStateStore;
  private readonly taskService: WorkbenchTaskService;

  constructor(options: WorkbenchReviewServiceOptions) {
    this.stateStore = options.stateStore;
    this.taskService = options.taskService;
  }

  private validatePlanEvidence(
    task: TaskRecord,
    ev: EvidenceRecord,
    evidences: readonly EvidenceRecord[],
    reqByVersion: ReadonlyMap<number, RequirementVersionRecord>,
  ): { readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string } {
    const read = readSafeEvidenceFile(task.evidenceDir, ev.filePath, ev.contentSha256);
    if (!read.ok || read.text === null) { return { valid: false, plan: null, reason: read.reason }; }
    const parsed = parseJsonObject(read.text);
    if (parsed === null) { return { valid: false, plan: null, reason: "测试方案 JSON 格式损坏。" }; }
    const req = reqByVersion.get(ev.requirementVersion);
    const checked = validateV02BSealedTestPlanContent(parsed, {
      sourceMode: task.configSnapshot["sourceMode"],
      taskId: task.taskId,
      requirementVersion: ev.requirementVersion,
      requirementDigest: req?.requirementDigest ?? null,
      baselineRef: task.baselineRef,
      expectedPlanVersion: ev.verificationPlanVersion,
      ...(req !== undefined && req.acceptanceCriteria.length > 0
        ? { expectedCriteriaIds: req.acceptanceCriteria.map((item) => item.id) }
        : {}),
    });
    if (!checked.ok || checked.plan === undefined) {
      return { valid: false, plan: null, reason: checked.ok ? "测试方案结构缺失。" : checked.reason };
    }
    const casesEv = evidences.find(
      (item) =>
        item.evidenceType === "independent_cases" &&
        item.requirementVersion === ev.requirementVersion &&
        item.verificationPlanVersion === checked.plan!.verificationPlanVersion &&
        item.filePath === checked.plan!.casesScriptPath,
    );
    if (casesEv !== undefined) {
      const casesRead = readSafeEvidenceFile(task.evidenceDir, casesEv.filePath, casesEv.contentSha256);
      if (!casesRead.ok || casesRead.actualSha256 !== checked.plan.casesSha256) {
        return {
          valid: false,
          plan: null,
          reason: casesRead.ok ? "独立用例脚本 SHA-256 与封存测试方案不一致。" : casesRead.reason,
        };
      }
    }
    return { valid: true, plan: checked.plan, reason: "ok" };
  }

  getReview(taskId: string): TaskReviewBundle {
    assertSafeId(taskId, "taskId");
    const task = this.taskService.getTaskRecord(taskId);
    let taskView = this.taskService.get(taskId);
    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir);
    const detail = orchestrator.getBaseOrchestrator().getTaskDetail(taskId);
    const decisions = this.stateStore.listV02CDecisions(taskId);
    const disagreements = this.stateStore.listV02CDisagreements(taskId);
    const planRevisions = this.stateStore.listV02CPlanRevisions(taskId);
    const failureObservations = this.stateStore.listV02CFailureObservations(taskId);
    const usageEntries = this.stateStore.listV02CUsage(taskId);

    const reqByVersion = new Map<number, RequirementVersionRecord>(
      detail.requirementVersions.map((item) => [item.version, item]),
    );
    const nodeById = new Map<string, ExecutionNodeRecord>(detail.nodes.map((n) => [n.nodeId, n]));
    const attemptById = new Map<string, ExecutionAttemptRecord>(detail.attempts.map((a) => [a.attemptId, a]));
    const usageMsByAttemptId = new Map<string, number>();
    for (const entry of usageEntries) {
      if (entry.attemptId !== null) {
        usageMsByAttemptId.set(entry.attemptId, (usageMsByAttemptId.get(entry.attemptId) ?? 0) + entry.elapsedMs);
      }
    }

    // Sort candidates chronologically by requirement version, round, createdAt
    const allCandidates = [...detail.candidates].sort(
      (a, b) =>
        a.requirementVersion - b.requirementVersion ||
        a.round - b.round ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.candidateId.localeCompare(b.candidateId),
    );
    const currentReqCandidates = allCandidates.filter(
      (c) => c.requirementVersion === task.currentRequirementVersion,
    );
    const finalCandidate = currentReqCandidates.at(-1) ?? null;

    // Map plan revisions by (requirementVersion, verificationPlanVersion)
    const planRevByKey = new Map<string, V02CPlanRevisionRecord>();
    const latestPlanVersionByReq = new Map<number, string>();
    const sortedPlanRevs = [...planRevisions].sort(
      (a, b) => a.requirementVersion - b.requirementVersion || a.revision - b.revision || a.id - b.id,
    );
    for (const rev of sortedPlanRevs) {
      planRevByKey.set(`${String(rev.requirementVersion)}::${rev.verificationPlanVersion}`, rev);
      latestPlanVersionByReq.set(rev.requirementVersion, rev.verificationPlanVersion);
    }

    // Read & validate all sealed test_plan evidences
    const planByKey = new Map<string, { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }>();
    const plansByReq = new Map<number, { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }[]>();
    for (const ev of detail.evidences) {
      if (ev.evidenceType !== "test_plan" || ev.verificationPlanVersion === null) continue;
      const validated = this.validatePlanEvidence(task, ev, detail.evidences, reqByVersion);
      const revRec = planRevByKey.get(`${String(ev.requirementVersion)}::${ev.verificationPlanVersion}`);
      const revision = revRec?.revision ?? validated.plan?.planRevision ?? 1;
      const entry = { evidence: ev, valid: validated.valid, plan: validated.plan, reason: validated.reason, revision };
      planByKey.set(`${String(ev.requirementVersion)}::${ev.verificationPlanVersion}`, entry);
      const list = plansByReq.get(ev.requirementVersion) ?? [];
      list.push(entry);
      plansByReq.set(ev.requirementVersion, list);
    }
    for (const list of plansByReq.values()) {
      list.sort((a, b) => a.revision - b.revision || a.evidence.createdAt.localeCompare(b.evidence.createdAt));
      const latest = list.at(-1);
      if (latest !== undefined && !latestPlanVersionByReq.has(latest.evidence.requirementVersion)) {
        latestPlanVersionByReq.set(latest.evidence.requirementVersion, latest.evidence.verificationPlanVersion!);
      }
    }
    const currentReqLatestPlanVersion = latestPlanVersionByReq.get(task.currentRequirementVersion) ?? null;

    // Check every evidence file on disk with strict symlink + containment + SHA-256 checks
    const diskCheckByEvidenceId = new Map<string, SafeFileReadResult>();
    for (const ev of detail.evidences) {
      diskCheckByEvidenceId.set(ev.evidenceId, readSafeEvidenceFile(task.evidenceDir, ev.filePath, ev.contentSha256));
    }

    // Identify critical evidence IDs for the final candidate's authorization chain
    const criticalEvidenceIds = new Set<string>();
    if (task.collabId !== null) {
      const collabEv = detail.evidences
        .filter((ev) => ev.evidenceType === "collab_report" && ev.summary["collabId"] === task.collabId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.evidenceId.localeCompare(a.evidenceId))[0];
      if (collabEv !== undefined) criticalEvidenceIds.add(collabEv.evidenceId);
    }
    const currentDesignEv = detail.evidences
      .filter((ev) => ev.evidenceType === "design_report" && ev.requirementVersion === task.currentRequirementVersion)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (currentDesignEv !== undefined) criticalEvidenceIds.add(currentDesignEv.evidenceId);
    let designReportError: string | null = null;
    if (currentDesignEv !== undefined) {
      const designDisk = diskCheckByEvidenceId.get(currentDesignEv.evidenceId);
      const currentReqForDesign = reqByVersion.get(task.currentRequirementVersion);
      if (designDisk === undefined || !designDisk.ok || designDisk.text === null) {
        designReportError = designDisk?.reason ?? "设计报告证据不可读取。";
      } else if (currentReqForDesign !== undefined && currentReqForDesign.status === "frozen" && currentReqForDesign.sourceDesignId !== null) {
        const parsedDesign = parseJsonObject(designDisk.text);
        if (parsedDesign === null) {
          designReportError = "设计报告 JSON 格式损坏。";
        } else {
          const designCheck = validateV02BDesignReportContent(parsedDesign, {
            sourceMode: task.configSnapshot["sourceMode"],
            taskId: task.taskId,
            requirementVersion: task.currentRequirementVersion,
            baselineRef: task.baselineRef,
            rawRequirement: currentReqForDesign.rawRequirement,
            requirementSummary: currentReqForDesign.frozenRequirementSummary ?? "",
            acceptanceCriteria: currentReqForDesign.acceptanceCriteria,
            sourceDesignId: currentReqForDesign.sourceDesignId,
          });
          if (!designCheck.ok) {
            designReportError = `设计报告校验失败：${designCheck.reason}`;
          }
        }
      }
    }
    if (currentReqLatestPlanVersion !== null) {
      for (const ev of detail.evidences) {
        if (
          (ev.evidenceType === "test_plan" || ev.evidenceType === "independent_cases") &&
          ev.requirementVersion === task.currentRequirementVersion &&
          ev.verificationPlanVersion === currentReqLatestPlanVersion
        ) {
          criticalEvidenceIds.add(ev.evidenceId);
        }
      }
    }
    if (finalCandidate !== null) {
      for (const ev of detail.evidences) {
        if (ev.candidateId !== finalCandidate.candidateId) continue;
        if (ev.evidenceType === "candidate_diff" || ev.evidenceType === "developer_report") {
          criticalEvidenceIds.add(ev.evidenceId);
        }
        if (
          (ev.evidenceType === "verification_report" || ev.evidenceType === "review_report") &&
          ev.requirementVersion === task.currentRequirementVersion &&
          (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion)
        ) {
          criticalEvidenceIds.add(ev.evidenceId);
        }
      }
      // Rework handoff dependency: round > 1 developer report requires previous round's failure verification or reviewer rejection evidence
      if (finalCandidate.round > 1) {
        const priorObs = failureObservations
          .filter((item) => item.requirementVersion === task.currentRequirementVersion && item.developerRound === finalCandidate.round - 1)
          .at(-1);
        if (priorObs !== undefined) {
          const prevFailVer = detail.evidences.find(
            (ev) =>
              ev.evidenceType === "verification_report" &&
              ev.nodeId === priorObs.verificationNodeId &&
              ev.attemptId === priorObs.verificationAttemptId,
          );
          if (prevFailVer !== undefined) criticalEvidenceIds.add(prevFailVer.evidenceId);
        } else {
          const rejection = disagreements.find(
            (item) =>
              item.requirementVersion === task.currentRequirementVersion &&
              item.round === finalCandidate.round - 1 &&
              item.category === "implementation_defect" &&
              item.nextAction === "rework_developer_if_quota_allows",
          );
          if (rejection !== undefined) {
            const prevRejectRev = detail.evidences.find(
              (ev) =>
                ev.evidenceType === "review_report" &&
                ev.requirementVersion === task.currentRequirementVersion &&
                ev.attemptId === rejection.attemptId &&
                ev.nodeId === rejection.nodeId &&
                ev.candidateId === rejection.candidateId,
            );
            if (prevRejectRev !== undefined) criticalEvidenceIds.add(prevRejectRev.evidenceId);
          }
        }
      }
    }

    // Read and validate persisted collab_report if present
    let collabReport: V02CFourRoleReport | null = null;
    let collabReportError: string | null = null;
    const rawV02cSnapshot = task.configSnapshot["v02c"];
    const persistedV02cScenario = isRecord(rawV02cSnapshot) && typeof rawV02cSnapshot["scenario"] === "string"
      ? rawV02cSnapshot["scenario"]
      : null;
    if (task.collabId !== null) {
      const collabEv = detail.evidences
        .filter((ev) => ev.evidenceType === "collab_report" && ev.summary["collabId"] === task.collabId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.evidenceId.localeCompare(a.evidenceId))[0];
      if (collabEv !== undefined) {
        const disk = diskCheckByEvidenceId.get(collabEv.evidenceId);
        if (disk !== undefined && disk.ok && disk.text !== null) {
          const parsed = parseJsonObject(disk.text);
          if (parsed !== null && isV02CFourRoleReport(parsed) && parsed.taskId === task.taskId) {
            if (persistedV02cScenario !== null && parsed.scenario !== persistedV02cScenario) {
              collabReportError = "汇总报告场景与任务冻结快照不一致。";
            } else {
              collabReport = parsed;
            }
          } else {
            collabReportError = "汇总报告结构校验失败或与当前任务不匹配。";
          }
        } else {
          collabReportError = disk?.reason ?? "汇总报告不可读取。";
        }
      }
    }

    // Check if any critical evidence failed strict symlink/containment/digest checks
    const evidenceDiagnostics: ReviewEvidenceDiagnosticItem[] = [];
    let validEvidenceCount = 0;
    let criticalInvalidCount = 0;
    let historicalInvalidCount = 0;
    for (const ev of detail.evidences) {
      const disk = diskCheckByEvidenceId.get(ev.evidenceId);
      const isCritical = criticalEvidenceIds.has(ev.evidenceId);
      const supersededByReqUpgrade = !ev.valid && ev.requirementVersion < task.currentRequirementVersion && disk?.ok === true;
      const ok = (ev.valid || supersededByReqUpgrade) && disk?.ok === true;
      if (ok) {
        validEvidenceCount += 1;
      } else {
        if (isCritical) criticalInvalidCount += 1;
        else historicalInvalidCount += 1;
        const affectedScopeLabel = isCritical
          ? `当前最终候选必要证据链（${ev.evidenceType}${ev.candidateId !== null ? ` · ${ev.candidateId}` : ""}）`
          : `历史非必要证据（R${String(ev.requirementVersion)}${ev.candidateId !== null ? ` · ${ev.candidateId}` : ""}${ev.verificationPlanVersion !== null ? ` · ${ev.verificationPlanVersion}` : ""}）`;
        evidenceDiagnostics.push({
          evidenceId: ev.evidenceId,
          evidenceType: ev.evidenceType,
          requirementVersion: ev.requirementVersion,
          candidateId: ev.candidateId,
          verificationPlanVersion: ev.verificationPlanVersion,
          filePath: ev.filePath,
          valid: false,
          scope: isCritical ? "final_candidate_critical" : "historical_non_critical",
          affectedScopeLabel,
          reason: redactText(!ev.valid ? "证据记录在数据库中已标记为无效。" : (disk?.reason ?? "证据完整性校验失败。")),
        });
      }
    }

    // Fail-closed override if strict symlink/containment or design/collab report check failed on critical evidence
    if ((criticalInvalidCount > 0 || collabReportError !== null || designReportError !== null) && taskView.result.fixtureDeliveryEligible) {
      taskView = {
        ...taskView,
        result: {
          ...taskView.result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          diagnostic: {
            code: designReportError !== null
              ? "design_report_validation_failed"
              : collabReportError !== null
                ? "report_validation_failed"
                : "critical_evidence_integrity_failed",
            message: designReportError ?? collabReportError ?? "最终候选必要证据缺失、被篡改或包含非法符号链接，已撤销当前有效结论展示。",
          },
        },
      };
    }

    // Build candidate details
    const candidateDetails: ReviewCandidateDetail[] = [];
    const candidateReviewRawById = new Map<string, Readonly<Record<string, unknown>> | null>();

    for (const candidate of allCandidates) {
      const isCurrentReq = candidate.requirementVersion === task.currentRequirementVersion;
      const isCurrentFinal = finalCandidate?.candidateId === candidate.candidateId;
      let lifecycleRole: CandidateLifecycleRole;
      if (!isCurrentReq || candidate.status === "invalidated") {
        lifecycleRole = "invalidated";
      } else if (candidate.status === "superseded") {
        lifecycleRole = "superseded";
      } else if (candidate.status === "rejected") {
        lifecycleRole = "rejected";
      } else if (isCurrentFinal) {
        lifecycleRole = "current_final";
      } else {
        lifecycleRole = "historical";
      }

      const req = reqByVersion.get(candidate.requirementVersion);
      const reqCriteria: readonly NumberedAcceptanceCriterion[] =
        req !== undefined && req.acceptanceCriteria.length > 0
          ? req.acceptanceCriteria
          : (taskView.binding?.fixture.acceptanceCriteria ?? []);
      const latestPlanForReq = latestPlanVersionByReq.get(candidate.requirementVersion) ?? null;

      // 1. Developer report
      const devEv = detail.evidences.find(
        (ev) =>
          ev.evidenceType === "developer_report" &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === candidate.requirementVersion,
      );
      let devIntegrityValid = false;
      let devDiagnostic: string | null = null;
      let devSessionId: string | null = null;
      let devUnauthorizedPaths: readonly string[] = [];
      let devSymlinkViolations: readonly string[] = [];
      let devReceivedHandoff: V02BMinimalFailureHandoff | null = null;
      if (devEv === undefined) {
        devDiagnostic = "缺少开发报告证据记录。";
      } else {
        const disk = diskCheckByEvidenceId.get(devEv.evidenceId);
        if (disk === undefined || !disk.ok || disk.text === null) {
          devDiagnostic = disk?.reason ?? "开发报告不可读取。";
        } else {
          const parsed = parseJsonObject(disk.text);
          if (parsed === null) {
            devDiagnostic = "开发报告 JSON 格式损坏。";
          } else {
            let expectedHandoff: V02BMinimalFailureHandoff | null = null;
            let handoffOk = true;
            try {
              expectedHandoff = orchestrator.resolveReworkHandoff(taskId, candidate.requirementVersion, candidate.round);
            } catch {
              handoffOk = false;
              devDiagnostic = "返工前置失败证据缺失或已损坏，无法核验开发交接单。";
            }
            if (handoffOk && req !== undefined && req.sourceDesignId !== null) {
              const checked = validateV02BDeveloperReportContent(parsed, {
                sourceMode: task.configSnapshot["sourceMode"],
                taskId,
                requirementVersion: candidate.requirementVersion,
                round: candidate.round,
                baselineRef: task.baselineRef,
                frozenDesignId: req.sourceDesignId,
                sourceRunId: candidate.sourceRunId,
                diffPath: candidate.diffPath,
                diffSha256: candidate.diffSha256,
                snapshotSha256: candidate.snapshotSha256,
                changedFiles: candidate.changedFiles,
                expectedReworkHandoff: expectedHandoff,
              });
              if (checked.ok) {
                devIntegrityValid = true;
                devSessionId = checked.developerSessionId ?? null;
                devReceivedHandoff = checked.receivedReworkHandoff ?? null;
                devUnauthorizedPaths = Array.isArray(parsed["unauthorizedPaths"])
                  ? parsed["unauthorizedPaths"].filter((x): x is string => typeof x === "string")
                  : [];
                devSymlinkViolations = Array.isArray(parsed["symlinkViolations"])
                  ? parsed["symlinkViolations"].filter((x): x is string => typeof x === "string")
                  : [];
              } else {
                devDiagnostic = checked.reason;
              }
            } else if (handoffOk) {
              devDiagnostic = "需求冻结设计标识缺失，无法校验开发报告。";
            }
          }
        }
      }

      // 2. Sealed candidate diff summary (relative to frozen baseline)
      const diffEv = detail.evidences.find(
        (ev) =>
          ev.evidenceType === "candidate_diff" &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === candidate.requirementVersion,
      );
      const diffDisk = readSafeEvidenceFile(task.evidenceDir, candidate.diffPath, candidate.diffSha256);
      const diffEvAllowed = diffEv === undefined || ((diffEv.valid || candidate.requirementVersion < task.currentRequirementVersion) && diffEv.contentSha256 === candidate.diffSha256);
      let diffIntegrityValid = diffDisk.ok && diffDisk.text !== null && diffEvAllowed;
      let diffDiagnostic: string | null = diffIntegrityValid ? null : (diffDisk.reason || "候选 Diff 校验失败。");
      let diffFiles: readonly ParsedDiffFileSummary[] = [];
      let diffAdditions = 0;
      let diffDeletions = 0;
      if (diffIntegrityValid && diffDisk.text !== null) {
        const parsedDiff = parseUnifiedDiff(diffDisk.text, { maxTotalLines: 1, maxLinesPerFile: 1 });
        diffFiles = parsedDiff.fileSummaries;
        diffAdditions = parsedDiff.additions;
        diffDeletions = parsedDiff.deletions;
      } else {
        diffIntegrityValid = false;
      }

      // 3. Verifications for this candidate (strictly scoped by candidateId + candidateDigest + requirementVersion)
      const candidateVerEvs = detail.evidences
        .filter(
          (ev) =>
            ev.evidenceType === "verification_report" &&
            ev.candidateId === candidate.candidateId &&
            ev.candidateDigest === candidate.candidateDigest &&
            ev.requirementVersion === candidate.requirementVersion,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceId.localeCompare(b.evidenceId));

      const verifications: ReviewVerificationRun[] = [];
      const validVerReportByEvId = new Map<string, V02BVerificationReport>();
      for (const verEv of candidateVerEvs) {
        const planKey = verEv.verificationPlanVersion !== null
          ? `${String(verEv.requirementVersion)}::${verEv.verificationPlanVersion}`
          : null;
        const planEntry = planKey !== null ? planByKey.get(planKey) : undefined;
        const planRevision = planEntry?.revision ?? (planKey !== null ? planRevByKey.get(planKey)?.revision ?? null : null);
        const isCurrentPlan = latestPlanForReq !== null && verEv.verificationPlanVersion === latestPlanForReq;
        const isSupersededPlan = latestPlanForReq !== null && verEv.verificationPlanVersion !== null && verEv.verificationPlanVersion !== latestPlanForReq;
        const disk = diskCheckByEvidenceId.get(verEv.evidenceId);
        if (!verEv.valid || disk === undefined || !disk.ok || disk.text === null) {
          verifications.push({
            evidenceId: verEv.evidenceId,
            nodeId: verEv.nodeId,
            attemptId: verEv.attemptId,
            verificationPlanVersion: verEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(disk?.reason ?? "程序验证报告缺失或 SHA-256 不一致。"),
            status: null,
            passed: null,
            failureCode: null,
            cleanReplayVerified: null,
            protectedPathsUntouched: null,
            totalTests: null,
            passedTests: null,
            failedTests: null,
            durationMs: null,
            summary: null,
            sanitizedError: null,
            cases: [],
            minimalFailureHandoff: null,
            createdAt: verEv.createdAt,
          });
          continue;
        }
        const parsed = parseJsonObject(disk.text);
        if (parsed === null || planEntry === undefined || !planEntry.valid || planEntry.plan === null || verEv.nodeId === null || verEv.attemptId === null) {
          verifications.push({
            evidenceId: verEv.evidenceId,
            nodeId: verEv.nodeId,
            attemptId: verEv.attemptId,
            verificationPlanVersion: verEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(planEntry !== undefined && !planEntry.valid ? `对应测试方案校验失败：${planEntry.reason}` : "验证报告缺少有效 JSON、测试方案或节点尝试绑定。"),
            status: null,
            passed: null,
            failureCode: null,
            cleanReplayVerified: null,
            protectedPathsUntouched: null,
            totalTests: null,
            passedTests: null,
            failedTests: null,
            durationMs: null,
            summary: null,
            sanitizedError: null,
            cases: [],
            minimalFailureHandoff: null,
            createdAt: verEv.createdAt,
          });
          continue;
        }
        const checked = validateV02BVerificationReportContent(parsed, {
          taskId,
          candidate,
          plan: planEntry.plan,
          expectedReqVersion: candidate.requirementVersion,
          expectedNodeId: verEv.nodeId,
          expectedAttemptId: verEv.attemptId,
          expectedReportPath: verEv.filePath,
          expectedTestPlanPath: planEntry.evidence.filePath,
          expectedTestPlanSha256: planEntry.evidence.contentSha256,
        });
        if (!checked.ok || checked.report === undefined) {
          verifications.push({
            evidenceId: verEv.evidenceId,
            nodeId: verEv.nodeId,
            attemptId: verEv.attemptId,
            verificationPlanVersion: verEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(checked.ok ? "验证报告结构缺失。" : checked.reason),
            status: null,
            passed: null,
            failureCode: null,
            cleanReplayVerified: null,
            protectedPathsUntouched: null,
            totalTests: null,
            passedTests: null,
            failedTests: null,
            durationMs: null,
            summary: null,
            sanitizedError: null,
            cases: [],
            minimalFailureHandoff: null,
            createdAt: verEv.createdAt,
          });
          continue;
        }
        const report = checked.report;
        validVerReportByEvId.set(verEv.evidenceId, report);
        verifications.push({
          evidenceId: verEv.evidenceId,
          nodeId: verEv.nodeId,
          attemptId: verEv.attemptId,
          verificationPlanVersion: report.verificationPlanVersion,
          planRevision,
          isCurrentPlan,
          isSupersededPlan,
          integrityValid: true,
          validationError: null,
          status: report.status,
          passed: report.passed,
          failureCode: report.failureCode,
          cleanReplayVerified: report.cleanReplayVerified,
          protectedPathsUntouched: report.protectedPathsUntouched,
          totalTests: report.totalTests,
          passedTests: report.passedTests,
          failedTests: report.failedTests,
          durationMs: report.durationMs,
          summary: redactText(report.summary),
          sanitizedError: report.sanitizedError !== null ? redactText(report.sanitizedError) : null,
          cases: report.cases.map((c) => ({
            ...c,
            name: redactText(c.name),
            minimalRepro: redactText(c.minimalRepro),
            expected: redactText(c.expected),
            actual: redactText(c.actual),
            message: c.message !== null ? redactText(c.message) : null,
          })),
          minimalFailureHandoff: report.minimalFailureHandoff,
          createdAt: verEv.createdAt,
        });
      }

      // 4. Hard checks (reusing inspectV02CHardChecks on latest validated verification + intact diff)
      const latestCurrentVer = verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
      const latestAnyValidVer = verifications.filter((v) => v.integrityValid).at(-1) ?? null;
      const hardCheckVer = (latestCurrentVer?.integrityValid ? latestCurrentVer : latestAnyValidVer);
      let hardChecks: readonly V02CHardCheckResult[] = [];
      if (hardCheckVer !== null && diffIntegrityValid && diffDisk.text !== null) {
        const verReport = validVerReportByEvId.get(hardCheckVer.evidenceId);
        if (verReport !== undefined) {
          hardChecks = inspectV02CHardChecks({ candidate, diffText: diffDisk.text, verifierReport: verReport });
        }
      }

      // 5. Reviews for this candidate (strictly scoped by candidateId + candidateDigest + requirementVersion)
      const candidateReviewEvs = detail.evidences
        .filter(
          (ev) =>
            ev.evidenceType === "review_report" &&
            ev.candidateId === candidate.candidateId &&
            ev.candidateDigest === candidate.candidateDigest &&
            ev.requirementVersion === candidate.requirementVersion,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceId.localeCompare(b.evidenceId));
      const devAttempt = attemptById.get(candidate.attemptId) ?? null;
      const reviews: ReviewReviewerRun[] = [];
      let latestValidCurrentReviewRaw: Readonly<Record<string, unknown>> | null = null;

      for (const revEv of candidateReviewEvs) {
        const planKey = revEv.verificationPlanVersion !== null
          ? `${String(revEv.requirementVersion)}::${revEv.verificationPlanVersion}`
          : null;
        const planEntry = planKey !== null ? planByKey.get(planKey) : undefined;
        const planRevision = planEntry?.revision ?? (planKey !== null ? planRevByKey.get(planKey)?.revision ?? null : null);
        const isCurrentPlan = latestPlanForReq !== null && revEv.verificationPlanVersion === latestPlanForReq;
        const isSupersededPlan = latestPlanForReq !== null && revEv.verificationPlanVersion !== null && revEv.verificationPlanVersion !== latestPlanForReq;
        const disk = diskCheckByEvidenceId.get(revEv.evidenceId);
        if (!revEv.valid || disk === undefined || !disk.ok || disk.text === null) {
          reviews.push({
            evidenceId: revEv.evidenceId,
            nodeId: revEv.nodeId,
            attemptId: revEv.attemptId,
            reviewId: null,
            verificationPlanVersion: revEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(disk?.reason ?? "审阅报告缺失或 SHA-256 不一致。"),
            status: null,
            verdict: null,
            reviewerClaimedDeliveryEligible: null,
            failureCode: null,
            summary: null,
            reviewerSessionId: null,
            developerSessionId: null,
            testerSessionId: null,
            freshSessionVerified: null,
            protectedPathsVerifiedUntouched: null,
            independence: null,
            persistedIndependenceValid: null,
            criteriaResults: [],
            risks: [],
            createdAt: revEv.createdAt,
          });
          continue;
        }
        const parsed = parseJsonObject(disk.text);
        const revAttempt = revEv.attemptId !== null ? (attemptById.get(revEv.attemptId) ?? null) : null;
        const matchingVerEv = candidateVerEvs
          .filter((v) => v.verificationPlanVersion === revEv.verificationPlanVersion)
          .at(-1);
        const independenceCheck = derivePersistedIndependenceFacts(task, devAttempt, revAttempt);
        let reviewValid = false;
        let validationError: string | null = null;
        if (
          parsed === null ||
          req === undefined ||
          planEntry === undefined ||
          !planEntry.valid ||
          planEntry.plan === null ||
          revEv.nodeId === null ||
          revEv.attemptId === null ||
          matchingVerEv === undefined ||
          devSessionId === null ||
          !independenceCheck.ok
        ) {
          validationError = !independenceCheck.ok
            ? independenceCheck.reason
            : devSessionId === null
              ? "缺少可校验的开发会话标识，无法完整核验审阅报告独立性。"
              : "审阅报告缺少有效的测试方案、验证报告或节点尝试绑定。";
        } else {
          const checked = validateV02BReviewReportContent(parsed, {
            sourceMode: task.configSnapshot["sourceMode"],
            taskId,
            candidate,
            frozenReq: req,
            expectedPlanVersion: planEntry.plan.verificationPlanVersion,
            expectedNodeId: revEv.nodeId,
            expectedAttemptId: revEv.attemptId,
            expectedReportPath: revEv.filePath,
            expectedVerificationReportPath: matchingVerEv.filePath,
            expectedDeveloperSessionId: devSessionId,
            expectedTesterSessionId: planEntry.plan.testerSessionId,
            expectedIndependencePolicy: independenceCheck.policy,
            actualIndependenceFacts: independenceCheck.facts,
            claimedDeliveryEligible: false,
          });
          if (checked.ok) {
            reviewValid = true;
          } else {
            validationError = checked.reason;
          }
        }

        if (!reviewValid || parsed === null) {
          reviews.push({
            evidenceId: revEv.evidenceId,
            nodeId: revEv.nodeId,
            attemptId: revEv.attemptId,
            reviewId: null,
            verificationPlanVersion: revEv.verificationPlanVersion,
            planRevision,
            isCurrentPlan,
            isSupersededPlan,
            integrityValid: false,
            validationError: redactText(validationError ?? "审阅报告结构校验失败。"),
            status: null,
            verdict: null,
            reviewerClaimedDeliveryEligible: null,
            failureCode: null,
            summary: null,
            reviewerSessionId: null,
            developerSessionId: null,
            testerSessionId: null,
            freshSessionVerified: null,
            protectedPathsVerifiedUntouched: null,
            independence: null,
            persistedIndependenceValid: independenceCheck.ok,
            criteriaResults: [],
            risks: [],
            createdAt: revEv.createdAt,
          });
          continue;
        }

        if (isCurrentPlan) {
          latestValidCurrentReviewRaw = parsed;
        }
        const rawCriteria = Array.isArray(parsed["criteriaResults"]) ? parsed["criteriaResults"] : [];
        const criteriaResults = rawCriteria
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) => ({
            id: String(item["id"]),
            status: item["status"] as "pass" | "fail" | "insufficient_evidence",
            evidence: redactText(String(item["evidence"])),
          }));
        const independence = isRecord(parsed["independence"])
          ? (parsed["independence"] as unknown as CrossModelIndependenceReport)
          : null;
        const isolationProof = isRecord(parsed["isolationProof"]) ? parsed["isolationProof"] : null;
        const freshSessionVerified = isolationProof?.["freshSession"] === true;
        const verdict = parsed["verdict"] as "approve" | "request_changes" | "blocked";
        const risks: string[] = [];
        if (Array.isArray(parsed["risks"])) {
          for (const item of parsed["risks"]) {
            if (typeof item === "string" && item.trim().length > 0) risks.push(redactText(item.trim()));
          }
        }
        if (independence !== null && independence.effectiveLevel === "independent_session_only") {
          risks.push("独立性仅停留在离线/独立会话层级，未构成严格跨模型真实核验。");
        }
        if (independence !== null && !independence.passed) {
          risks.push(`独立性策略未满足：${redactText(independence.reason)}`);
        }
        if (verdict !== "approve") {
          risks.push(`Reviewer 结论为 ${verdict}，未批准该候选。`);
        }
        for (const item of criteriaResults) {
          if (item.status !== "pass") {
            risks.push(`${item.id} 审阅结论为 ${item.status}：${item.evidence}`);
          }
        }
        reviews.push({
          evidenceId: revEv.evidenceId,
          nodeId: revEv.nodeId,
          attemptId: revEv.attemptId,
          reviewId: typeof parsed["reviewId"] === "string" ? parsed["reviewId"] : null,
          verificationPlanVersion: typeof parsed["verificationPlanVersion"] === "string" ? parsed["verificationPlanVersion"] : revEv.verificationPlanVersion,
          planRevision,
          isCurrentPlan,
          isSupersededPlan,
          integrityValid: true,
          validationError: null,
          status: typeof parsed["status"] === "string" ? parsed["status"] : null,
          verdict,
          reviewerClaimedDeliveryEligible: parsed["deliveryEligible"] === true,
          failureCode: typeof parsed["failureCode"] === "string" ? parsed["failureCode"] : null,
          summary: typeof parsed["summary"] === "string" ? redactText(parsed["summary"]) : null,
          reviewerSessionId: typeof parsed["reviewerSessionId"] === "string" ? parsed["reviewerSessionId"] : null,
          developerSessionId: typeof parsed["developerSessionId"] === "string" ? parsed["developerSessionId"] : null,
          testerSessionId: typeof parsed["testerSessionId"] === "string" ? parsed["testerSessionId"] : null,
          freshSessionVerified,
          protectedPathsVerifiedUntouched: typeof parsed["protectedPathsVerifiedUntouched"] === "boolean" ? parsed["protectedPathsVerifiedUntouched"] : null,
          independence,
          persistedIndependenceValid: independenceCheck.ok,
          criteriaResults,
          risks: [...new Set(risks)],
          createdAt: revEv.createdAt,
        });
      }
      candidateReviewRawById.set(candidate.candidateId, latestValidCurrentReviewRaw);

      // 6. Three-way gate (Programmatic vs Hard Checks vs Reviewer vs Orchestrator Authorization)
      const latestCurrentReview = reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
      const latestAnyReview = reviews.at(-1) ?? null;
      const latestAnyVer = verifications.at(-1) ?? null;

      let progGate: ReviewCandidateDetail["threeWayGate"]["programmaticVerification"];
      if (latestCurrentVer !== null) {
        if (!latestCurrentVer.integrityValid) {
          progGate = {
            status: "invalid_evidence",
            label: "证据损坏",
            planVersion: latestCurrentVer.verificationPlanVersion,
            summary: latestCurrentVer.validationError ?? "当前方案验证报告损坏。",
          };
        } else if (latestCurrentVer.passed === true) {
          progGate = {
            status: "passed",
            label: "程序验证通过",
            planVersion: latestCurrentVer.verificationPlanVersion,
            summary: `计划 ${latestCurrentVer.verificationPlanVersion ?? "-"}：${String(latestCurrentVer.passedTests ?? 0)}/${String(latestCurrentVer.totalTests ?? 0)} 项用例通过${latestCurrentVer.cleanReplayVerified ? "（干净副本重放已核验）" : ""}。`,
          };
        } else {
          progGate = {
            status: "failed",
            label: "程序验证失败",
            planVersion: latestCurrentVer.verificationPlanVersion,
            summary: `计划 ${latestCurrentVer.verificationPlanVersion ?? "-"}：${String(latestCurrentVer.failedTests ?? 0)}/${String(latestCurrentVer.totalTests ?? 0)} 项用例失败。`,
          };
        }
      } else if (latestAnyVer !== null) {
        progGate = {
          status: "stale",
          label: "仅含旧计划验证（已过期）",
          planVersion: latestAnyVer.verificationPlanVersion,
          summary: `仅有旧方案 ${latestAnyVer.verificationPlanVersion ?? "-"} 的验证记录；当前方案 ${latestPlanForReq ?? "-"} 尚未完成重测。`,
        };
      } else {
        progGate = {
          status: "not_run",
          label: "尚未执行程序验证",
          planVersion: latestPlanForReq,
          summary: "当前候选尚无程序验证记录。",
        };
      }

      let hardGate: ReviewCandidateDetail["threeWayGate"]["hardChecks"];
      if (!diffIntegrityValid) {
        hardGate = {
          status: "invalid_evidence",
          label: "Diff 证据损坏",
          failedIds: [],
          summary: diffDiagnostic ?? "候选封存 Diff 缺失或摘要不一致，无法核验硬性检查。",
        };
      } else if (hardChecks.length === 0) {
        hardGate = {
          status: "not_run",
          label: "尚未完成硬性检查",
          failedIds: [],
          summary: "需要程序验证与封存 Diff 齐全后才可完成全部硬性检查。",
        };
      } else {
        const failedHard = hardChecks.filter((item) => !item.passed);
        if (failedHard.length === 0) {
          hardGate = {
            status: "passed",
            label: "硬性检查全部通过",
            failedIds: [],
            summary: `${String(hardChecks.length)}/${String(hardChecks.length)} 项硬性检查通过（允许路径、受保护路径、禁止行为静态检查）。`,
          };
        } else {
          hardGate = {
            status: "failed",
            label: "硬性检查失败（阻断交付）",
            failedIds: failedHard.map((item) => item.id),
            summary: failedHard.map((item) => `${item.id}: ${item.reason}`).join("；"),
          };
        }
      }

      let reviewGate: ReviewCandidateDetail["threeWayGate"]["reviewerJudgment"];
      if (latestCurrentReview !== null) {
        if (!latestCurrentReview.integrityValid) {
          reviewGate = {
            status: "invalid_evidence",
            label: "审阅证据损坏",
            verdict: null,
            summary: latestCurrentReview.validationError ?? "审阅报告损坏。",
          };
        } else if (latestCurrentReview.verdict === "approve" && latestCurrentReview.reviewerClaimedDeliveryEligible === true) {
          reviewGate = {
            status: "approved",
            label: "Reviewer 同意",
            verdict: "approve",
            summary: latestCurrentReview.summary ?? "Reviewer 同意当前候选（仍需编排器最终授权）。",
          };
        } else if (latestCurrentReview.verdict === "request_changes") {
          reviewGate = {
            status: "request_changes",
            label: "Reviewer 要求修改",
            verdict: "request_changes",
            summary: latestCurrentReview.summary ?? "Reviewer 指出实现缺陷并退回。",
          };
        } else if (latestCurrentReview.criteriaResults.some((c) => c.status === "insufficient_evidence")) {
          reviewGate = {
            status: "insufficient_evidence",
            label: "Reviewer 判定证据不足",
            verdict: latestCurrentReview.verdict,
            summary: latestCurrentReview.summary ?? "Reviewer 要求补充验证证据或澄清需求。",
          };
        } else {
          reviewGate = {
            status: "blocked",
            label: "Reviewer 阻断",
            verdict: latestCurrentReview.verdict,
            summary: latestCurrentReview.summary ?? "Reviewer 阻断当前候选。",
          };
        }
      } else if (latestAnyReview !== null) {
        reviewGate = {
          status: "stale",
          label: "仅含旧计划审阅（已过期）",
          verdict: latestAnyReview.verdict,
          summary: `仅有旧方案 ${latestAnyReview.verificationPlanVersion ?? "-"} 的审阅记录；当前方案 ${latestPlanForReq ?? "-"} 尚未重新审阅。`,
        };
      } else {
        reviewGate = {
          status: "not_run",
          label: "Reviewer 未执行",
          verdict: null,
          summary: hardGate.status === "failed"
            ? "硬性检查已失败阻断流程，Reviewer 未执行。"
            : progGate.status === "failed"
              ? "程序验证未通过，候选已直接退回返工，Reviewer 未执行。"
              : "当前候选尚未进入独立审阅。",
        };
      }

      let authResult = orchestrator.verifyCandidateAuthorization(taskId, candidate.candidateId);
      if (isCurrentFinal && authResult.authorized) {
        if (taskView.bindingIntegrity !== "valid") {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: "binding_integrity_failed",
            reason: "任务冻结绑定校验失败，编排器已拒绝采信当前授权。",
            matchedEvidenceIds: [],
          };
        } else if (!taskView.configuration.valid) {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: "configuration_snapshot_invalid",
            reason: "冻结配置快照缺失或完整性校验失败，编排器已拒绝采信当前授权。",
            matchedEvidenceIds: [],
          };
        } else if (!taskView.result.fixtureDeliveryEligible) {
          authResult = {
            ...authResult,
            authorized: false,
            failureCode: taskView.result.diagnostic?.code ?? "evidence_integrity_failed",
            reason: taskView.result.diagnostic?.message ?? "最终候选必要证据或报告完整性校验未通过，授权已撤销。",
            matchedEvidenceIds: [],
          };
        }
      }

      // 7. Rework transition (A -> B) using real persisted handoff & file comparison
      let reworkTransition: ReviewCandidateReworkTransition | null = null;
      if (candidate.round > 1) {
        const prevCandidate = allCandidates.find(
          (c) => c.requirementVersion === candidate.requirementVersion && c.round === candidate.round - 1,
        );
        const handoff = devReceivedHandoff ?? (() => {
          try {
            return orchestrator.resolveReworkHandoff(taskId, candidate.requirementVersion, candidate.round);
          } catch {
            return null;
          }
        })();
        if (prevCandidate !== undefined && handoff !== null) {
          const prevSet = new Set(prevCandidate.changedFiles);
          const currSet = new Set(candidate.changedFiles);
          reworkTransition = {
            previousCandidateId: prevCandidate.candidateId,
            previousRound: prevCandidate.round,
            previousCandidateDigest: prevCandidate.candidateDigest,
            verificationPlanVersion: handoff.verificationPlanVersion,
            failedCriteria: handoff.failedCriteria,
            minimalRepro: redactText(handoff.minimalRepro),
            expected: redactText(handoff.expected),
            actual: redactText(handoff.actual),
            handoffEvidenceRefs: handoff.evidenceRefs,
            includesTestSourceCode: false,
            changedFilesComparison: {
              previousFiles: prevCandidate.changedFiles,
              currentFiles: candidate.changedFiles,
              addedInCurrent: candidate.changedFiles.filter((f) => !prevSet.has(f)),
              removedFromPrevious: prevCandidate.changedFiles.filter((f) => !currSet.has(f)),
              presentInBoth: candidate.changedFiles.filter((f) => prevSet.has(f)),
            },
            reverifiedUnderPlanVersion: latestCurrentVer?.verificationPlanVersion ?? null,
            reverificationPassed: latestCurrentVer?.integrityValid ? latestCurrentVer.passed : null,
            rereviewVerdict: latestCurrentReview?.integrityValid ? latestCurrentReview.verdict : null,
            reworkResolved:
              latestCurrentVer?.integrityValid === true &&
              latestCurrentVer.passed === true &&
              hardGate.status === "passed" &&
              latestCurrentReview?.integrityValid === true &&
              latestCurrentReview.verdict === "approve",
          };
        }
      }

      // 8. Per-AC acceptance criteria evidence matrix for this candidate
      const plansForReq = plansByReq.get(candidate.requirementVersion) ?? [];
      const criteriaEvidence = this.buildCriteriaMatrix({
        criteria: reqCriteria,
        requirementVersion: candidate.requirementVersion,
        baselineRef: task.baselineRef,
        candidate,
        lifecycleRole,
        plansForReq,
        latestPlanForReq,
        planRevByKey,
        verifications,
        hardChecks,
        hardGate,
        reviews,
        hasBaselineVerifierEvidence: detail.evidences.some(
          (ev) => ev.evidenceType === "baseline_verifier" && ev.requirementVersion === candidate.requirementVersion,
        ),
        finalCriticalInvalid: isCurrentFinal && (criticalInvalidCount > 0 || taskView.bindingIntegrity !== "valid" || !taskView.configuration.valid),
      });

      candidateDetails.push({
        candidateId: candidate.candidateId,
        round: candidate.round,
        requirementVersion: candidate.requirementVersion,
        sourceRunId: candidate.sourceRunId,
        candidateDigest: candidate.candidateDigest,
        diffSha256: candidate.diffSha256,
        snapshotSha256: candidate.snapshotSha256,
        status: candidate.status,
        lifecycleRole,
        lifecycleLabel: lifecycleLabelFor(lifecycleRole),
        isCurrentRequirement: isCurrentReq,
        isCurrentFinal,
        changedFiles: candidate.changedFiles,
        createdAt: candidate.createdAt,
        sealedAt: candidate.sealedAt,
        developerSummary: {
          evidenceId: devEv?.evidenceId ?? null,
          integrityValid: devIntegrityValid,
          diagnostic: devDiagnostic !== null ? redactText(devDiagnostic) : null,
          developerSessionId: devSessionId,
          unauthorizedPaths: devUnauthorizedPaths,
          symlinkViolations: devSymlinkViolations,
          receivedReworkHandoff: devReceivedHandoff,
        },
        diffSummary: {
          evidenceId: diffEv?.evidenceId ?? null,
          integrityValid: diffIntegrityValid,
          diagnostic: diffDiagnostic !== null ? redactText(diffDiagnostic) : null,
          baselineRef: task.baselineRef,
          fileCount: diffFiles.length,
          additions: diffAdditions,
          deletions: diffDeletions,
          files: diffFiles,
        },
        verificationPlanVersions: [...new Set(verifications.map((v) => v.verificationPlanVersion).filter((v): v is string => v !== null))],
        currentPlanVersion: latestPlanForReq,
        verifications,
        hardChecks,
        reviews,
        threeWayGate: {
          programmaticVerification: progGate,
          hardChecks: hardGate,
          reviewerJudgment: reviewGate,
          orchestratorAuthorization: authResult,
        },
        reworkTransition,
        criteriaEvidence,
      });
    }

    // Fallback AC matrix when no candidates exist yet (e.g. queued/running/design waiting_decision/cancelled early)
    const currentReq = reqByVersion.get(task.currentRequirementVersion);
    const fallbackCriteria: readonly NumberedAcceptanceCriterion[] =
      currentReq !== undefined && currentReq.acceptanceCriteria.length > 0
        ? currentReq.acceptanceCriteria
        : (taskView.binding?.fixture.acceptanceCriteria ?? []);
    const fallbackCriteriaEvidence = this.buildCriteriaMatrix({
      criteria: fallbackCriteria,
      requirementVersion: task.currentRequirementVersion,
      baselineRef: task.baselineRef,
      candidate: null,
      lifecycleRole: "current_final",
      plansForReq: plansByReq.get(task.currentRequirementVersion) ?? [],
      latestPlanForReq: currentReqLatestPlanVersion,
      planRevByKey,
      verifications: [],
      hardChecks: [],
      hardGate: { status: "not_run", label: "尚未执行硬性检查", failedIds: [], summary: "尚无封存候选。" },
      reviews: [],
      hasBaselineVerifierEvidence: detail.evidences.some(
        (ev) => ev.evidenceType === "baseline_verifier" && ev.requirementVersion === task.currentRequirementVersion,
      ),
      finalCriticalInvalid: criticalInvalidCount > 0 || taskView.bindingIntegrity !== "valid" || !taskView.configuration.valid,
    });

    // Build execution timeline (nodes, dependencies, attempts, events)
    const depsByNodeId = new Map<string, NodeDependencyRecord[]>();
    for (const dep of detail.dependencies) {
      const list = depsByNodeId.get(dep.nodeId) ?? [];
      list.push(dep);
      depsByNodeId.set(dep.nodeId, list);
    }
    const attemptsByNodeId = new Map<string, ExecutionAttemptRecord[]>();
    for (const att of detail.attempts) {
      const list = attemptsByNodeId.get(att.nodeId) ?? [];
      list.push(att);
      attemptsByNodeId.set(att.nodeId, list);
    }
    const evidenceIdsByAttemptId = new Map<string, string[]>();
    for (const ev of detail.evidences) {
      if (ev.attemptId !== null) {
        const list = evidenceIdsByAttemptId.get(ev.attemptId) ?? [];
        list.push(ev.evidenceId);
        evidenceIdsByAttemptId.set(ev.attemptId, list);
      }
    }
    const orderedNodes = [...detail.nodes].sort(
      (a, b) =>
        a.requirementVersion - b.requirementVersion ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.round - b.round ||
        a.nodeId.localeCompare(b.nodeId),
    );
    const timelineNodes: ReviewTimelineNode[] = orderedNodes.map((node) => {
      const nodeDeps = (depsByNodeId.get(node.nodeId) ?? []).map((dep) => {
        const upstream = nodeById.get(dep.dependsOnNodeId);
        return {
          dependsOnNodeId: dep.dependsOnNodeId,
          dependsOnNodeKey: upstream?.nodeKey ?? null,
          dependsOnNodeType: upstream?.nodeType ?? null,
          dependencyType: dep.dependencyType,
          requiredStatus: dep.requiredStatus,
          satisfied: upstream?.status === dep.requiredStatus,
        };
      });
      const nodeAttempts = [...(attemptsByNodeId.get(node.nodeId) ?? [])]
        .sort((a, b) => a.attemptNo - b.attemptNo || a.startedAt.localeCompare(b.startedAt))
        .map((att) => {
          const prov = provenanceForAttempt(att);
          const ledgerMs = usageMsByAttemptId.get(att.attemptId);
          const computedMs = att.finishedAt !== null
            ? Math.max(0, Date.parse(att.finishedAt) - Date.parse(att.startedAt))
            : null;
          return {
            attemptId: att.attemptId,
            attemptNo: att.attemptNo,
            status: att.status,
            executorKind: att.executorKind,
            executionMode: att.executionMode,
            provenanceCategory: prov.category,
            provenanceLabel: prov.label,
            startedAt: att.startedAt,
            finishedAt: att.finishedAt,
            durationMs: ledgerMs ?? computedMs,
            requestedModel: att.requestedModel,
            returnedModel: att.returnedModel,
            verifiedUpstreamModel: att.verifiedUpstreamModel,
            modelVerificationStatus: att.modelVerificationStatus,
            usageSource: att.usageSource,
            billingMode: att.billingMode,
            exitConfirmed: att.exitConfirmed,
            artifactSealed: att.artifactSealed,
            failureCode: att.failureCode,
            errorSummary: att.errorSummary !== null ? redactText(att.errorSummary) : null,
            evidenceIds: evidenceIdsByAttemptId.get(att.attemptId) ?? [],
          };
        });
      const planRev = node.verificationPlanVersion !== null
        ? planRevByKey.get(`${String(node.requirementVersion)}::${node.verificationPlanVersion}`)?.revision ?? null
        : null;
      return {
        nodeId: node.nodeId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        role: node.role,
        actorCategory: node.role === "verifier" || node.nodeType === "verify" ? "programmatic_verifier" : "role_agent",
        requirementVersion: node.requirementVersion,
        round: node.round,
        status: node.status,
        candidateId: node.candidateId,
        candidateDigest: node.candidateDigest,
        verificationPlanVersion: node.verificationPlanVersion,
        isRework: node.nodeType === "develop" && node.round > 1,
        isSupplemental: (node.nodeType === "test_plan" && node.round > 1) || (planRev !== null && planRev > 1),
        resultSummary: node.resultSummary !== null ? redactText(node.resultSummary) : null,
        failureCode: node.failureCode,
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
        dependencies: nodeDeps,
        attempts: nodeAttempts,
      };
    });

    const interestingEventTypes = new Set<OrchestrationEventRecord["eventType"]>([
      "task_created",
      "requirement_frozen",
      "requirement_superseded",
      "candidate_sealed",
      "candidate_status_changed",
      "disagreement_classified",
      "supplement_requested",
      "decision_requested",
      "decision_resolved",
      "decision_expired",
      "execution_limit_reached",
      "safe_retry_scheduled",
      "task_status_changed",
      "task_cancel_requested",
      "task_cancelled",
    ]);
    const events: ReviewEventHighlight[] = detail.events
      .filter((ev) => interestingEventTypes.has(ev.eventType) && ev.processingResult === "applied")
      .slice(-60)
      .map((ev) => ({
        seq: ev.seq,
        eventId: ev.eventId,
        eventType: ev.eventType,
        requirementVersion: ev.requirementVersion,
        round: ev.round,
        nodeId: ev.nodeId,
        candidateId: ev.candidateId,
        processingResult: ev.processingResult,
        summary: summarizeEvent(ev),
        createdAt: ev.createdAt,
      }));
    const deduplicatedEventCount = detail.events.filter((ev) => ev.processingResult === "deduplicated").length;
    const rejectedEventCount = detail.events.filter((ev) => ev.processingResult.startsWith("rejected_")).length;

    // Final candidate & delivery summary
    const finalCandidateDetail = finalCandidate !== null
      ? (candidateDetails.find((c) => c.candidateId === finalCandidate.candidateId) ?? null)
      : null;
    const defaultCandidateDetail = finalCandidateDetail ?? candidateDetails.at(-1) ?? null;

    const activeBlockers: string[] = [];
    if (taskView.bindingIntegrity !== "valid") {
      activeBlockers.push("任务冻结绑定完整性校验失败，当前结果不可采信。");
    }
    if (!taskView.configuration.valid) {
      activeBlockers.push(`冻结四角色配置快照异常：${redactText(String(taskView.configuration.diagnostic?.["message"] ?? "快照不可用"))}`);
    }
    if (criticalInvalidCount > 0) {
      activeBlockers.push(`最终候选必要证据链存在 ${String(criticalInvalidCount)} 项损坏或缺失，已撤销有效授权展示。`);
    }
    if (collabReportError !== null) {
      activeBlockers.push(`汇总报告校验异常：${redactText(collabReportError)}`);
    }
    const pendingDecisions = decisions.filter((d) => d.status === "pending");
    for (const pending of pendingDecisions) {
      activeBlockers.push(`等待本地人工裁决（只读查看，V03-B2 不提供裁决操作）：${redactText(pending.question)}`);
    }
    if (taskView.recovery.viewOnlyAfterRestart) {
      activeBlockers.push("服务重启后仅支持只读查看持久化状态，不自动续跑。");
    }
    if (task.status !== "ready_for_delivery" && pendingDecisions.length === 0) {
      activeBlockers.push(`当前任务状态为 ${task.status}${task.failureCode !== null ? `（${task.failureCode}）` : ""}：${redactText(task.statusReason ?? "尚未达到本地可交付状态。")}`);
    }
    if (finalCandidateDetail !== null) {
      if (finalCandidateDetail.threeWayGate.hardChecks.status === "failed") {
        activeBlockers.push(`硬性检查未通过：${finalCandidateDetail.threeWayGate.hardChecks.summary}`);
      }
      if (finalCandidateDetail.threeWayGate.programmaticVerification.status === "failed") {
        activeBlockers.push(`程序验证未通过：${finalCandidateDetail.threeWayGate.programmaticVerification.summary}`);
      }
      if (
        finalCandidateDetail.threeWayGate.reviewerJudgment.status !== "approved" &&
        finalCandidateDetail.threeWayGate.hardChecks.status !== "failed" &&
        finalCandidateDetail.threeWayGate.programmaticVerification.status === "passed"
      ) {
        activeBlockers.push(`Reviewer 未批准：${finalCandidateDetail.threeWayGate.reviewerJudgment.summary}`);
      }
      if (!finalCandidateDetail.threeWayGate.orchestratorAuthorization.authorized && task.status === "ready_for_delivery") {
        activeBlockers.push(`编排器授权未通过：${redactText(finalCandidateDetail.threeWayGate.orchestratorAuthorization.reason)}`);
      }
    } else if (task.status === "ready_for_delivery") {
      activeBlockers.push("当前需求版本尚无封存候选。");
    }

    const fixtureDeliveryEligible = taskView.result.fixtureDeliveryEligible && finalCandidateDetail?.threeWayGate.orchestratorAuthorization.authorized === true;
    if (taskView.result.fixtureDeliveryEligible && !fixtureDeliveryEligible) {
      taskView = {
        ...taskView,
        result: {
          ...taskView.result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          diagnostic: {
            code: "candidate_authorization_revoked",
            message: finalCandidateDetail?.threeWayGate.orchestratorAuthorization.reason ?? "最终候选未通过授权复核。",
          },
        },
      };
    }

    const remainingRisks: string[] = [
      "当前任务为离线 Mock 固定样例演练（offline_mock_fixture），未在真实登记仓库执行，realDeliveryAuthorized 固定为 false。",
      "Token 与实际模型费用保持 unknown；独立性仅停留在离线配置/会话层级，不代表严格跨模型真实核验。",
    ];
    if (historicalInvalidCount > 0) {
      remainingRisks.push(`存在 ${String(historicalInvalidCount)} 项历史非必要证据异常（不影响当前最终候选授权链，但建议复核原因）。`);
    }
    if (finalCandidateDetail !== null) {
      const latestRev = finalCandidateDetail.reviews.filter((r) => r.isCurrentPlan).at(-1);
      if (latestRev !== undefined) {
        for (const risk of latestRev.risks) remainingRisks.push(risk);
      }
      if (finalCandidateDetail.reworkTransition !== null && !finalCandidateDetail.reworkTransition.reworkResolved) {
        remainingRisks.push("返工后尚未完成全量重测与重新审阅。");
      }
    }
    const unmetConditions = fixtureDeliveryEligible
      ? []
      : (activeBlockers.length > 0 ? [...new Set(activeBlockers)] : ["当前任务尚未满足本地离线交付条件。"]);

    const finalLatestVer = finalCandidateDetail?.verifications.filter((v) => v.isCurrentPlan && v.integrityValid).at(-1)
      ?? finalCandidateDetail?.verifications.filter((v) => v.integrityValid).at(-1)
      ?? null;
    const finalLatestRev = finalCandidateDetail?.reviews.filter((r) => r.isCurrentPlan && r.integrityValid).at(-1)
      ?? finalCandidateDetail?.reviews.filter((r) => r.integrityValid).at(-1)
      ?? null;

    const commitSuggestion = buildDeterministicCommitSuggestion({
      title: taskView.binding?.title ?? taskView.title,
      requirement: taskView.binding?.requirement ?? currentReq?.rawRequirement ?? null,
      requirementVersion: task.currentRequirementVersion,
      candidate: finalCandidateDetail,
      eligibleForUse: fixtureDeliveryEligible,
      reviewRecord: finalCandidateDetail !== null ? (candidateReviewRawById.get(finalCandidateDetail.candidateId) ?? null) : null,
    });

    const v02cSourceMode = typeof task.configSnapshot["sourceMode"] === "string" ? task.configSnapshot["sourceMode"] : "mock";
    const evidenceSummary = evidenceDiagnostics.length === 0
      ? `全部 ${String(detail.evidences.length)} 项登记证据通过路径隔离、防符号链接与 SHA-256 完整性校验。`
      : criticalInvalidCount > 0
        ? `检测到 ${String(criticalInvalidCount)} 项最终候选必要证据异常、${String(historicalInvalidCount)} 项历史非必要证据异常；已撤销当前有效授权展示。`
        : `检测到 ${String(historicalInvalidCount)} 项历史非必要证据异常；当前最终候选必要证据链完整，未误伤最终候选授权。`;

    return {
      schemaVersion: "v03b2.task-review.1",
      task: taskView,
      header: {
        stopReason: collabReport !== null ? redactText(collabReport.stopReason) : (task.statusReason !== null ? redactText(task.statusReason) : null),
        orchestratorDecision: collabReport !== null ? redactText(collabReport.orchestratorDecision) : null,
        activeBlockers: [...new Set(activeBlockers)],
        currentRequirementVersion: task.currentRequirementVersion,
        finalCandidateId: finalCandidate?.candidateId ?? null,
        defaultCandidateId: defaultCandidateDetail?.candidateId ?? null,
        v02cScenario: persistedV02cScenario,
        executionProvenance: {
          simulated: true,
          workbenchMode: "offline_mock_fixture",
          v02cSourceMode,
          verifierIsAgent: false,
          roleActorLabel: v02cSourceMode === "real_cli" ? "真实外部 CLI 角色" : "离线 Mock 角色（非真实模型）",
          verifierLabel: "程序验证器（Node.js 干净副本实测，非 Agent）",
          reviewerLabel: "Reviewer 角色判断（独立会话，不替代程序验证与编排器授权）",
        },
      },
      requirementVersions: [...detail.requirementVersions]
        .sort((a, b) => a.version - b.version)
        .map((item) => ({
          version: item.version,
          status: item.status,
          rawRequirement: redactText(item.rawRequirement),
          frozenRequirementSummary: item.frozenRequirementSummary !== null ? redactText(item.frozenRequirementSummary) : null,
          requirementDigest: item.requirementDigest,
          sourceDesignId: item.sourceDesignId,
          parentVersion: item.parentVersion,
          createdAt: item.createdAt,
          frozenAt: item.frozenAt,
          acceptanceCriteria: item.acceptanceCriteria,
        })),
      timeline: {
        nodes: timelineNodes,
        decisions,
        disagreements,
        planRevisions: sortedPlanRevs,
        failureObservations,
        events,
        deduplicatedEventCount,
        rejectedEventCount,
      },
      candidates: candidateDetails,
      fallbackCriteriaEvidence,
      evidenceIntegrity: {
        total: detail.evidences.length,
        valid: validEvidenceCount,
        invalid: evidenceDiagnostics.length,
        criticalInvalidCount,
        historicalInvalidCount,
        diagnostics: evidenceDiagnostics,
        summary: evidenceSummary,
      },
      deliverySummary: {
        currentCandidateId: finalCandidateDetail?.candidateId ?? null,
        currentCandidateRound: finalCandidateDetail?.round ?? null,
        currentCandidateDigest: finalCandidateDetail?.candidateDigest ?? null,
        baselineRef: task.baselineRef,
        changedFiles: finalCandidateDetail?.changedFiles ?? [],
        additions: finalCandidateDetail?.diffSummary.additions ?? 0,
        deletions: finalCandidateDetail?.diffSummary.deletions ?? 0,
        verificationSummary: {
          executed: finalLatestVer !== null,
          passed: finalLatestVer?.passed ?? null,
          planVersion: finalLatestVer?.verificationPlanVersion ?? currentReqLatestPlanVersion,
          totalCases: finalLatestVer?.totalTests ?? 0,
          passedCases: finalLatestVer?.passedTests ?? 0,
          failedCases: finalLatestVer?.failedTests ?? 0,
          cleanReplayVerified: finalLatestVer?.cleanReplayVerified ?? null,
          hardChecksPassed: finalCandidateDetail?.hardChecks.filter((item) => item.passed).length ?? 0,
          hardChecksTotal: finalCandidateDetail?.hardChecks.length ?? 0,
        },
        reviewSummary: {
          executed: finalLatestRev !== null,
          verdict: finalLatestRev?.verdict ?? null,
          reviewerSessionId: finalLatestRev?.reviewerSessionId ?? null,
          freshSessionVerified: finalLatestRev?.freshSessionVerified ?? null,
          independencePolicy: taskView.configuration.independencePolicy,
          independenceEffectiveLevel: finalLatestRev?.independence?.effectiveLevel ?? null,
          independencePassed: finalLatestRev?.independence?.passed ?? null,
        },
        remainingRisks: [...new Set(remainingRisks)],
        unmetConditions,
        authorizationBasis: finalCandidateDetail !== null
          ? redactText(finalCandidateDetail.threeWayGate.orchestratorAuthorization.reason)
          : "当前需求版本尚未生成封存候选，无有效授权依据。",
        fixtureDeliveryEligible,
        realDeliveryAuthorized: false,
        commitSuggestion,
      },
    };
  }

  private buildCriteriaMatrix(params: {
    readonly criteria: readonly NumberedAcceptanceCriterion[];
    readonly requirementVersion: number;
    readonly baselineRef: string;
    readonly candidate: CandidateRecord | null;
    readonly lifecycleRole: CandidateLifecycleRole;
    readonly plansForReq: readonly { readonly evidence: EvidenceRecord; readonly valid: boolean; readonly plan: V02BSealedTestPlan | null; readonly reason: string; readonly revision: number }[];
    readonly latestPlanForReq: string | null;
    readonly planRevByKey: ReadonlyMap<string, V02CPlanRevisionRecord>;
    readonly verifications: readonly ReviewVerificationRun[];
    readonly hardChecks: readonly V02CHardCheckResult[];
    readonly hardGate: ReviewCandidateDetail["threeWayGate"]["hardChecks"];
    readonly reviews: readonly ReviewReviewerRun[];
    readonly hasBaselineVerifierEvidence: boolean;
    readonly finalCriticalInvalid: boolean;
  }): readonly ReviewCriterionEvidenceItem[] {
    const { criteria, requirementVersion, candidate, lifecycleRole, plansForReq, latestPlanForReq, planRevByKey, verifications, hardChecks, hardGate, reviews, finalCriticalInvalid } = params;
    const latestCurrentVer = verifications.filter((v) => v.isCurrentPlan).at(-1) ?? null;
    const latestCurrentRev = reviews.filter((r) => r.isCurrentPlan).at(-1) ?? null;
    const isHistoricalCandidate = lifecycleRole !== "current_final";

    return criteria.map((ac) => {
      const acId = ac.id.trim();
      const testerCases: ReviewCriterionTesterCase[] = [];
      for (const planEntry of plansForReq) {
        if (!planEntry.valid || planEntry.plan === null) continue;
        const planVersion = planEntry.plan.verificationPlanVersion;
        const revRec = planRevByKey.get(`${String(requirementVersion)}::${planVersion}`);
        const addedSet = new Set(revRec?.addedCaseIds ?? []);
        for (const item of planEntry.plan.expectedCases) {
          if (item.criterionId.trim() !== acId) continue;
          testerCases.push({
            caseId: item.caseId,
            title: redactText(item.title),
            expectedBehavior: redactText(item.expectedBehavior),
            verificationPlanVersion: planVersion,
            planRevision: planEntry.revision,
            isCurrentPlan: latestPlanForReq === planVersion,
            isAddedInRevision: planEntry.revision > 1 && addedSet.has(item.caseId),
            evidenceId: planEntry.evidence.evidenceId,
          });
        }
      }

      const currentProgrammaticResults: ReviewCriterionProgrammaticCase[] = [];
      const historicalProgrammaticResults: ReviewCriterionProgrammaticCase[] = [];
      for (const ver of verifications) {
        if (!ver.integrityValid || ver.verificationPlanVersion === null) continue;
        for (const c of ver.cases) {
          if (c.criterionId.trim() !== acId) continue;
          const mapped: ReviewCriterionProgrammaticCase = {
            caseId: c.caseId,
            name: c.name,
            passed: c.passed,
            minimalRepro: c.minimalRepro,
            expected: c.expected,
            actual: c.actual,
            message: c.message,
            verificationPlanVersion: ver.verificationPlanVersion,
            planRevision: ver.planRevision,
            isCurrentPlan: ver.isCurrentPlan,
            cleanReplayVerified: ver.cleanReplayVerified === true,
            protectedPathsUntouched: ver.protectedPathsUntouched === true,
            evidenceId: ver.evidenceId,
          };
          if (ver.isCurrentPlan) currentProgrammaticResults.push(mapped);
          else historicalProgrammaticResults.push(mapped);
        }
      }

      let reviewerCurrent: ReviewCriterionReviewerRecord | null = null;
      const reviewerHistorical: ReviewCriterionReviewerRecord[] = [];
      const reviewerRisks: string[] = [];
      for (const rev of reviews) {
        if (!rev.integrityValid) continue;
        const found = rev.criteriaResults.find((item) => item.id.trim() === acId);
        if (found === undefined) continue;
        const mapped: ReviewCriterionReviewerRecord = {
          status: found.status,
          evidence: found.evidence,
          verdict: rev.verdict,
          reviewId: rev.reviewId,
          verificationPlanVersion: rev.verificationPlanVersion,
          planRevision: rev.planRevision,
          isCurrentPlan: rev.isCurrentPlan,
          evidenceId: rev.evidenceId,
        };
        if (rev.isCurrentPlan) {
          reviewerCurrent = mapped;
          if (found.status !== "pass") reviewerRisks.push(`${acId}: ${found.evidence}`);
        } else {
          reviewerHistorical.push(mapped);
        }
      }
      if (latestCurrentRev !== null && latestCurrentRev.integrityValid) {
        for (const risk of latestCurrentRev.risks) {
          if (risk.includes(acId) || risk.includes("独立性")) reviewerRisks.push(risk);
        }
      }

      const currentCasesPass = currentProgrammaticResults.length > 0 && currentProgrammaticResults.every((c) => c.passed);
      const currentCasesFail = currentProgrammaticResults.some((c) => !c.passed);
      const historicalCasesFail = historicalProgrammaticResults.some((c) => !c.passed);
      const hardCheckFailed = hardGate.status === "failed";
      const hardCheckAffectsThisAc = hardCheckFailed && (acId === "AC-4" || hardGate.failedIds.includes("allowed_paths_only"));

      let status: CriterionReviewStatus;
      let statusReason: string;
      if (candidate === null) {
        status = "not_executed";
        statusReason = "尚无封存候选与程序验证记录，不得视为通过。";
      } else if (lifecycleRole === "invalidated") {
        status = "invalidated";
        statusReason = "该候选属于旧需求版本或已失效，所有历史验收结论均已作废。";
      } else if (finalCriticalInvalid) {
        status = "invalidated";
        statusReason = "当前最终候选必要证据、配置快照或任务绑定校验失败，该验收项结论不可采信。";
      } else if (latestCurrentVer !== null && !latestCurrentVer.integrityValid) {
        status = "invalidated";
        statusReason = `当前测试方案下的验证证据校验失败：${latestCurrentVer.validationError ?? "证据损坏"}`;
      } else if (latestCurrentRev !== null && !latestCurrentRev.integrityValid) {
        status = "invalidated";
        statusReason = `当前测试方案下的审阅证据校验失败：${latestCurrentRev.validationError ?? "证据损坏"}`;
      } else if (currentCasesFail || (currentProgrammaticResults.length === 0 && isHistoricalCandidate && historicalCasesFail)) {
        status = "failed";
        statusReason = isHistoricalCandidate
          ? "历史候选在该验收项的程序验证中失败，并已触发返工或阻断。"
          : "当前测试方案下的程序实测未通过。";
      } else if (hardCheckAffectsThisAc) {
        status = "failed";
        statusReason = `程序用例虽未直接报错，但硬性检查失败（${hardGate.failedIds.join(", ")}）阻断该项。`;
      } else if (isHistoricalCandidate) {
        status = "invalidated";
        statusReason = "历史候选已被后续返工候选替代或退回；其历史测试通过记录不能作为当前有效验收结论。";
      } else if (currentProgrammaticResults.length === 0) {
        if (historicalProgrammaticResults.length > 0) {
          status = "invalidated";
          statusReason = "测试方案已修订，旧方案下的验证记录已失效，当前方案尚未完成重测。";
        } else {
          status = "not_executed";
          statusReason = "当前候选尚未执行该验收项的程序验证。";
        }
      } else if (hardCheckFailed) {
        status = "insufficient_evidence";
        statusReason = `程序用例通过，但全局硬性检查失败（${hardGate.failedIds.join(", ")}）已阻断独立审阅与交付授权。`;
      } else if (reviewerCurrent === null) {
        status = "insufficient_evidence";
        statusReason = reviewerHistorical.length > 0
          ? "程序已按最新测试方案重测通过，但 Reviewer 尚未按最新方案重新审阅（旧方案审阅已失效）。"
          : "程序实测已通过，但 Reviewer 尚未执行独立审阅，不得将未审阅视为最终通过。";
      } else if (reviewerCurrent.status === "fail") {
        status = "failed";
        statusReason = `Reviewer 独立判定不通过：${reviewerCurrent.evidence}`;
      } else if (reviewerCurrent.status === "insufficient_evidence") {
        status = "insufficient_evidence";
        statusReason = `Reviewer 判定证据不足：${reviewerCurrent.evidence}`;
      } else if (currentCasesPass && reviewerCurrent.status === "pass" && hardGate.status === "passed") {
        status = "passed";
        statusReason = `当前方案 ${latestPlanForReq ?? "-"} 程序实测、硬性检查与 Reviewer 独立审阅均已通过。`;
      } else {
        status = "insufficient_evidence";
        statusReason = "尚缺少完整的程序验证、硬性检查或独立审阅闭环证据。";
      }

      const provenance: string[] = [];
      if (testerCases.length > 0) provenance.push(`Tester 独立用例 (${String(testerCases.filter((c) => c.isCurrentPlan).length)} 项当前 / ${String(testerCases.length)} 项总计)`);
      if (currentProgrammaticResults.length > 0) provenance.push(`程序验证 (${latestPlanForReq ?? "-"})`);
      else if (historicalProgrammaticResults.length > 0) provenance.push("仅历史方案程序验证");
      if (hardChecks.length > 0) provenance.push(`硬性检查 (${String(hardChecks.filter((h) => h.passed).length)}/${String(hardChecks.length)})`);
      if (reviewerCurrent !== null) provenance.push(`Reviewer 独立审阅 (${reviewerCurrent.verificationPlanVersion ?? "-"})`);
      else if (reviewerHistorical.length > 0) provenance.push("仅历史方案审阅");
      if (provenance.length === 0) provenance.push("尚无实测或审阅记录");

      return {
        id: acId,
        description: redactText(ac.description),
        verificationMethod: ac.verificationMethod !== undefined ? redactText(ac.verificationMethod) : null,
        requirementVersion,
        candidateId: candidate?.candidateId ?? null,
        status,
        statusReason,
        isHistoricalConclusion: isHistoricalCandidate,
        hardCheckBlocked: hardCheckFailed,
        verificationPlanVersion: latestPlanForReq,
        testerCases,
        currentProgrammaticResults,
        historicalProgrammaticResults,
        verificationLayers: {
          baselineVerification: {
            recorded: params.hasBaselineVerifierEvidence,
            summary: params.hasBaselineVerifierEvidence
              ? `已记录独立基线验证证据（基线 ${params.baselineRef.slice(0, 12)}）。`
              : `未记录独立 baseline_verifier 报告（仅冻结基线摘要 ${params.baselineRef.slice(0, 12)}，不伪造基线通过）。`,
          },
          candidateVerification: {
            executed: currentProgrammaticResults.length > 0 || historicalProgrammaticResults.length > 0,
            passed: currentProgrammaticResults.length > 0
              ? currentCasesPass
              : (historicalProgrammaticResults.length > 0 ? historicalProgrammaticResults.every((c) => c.passed) : null),
            summary: currentProgrammaticResults.length > 0
              ? `当前方案 ${latestPlanForReq ?? "-"} 执行 ${String(currentProgrammaticResults.length)} 项用例，通过 ${String(currentProgrammaticResults.filter((c) => c.passed).length)} 项。`
              : historicalProgrammaticResults.length > 0
                ? `仅有旧方案验证记录（${String(historicalProgrammaticResults.length)} 项），当前方案尚未执行。`
                : "当前候选尚无程序验证记录。",
          },
          cleanCopyReplay: {
            executed: latestCurrentVer?.integrityValid === true,
            passed: latestCurrentVer?.integrityValid === true ? latestCurrentVer.cleanReplayVerified : null,
            summary: latestCurrentVer?.integrityValid === true
              ? (latestCurrentVer.cleanReplayVerified ? "干净副本应用补丁重放已验证通过。" : "干净副本重放未通过。")
              : "尚无当前方案干净副本重放记录。",
          },
          hardChecks: {
            executed: hardChecks.length > 0,
            passed: hardChecks.length > 0 ? hardChecks.every((h) => h.passed) : null,
            failedIds: hardChecks.filter((h) => !h.passed).map((h) => h.id),
            summary: hardGate.summary,
          },
        },
        reviewerCurrent,
        reviewerHistorical,
        reviewerRisks: [...new Set(reviewerRisks)],
        provenance,
      };
    });
  }

  getCandidateDiff(
    taskId: string,
    candidateId: string,
    options?: { readonly file?: string | null; readonly requirementVersion?: number | null },
  ): CandidateDiffResponse {
    assertSafeId(taskId, "taskId");
    assertSafeId(candidateId, "candidateId");
    const task = this.taskService.getTaskRecord(taskId);
    const candidate = this.stateStore.getCandidate(candidateId);
    if (candidate === null) {
      throw new WorkbenchTaskError(404, "candidate_not_found", "候选版本不存在。");
    }
    if (candidate.taskId !== task.taskId) {
      throw new WorkbenchTaskError(403, "candidate_cross_task", "候选不属于当前任务，已拒绝跨任务访问。");
    }
    if (
      options?.requirementVersion !== undefined &&
      options.requirementVersion !== null &&
      candidate.requirementVersion !== options.requirementVersion
    ) {
      throw new WorkbenchTaskError(403, "requirement_version_mismatch", "候选需求版本与请求版本不一致，已拒绝跨版本引用。");
    }
    let fileFilter: string | null = null;
    if (options?.file !== undefined && options.file !== null && options.file.length > 0) {
      if (!isSafeRelativePosixPath(options.file)) {
        throw new WorkbenchTaskError(400, "invalid_file_path", "请求的文件过滤路径不安全。");
      }
      fileFilter = options.file;
    }

    const diffEv = this.stateStore.listEvidences(task.taskId).find(
      (ev) =>
        ev.evidenceType === "candidate_diff" &&
        ev.candidateId === candidate.candidateId &&
        ev.candidateDigest === candidate.candidateDigest &&
        ev.requirementVersion === candidate.requirementVersion,
    );
    const read = readSafeEvidenceFile(task.evidenceDir, candidate.diffPath, candidate.diffSha256);
    const evidenceRecordOk = diffEv === undefined || ((diffEv.valid || candidate.requirementVersion < task.currentRequirementVersion) && diffEv.contentSha256 === candidate.diffSha256 && diffEv.filePath === candidate.diffPath);
    const integrityValid = read.ok && read.text !== null && evidenceRecordOk;
    if (!integrityValid || read.text === null) {
      return {
        taskId: task.taskId,
        candidateId: candidate.candidateId,
        round: candidate.round,
        requirementVersion: candidate.requirementVersion,
        candidateDigest: candidate.candidateDigest,
        diffSha256: candidate.diffSha256,
        baselineRef: task.baselineRef,
        diffBasisNote: `该 Diff 为候选 ${candidate.candidateId} 相对于冻结基线 ${task.baselineRef.slice(0, 12)} 的封存差异。`,
        integrityValid: false,
        diagnostic: redactText(!evidenceRecordOk ? "数据库中登记的候选 Diff 元数据与候选记录不一致。" : read.reason),
        diff: null,
      };
    }
    const parsed = parseUnifiedDiff(read.text, { fileFilter });
    return {
      taskId: task.taskId,
      candidateId: candidate.candidateId,
      round: candidate.round,
      requirementVersion: candidate.requirementVersion,
      candidateDigest: candidate.candidateDigest,
      diffSha256: candidate.diffSha256,
      baselineRef: task.baselineRef,
      diffBasisNote: `该 Diff 为候选 ${candidate.candidateId}（第 ${String(candidate.round)} 轮 · R${String(candidate.requirementVersion)}）相对于冻结基线 ${task.baselineRef.slice(0, 12)} 的真实封存差异。`,
      integrityValid: true,
      diagnostic: null,
      diff: parsed,
    };
  }

  getEvidence(
    taskId: string,
    evidenceId: string,
    checks?: {
      readonly candidateId?: string | null;
      readonly requirementVersion?: number | null;
      readonly verificationPlanVersion?: string | null;
    },
  ): ControlledEvidenceResponse {
    assertSafeId(taskId, "taskId");
    assertSafeId(evidenceId, "evidenceId");
    const task = this.taskService.getTaskRecord(taskId);
    const evidence = this.stateStore.getEvidence(evidenceId);
    if (evidence === null) {
      throw new WorkbenchTaskError(404, "evidence_not_found", "登记证据不存在。");
    }
    if (evidence.taskId !== task.taskId) {
      throw new WorkbenchTaskError(403, "evidence_cross_task", "证据不属于当前任务，已拒绝跨任务引用。");
    }
    if (checks?.candidateId !== undefined && checks.candidateId !== null) {
      assertSafeId(checks.candidateId, "candidateId");
      const candidate = this.stateStore.getCandidate(checks.candidateId);
      if (candidate === null || candidate.taskId !== task.taskId) {
        throw new WorkbenchTaskError(403, "candidate_cross_task", "请求的候选不存在或不属于当前任务。");
      }
      if (evidence.candidateId !== candidate.candidateId || evidence.candidateDigest !== candidate.candidateDigest) {
        throw new WorkbenchTaskError(403, "evidence_cross_candidate", "证据与目标候选或候选摘要不匹配，已拒绝跨候选复用。");
      }
    }
    if (checks?.requirementVersion !== undefined && checks.requirementVersion !== null) {
      if (evidence.requirementVersion !== checks.requirementVersion) {
        throw new WorkbenchTaskError(403, "evidence_version_mismatch", "证据所属需求版本与请求版本不一致，已拒绝跨版本复用。");
      }
    }
    if (checks?.verificationPlanVersion !== undefined && checks.verificationPlanVersion !== null) {
      if (evidence.verificationPlanVersion !== checks.verificationPlanVersion) {
        throw new WorkbenchTaskError(403, "evidence_plan_version_mismatch", "证据所属测试方案版本与请求版本不一致，已拒绝错配引用。");
      }
    }
    const read = readSafeEvidenceFile(task.evidenceDir, evidence.filePath, evidence.contentSha256);
    const integrityValid = evidence.valid && read.ok && read.text !== null;
    if (!integrityValid || read.text === null) {
      return {
        taskId: task.taskId,
        evidenceId: evidence.evidenceId,
        evidenceType: evidence.evidenceType,
        requirementVersion: evidence.requirementVersion,
        candidateId: evidence.candidateId,
        candidateDigest: evidence.candidateDigest,
        verificationPlanVersion: evidence.verificationPlanVersion,
        nodeId: evidence.nodeId,
        attemptId: evidence.attemptId,
        filePath: evidence.filePath,
        contentSha256: evidence.contentSha256,
        createdAt: evidence.createdAt,
        integrity: {
          valid: false,
          exists: read.exists,
          symlinkRejected: read.symlinkRejected,
          digestMatches: read.digestMatches,
          reason: redactText(!evidence.valid ? "数据库记录已标记该证据为无效。" : read.reason),
        },
        contentFormat: "unavailable",
        truncated: false,
        content: null,
      };
    }

    if (evidence.filePath.endsWith(".json")) {
      const parsed = parseJsonObject(read.text);
      if (parsed !== null) {
        return {
          taskId: task.taskId,
          evidenceId: evidence.evidenceId,
          evidenceType: evidence.evidenceType,
          requirementVersion: evidence.requirementVersion,
          candidateId: evidence.candidateId,
          candidateDigest: evidence.candidateDigest,
          verificationPlanVersion: evidence.verificationPlanVersion,
          nodeId: evidence.nodeId,
          attemptId: evidence.attemptId,
          filePath: evidence.filePath,
          contentSha256: evidence.contentSha256,
          createdAt: evidence.createdAt,
          integrity: {
            valid: true,
            exists: true,
            symlinkRejected: false,
            digestMatches: true,
            reason: "ok",
          },
          contentFormat: "json",
          truncated: false,
          content: redactUnknown(parsed),
        };
      }
    }
    const redactedText = redactText(read.text);
    const truncated = redactedText.length > MAX_EVIDENCE_TEXT_CHARS;
    return {
      taskId: task.taskId,
      evidenceId: evidence.evidenceId,
      evidenceType: evidence.evidenceType,
      requirementVersion: evidence.requirementVersion,
      candidateId: evidence.candidateId,
      candidateDigest: evidence.candidateDigest,
      verificationPlanVersion: evidence.verificationPlanVersion,
      nodeId: evidence.nodeId,
      attemptId: evidence.attemptId,
      filePath: evidence.filePath,
      contentSha256: evidence.contentSha256,
      createdAt: evidence.createdAt,
      integrity: {
        valid: true,
        exists: true,
        symlinkRejected: false,
        digestMatches: true,
        reason: "ok",
      },
      contentFormat: "text",
      truncated,
      content: truncated ? `${redactedText.slice(0, MAX_EVIDENCE_TEXT_CHARS)}\n… [已截断]` : redactedText,
    };
  }
}
