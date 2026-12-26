import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  detectCanonicalModelFamily,
  isSameModelOrVersionSnapshot,
} from "./adapterCommon.js";
import { isShortModelAlias } from "./executionConfig.js";
import { getDisposableFixturePreview } from "./fixture.js";
import { isPidAlive } from "./processExecutor.js";
import { redactText, resolveEvidencePath } from "./redaction.js";
import {
  CURRENT_CANDIDATE_DIGEST_VERSION,
  computeCandidateDigest,
} from "./reviewRunner.js";
import {
  SqliteStateStore,
  type AcquireWorkspaceLeaseResult,
} from "./stateStore.js";
import {
  canTransitionAttempt,
  canTransitionCandidate,
  canTransitionNode,
  canTransitionTask,
  type AttemptStatus,
  type AttemptTelemetryInput,
  type CandidateAuthorizationResult,
  type CandidateRecord,
  type DependencyType,
  type EventProcessingResult,
  type EvidenceInput,
  type EvidenceIntegrityCheck,
  type EvidenceRecord,
  type ExecutionAttemptRecord,
  type ExecutionNodeRecord,
  type NodeRole,
  type NodeStatus,
  type NodeType,
  type OrchestrationEventRecord,
  type RecoveryInspectionResult,
  type RequirementVersionRecord,
  type TaskDetailSnapshot,
  type TaskRecord,
  type TaskStatus,
  type WorkflowMode,
} from "./stateTypes.js";
import {
  isCrossReviewReport,
  isDesignReport,
  isIndependencePolicy,
  isRecord,
  isRunReport,
  isSafeRelativePosixPath,
  type CandidateDigestVersion,
  type ExecutionMode,
  type IndependencePolicy,
  type NumberedAcceptanceCriterion,
} from "./types.js";
import {
  buildReworkHandoffSummary,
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
  V02BVerificationReport,
} from "./v02bVerifier.js";
import { V02COrchestrator } from "./v02cOrchestrator.js";
import { readWriterLockState } from "./writerLock.js";

export const DEFAULT_VERIFICATION_PLAN_VERSION = "v01-fixture-assertions-v1";
export const DEFAULT_WORKSPACE_KEY = "fixture:removeEmptyTags";
const DEFAULT_ATTEMPT_LEASE_TTL_MS = 15 * 60 * 1_000;

export function computeBufferSha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function hasUnconfirmedExit(attempt: ExecutionAttemptRecord): boolean {
  // Earlier requirement upgrades revoked running attempts without confirming process exit.
  return attempt.status === "unconfirmed_exit" || attempt.status === "unknown_outcome" ||
    attempt.exitConfirmed === false || (attempt.status === "superseded" && attempt.exitConfirmed !== true);
}

// Bind the exact persisted (already redacted) snapshot independently of the mutable task row.
export function matchesWorkbenchExecutionProfile(store: SqliteStateStore, task: TaskRecord): boolean {
  const creation = store.getTaskCreationEvent(task.taskId);
  if (creation === null) return false;
  const expected = creation.payload["executionProfileDigest"];
  if (expected !== undefined) {
    return expected === computeBufferSha256(JSON.stringify(task.configSnapshot));
  }
  // Legacy Web creation only supported the normal fixture with no injected faults.
  const profile = task.configSnapshot["v02c"];
  return isRecord(profile) && profile["scenario"] === "normal" &&
    isRecord(profile["faults"]) && Object.keys(profile["faults"]).length === 0;
}

export function computeFileSha256Sync(absPath: string): string | null {
  try {
    const data = readFileSync(absPath);
    return createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  }
}

export function computeRequirementDigest(
  frozenRequirementSummary: string,
  acceptanceCriteria: readonly NumberedAcceptanceCriterion[],
): string {
  const payload = {
    frozenRequirementSummary: frozenRequirementSummary.trim(),
    acceptanceCriteria: acceptanceCriteria.map((item) => ({
      id: item.id.trim(),
      description: item.description.trim(),
      verificationMethod: item.verificationMethod?.trim() ?? null,
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

export function computeBaselineFixtureDigest(): string {
  const preview = getDisposableFixturePreview();
  const normalized = {
    allowedPaths: [...preview.allowedPaths].sort(),
    files: [...preview.files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({ path: f.path, sha256: computeBufferSha256(f.content) })),
  };
  return `fixture-sha256:${createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex").slice(0, 16)}`;
}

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

export interface CreateTaskInput {
  readonly taskId?: string;
  readonly collabId?: string | null;
  readonly workflowMode?: WorkflowMode;
  readonly workspaceKey?: string;
  readonly baselineRef?: string;
  readonly rawRequirement: string;
  readonly configSnapshot: Readonly<Record<string, unknown>>;
  readonly evidenceDir: string;
  readonly initialFrozenRequirement?: {
    readonly frozenRequirementSummary: string;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    readonly sourceDesignId?: string | null;
    readonly sourceReportPath?: string | null;
  };
}

export interface StartAttemptInput {
  readonly taskId: string;
  readonly nodeId: string;
  readonly executorKind: string;
  readonly executionMode: ExecutionMode | "programmatic";
  readonly holderPid?: number;
  readonly childPid?: number | null;
  readonly leaseTtlMs?: number;
  readonly workspaceLeaseToken?: string | null;
  readonly requireWorkspaceLease?: boolean;
}

export type StartAttemptResult =
  | {
      readonly started: true;
      readonly attempt: ExecutionAttemptRecord;
      readonly node: ExecutionNodeRecord;
      readonly task: TaskRecord;
    }
  | {
      readonly started: false;
      readonly failureCode: string;
      readonly reason: string;
    };

export interface FrozenDesignPayload {
  readonly requirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly sourceDesignId: string;
  readonly sourceReportPath: string;
}

export interface SealedCandidatePayload {
  readonly candidateId?: string;
  readonly sourceRunId: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly diffText?: string;
  readonly allowedPaths?: readonly string[];
  readonly candidateDigest?: string;
  readonly candidateDigestVersion?: CandidateDigestVersion;
  readonly changedFiles: readonly string[];
  readonly diffPath: string;
  readonly reportPath: string;
}

export interface TestPlanPayload {
  readonly verificationPlanVersion: string;
  readonly summary?: string;
}

export interface VerificationOutcomePayload {
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly verificationPlanVersion: string;
  readonly passed: boolean;
  readonly summary?: string;
  readonly allowRework?: boolean;
  readonly maxReworkRounds?: number;
  readonly failedCriteria?: readonly string[];
  readonly reworkHandoffSummary?: string;
}

export interface ReviewOutcomePayload {
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly verificationPlanVersion?: string;
  readonly deliveryEligible: boolean;
  readonly summary?: string;
}

export interface SubmitCompletionInput {
  readonly eventId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly nodeId: string;
  readonly round: number;
  readonly attemptId: string;
  readonly attemptNo: number;
  readonly leaseToken: string;
  readonly workspaceLeaseToken?: string | null;
  readonly outcome: Exclude<AttemptStatus, "running" | "superseded">;
  readonly businessCompletionKey?: string;
  readonly resultSummary?: string | null;
  readonly failureCode?: string | null;
  readonly errorSummary?: string | null;
  readonly artifactSealed?: boolean;
  readonly telemetry?: AttemptTelemetryInput;
  readonly evidences?: readonly EvidenceInput[];
  readonly frozenDesign?: FrozenDesignPayload;
  readonly sealedCandidate?: SealedCandidatePayload;
  readonly testPlan?: TestPlanPayload;
  readonly verificationOutcome?: VerificationOutcomePayload;
  readonly reviewOutcome?: ReviewOutcomePayload;
  readonly verificationPlanVersion?: string;
  readonly allowDiagnosticDispatchOnBlocked?: boolean;
  readonly faultInjectBeforeCommit?: () => void;
}

export interface SubmitCompletionResult {
  readonly accepted: boolean;
  readonly processingResult: EventProcessingResult;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly event: OrchestrationEventRecord | null;
  readonly task: TaskRecord | null;
  readonly node: ExecutionNodeRecord | null;
  readonly attempt: ExecutionAttemptRecord | null;
  readonly candidate: CandidateRecord | null;
  readonly createdNextNodeIds: readonly string[];
}

export interface TransitionTaskResult {
  readonly transitioned: boolean;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly task: TaskRecord | null;
}

export type CancellationState = "cancelled" | "cancelling" | "needs_inspection";

export interface CancelTaskResult {
  readonly cancelled: boolean;
  readonly alreadyCancelled: boolean;
  readonly cancellationRequested: boolean;
  readonly cancellationState: CancellationState;
  readonly activeHolderPid: number | null;
  readonly task: TaskRecord;
  readonly preservedEvidenceCount: number;
  readonly reason: string;
}

type ContentValidationResult =
  | { readonly ok: true; readonly deliveryEligible?: boolean; readonly passed?: boolean }
  | { readonly ok: false; readonly failureCode: string; readonly reason: string };

function readEvidenceJsonRecordSync(
  evidenceBaseDir: string,
  relPath: string,
): { readonly ok: true; readonly record: Readonly<Record<string, unknown>> } | { readonly ok: false; readonly failureCode: string; readonly reason: string } {
  if (!isSafeRelativePosixPath(relPath)) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Unsafe evidence path rejected: ${redactText(relPath)}`,
    };
  }
  let absPath: string;
  try {
    absPath = resolveEvidencePath(evidenceBaseDir, relPath);
  } catch (err: unknown) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: err instanceof Error ? err.message : "Invalid evidence path.",
    };
  }
  if (!existsSync(absPath)) {
    return {
      ok: false,
      failureCode: "evidence_missing",
      reason: `Evidence file missing on disk: ${relPath}`,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(absPath, "utf8");
  } catch {
    return {
      ok: false,
      failureCode: "evidence_missing",
      reason: `Evidence file could not be read: ${relPath}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Evidence file is not valid JSON: ${relPath}`,
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Evidence file must be a JSON object: ${relPath}`,
    };
  }
  return { ok: true, record: parsed };
}

function criteriaListsMatch(
  actual: readonly NumberedAcceptanceCriterion[],
  expected: readonly NumberedAcceptanceCriterion[],
): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    if (a === undefined || e === undefined) {
      return false;
    }
    if (
      a.id.trim() !== e.id.trim() ||
      a.description.trim() !== e.description.trim() ||
      (a.verificationMethod?.trim() ?? null) !== (e.verificationMethod?.trim() ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function validateDesignReportContent(
  parsed: Readonly<Record<string, unknown>>,
  frozenDesign: FrozenDesignPayload,
): ContentValidationResult {
  if (parsed["schemaVersion"] === "v02b-design-report.1") {
    if (parsed["designId"] !== frozenDesign.sourceDesignId) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `V02-B design report designId (${String(parsed["designId"])}) does not match frozenDesign.sourceDesignId (${frozenDesign.sourceDesignId}).`,
      };
    }
    if (parsed["status"] !== "passed" || parsed["designReadiness"] !== "ready") {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `V02-B design report is not ready/passed (status=${String(parsed["status"])}, readiness=${String(parsed["designReadiness"])}).`,
      };
    }
    const reqSummary = parsed["requirementSummary"];
    if (typeof reqSummary !== "string" || reqSummary.trim() !== frozenDesign.requirementSummary.trim()) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "V02-B design report requirementSummary does not match frozenDesign payload.",
      };
    }
    const rawCriteria = parsed["acceptanceCriteria"];
    if (
      !Array.isArray(rawCriteria) ||
      !criteriaListsMatch(
        rawCriteria as readonly NumberedAcceptanceCriterion[],
        frozenDesign.acceptanceCriteria,
      )
    ) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "V02-B design report acceptanceCriteria do not match frozenDesign payload.",
      };
    }
    return { ok: true };
  }
  if (parsed["schemaVersion"] !== undefined) {
    if (!isDesignReport(parsed)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "Design report file failed strict DesignReport schema validation.",
      };
    }
    if (parsed.designId !== frozenDesign.sourceDesignId) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Design report designId (${parsed.designId}) does not match frozenDesign.sourceDesignId (${frozenDesign.sourceDesignId}).`,
      };
    }
    if (parsed.status !== "passed" || parsed.designReadiness !== "ready" || parsed.design === null) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Design report is not ready/passed (status=${parsed.status}, readiness=${parsed.designReadiness}).`,
      };
    }
    if (parsed.design.requirementSummary.trim() !== frozenDesign.requirementSummary.trim()) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "Design report requirementSummary does not match frozenDesign payload.",
      };
    }
    if (!criteriaListsMatch(parsed.design.acceptanceCriteria, frozenDesign.acceptanceCriteria)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "Design report acceptanceCriteria do not match frozenDesign payload.",
      };
    }
    return { ok: true };
  }
  const rawStatus = parsed["status"];
  if (rawStatus !== undefined && rawStatus !== "ready" && rawStatus !== "passed") {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Design artifact status (${String(rawStatus)}) is not ready/passed.`,
    };
  }
  const rawDesignId = parsed["designId"];
  if (typeof rawDesignId === "string" && rawDesignId !== frozenDesign.sourceDesignId) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Design artifact designId (${rawDesignId}) does not match frozenDesign.sourceDesignId (${frozenDesign.sourceDesignId}).`,
    };
  }
  return { ok: true };
}

function validateDeveloperReportContent(
  parsed: Readonly<Record<string, unknown>>,
  sealedCandidate: SealedCandidatePayload,
  frozenReq: RequirementVersionRecord | null,
  requirePassed: boolean,
): ContentValidationResult {
  if (parsed["schemaVersion"] === "v02b-developer-report.1") {
    if (parsed["runId"] !== sealedCandidate.sourceRunId) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `V02-B developer report runId (${String(parsed["runId"])}) does not match sealedCandidate.sourceRunId (${sealedCandidate.sourceRunId}).`,
      };
    }
    if (parsed["diffSha256"] !== sealedCandidate.diffSha256) {
      return {
        ok: false,
        failureCode: "evidence_digest_mismatch",
        reason: "V02-B developer report diffSha256 does not match sealedCandidate.diffSha256.",
      };
    }
    if (parsed["snapshotSha256"] !== sealedCandidate.snapshotSha256) {
      return {
        ok: false,
        failureCode: "candidate_digest_mismatch",
        reason: "V02-B developer report snapshotSha256 does not match sealedCandidate.snapshotSha256.",
      };
    }
    if (
      frozenReq?.sourceDesignId !== null &&
      frozenReq?.sourceDesignId !== undefined &&
      parsed["frozenDesignId"] !== frozenReq.sourceDesignId
    ) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: `V02-B developer report frozenDesignId (${String(parsed["frozenDesignId"])}) does not match requirement sourceDesignId (${frozenReq.sourceDesignId}).`,
      };
    }
    if (parsed["exitConfirmed"] === false) {
      return {
        ok: false,
        failureCode: "exit_unconfirmed",
        reason: "V02-B developer report records exitConfirmed=false; refusing to seal candidate.",
      };
    }
    if (requirePassed && parsed["status"] !== "passed") {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `V02-B developer report status is "${String(parsed["status"])}", expected "passed".`,
      };
    }
    return { ok: true };
  }
  if (parsed["schemaVersion"] !== undefined) {
    if (!isRunReport(parsed)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "Developer report file failed strict RunReport schema validation.",
      };
    }
    if (parsed.runId !== sealedCandidate.sourceRunId) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Developer report runId (${parsed.runId}) does not match sealedCandidate.sourceRunId (${sealedCandidate.sourceRunId}).`,
      };
    }
    if (parsed.candidateArtifact === undefined || parsed.candidateArtifact === null) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "Developer report lacks candidateArtifact digest binding.",
      };
    }
    if (parsed.candidateArtifact.diffSha256 !== sealedCandidate.diffSha256) {
      return {
        ok: false,
        failureCode: "evidence_digest_mismatch",
        reason: "Developer report candidateArtifact.diffSha256 does not match sealedCandidate.diffSha256.",
      };
    }
    if (parsed.candidateArtifact.candidateSnapshotSha256 !== sealedCandidate.snapshotSha256) {
      return {
        ok: false,
        failureCode: "candidate_digest_mismatch",
        reason: "Developer report candidateSnapshotSha256 does not match sealedCandidate.snapshotSha256.",
      };
    }
    if (
      frozenReq?.sourceDesignId !== null &&
      frozenReq?.sourceDesignId !== undefined &&
      parsed.frozenDesignId !== frozenReq.sourceDesignId
    ) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: `Developer report frozenDesignId (${String(parsed.frozenDesignId)}) does not match requirement sourceDesignId (${frozenReq.sourceDesignId}).`,
      };
    }
    if (parsed.actorExecution?.exitConfirmed === false) {
      return {
        ok: false,
        failureCode: "exit_unconfirmed",
        reason: "Developer report records exitConfirmed=false; refusing to seal candidate or dispatch downstream work.",
      };
    }
    if (requirePassed && parsed.status !== "passed") {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Developer report status is "${parsed.status}", expected "passed".`,
      };
    }
    return { ok: true };
  }
  const rawRunId = parsed["runId"] ?? parsed["sourceRunId"];
  if (typeof rawRunId === "string" && rawRunId !== sealedCandidate.sourceRunId) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Developer artifact runId (${rawRunId}) does not match sealedCandidate.sourceRunId (${sealedCandidate.sourceRunId}).`,
    };
  }
  const rawDiffSha = parsed["diffSha256"];
  if (typeof rawDiffSha === "string" && rawDiffSha !== sealedCandidate.diffSha256) {
    return {
      ok: false,
      failureCode: "evidence_digest_mismatch",
      reason: "Developer artifact diffSha256 does not match sealedCandidate.diffSha256.",
    };
  }
  const rawStatus = parsed["status"];
  if (
    requirePassed &&
    typeof rawStatus === "string" &&
    rawStatus !== "passed" &&
    rawStatus !== "completed"
  ) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Developer artifact status is "${rawStatus}", expected "passed".`,
    };
  }
  return { ok: true };
}

function isFanInWorkflowMode(mode: WorkflowMode): boolean {
  return mode === "fan_in_verify" || mode === "four_role_v02b";
}

function isFourRoleV02BWorkflow(mode: WorkflowMode): boolean {
  return mode === "four_role_v02b";
}

function validateVerificationReportContent(
  parsed: Readonly<Record<string, unknown>>,
  params: {
    readonly candidate: CandidateRecord;
    readonly expectedPlanVersion: string | null;
    readonly expectedReqVersion: number;
    readonly claimedPassed?: boolean;
    readonly requireNonZeroTests?: boolean;
  },
): ContentValidationResult {
  const rawCandDigest = parsed["candidateDigest"];
  if (typeof rawCandDigest !== "string" || rawCandDigest !== params.candidate.candidateDigest) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report candidateDigest (${String(rawCandDigest)}) does not match candidate ${params.candidate.candidateId} (${params.candidate.candidateDigest.slice(0, 12)}).`,
    };
  }
  const rawCandId = parsed["candidateId"];
  if (rawCandId !== undefined && rawCandId !== params.candidate.candidateId) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report candidateId (${String(rawCandId)}) does not match expected candidate ${params.candidate.candidateId}.`,
    };
  }
  const rawRound = parsed["round"];
  if (rawRound !== undefined && rawRound !== params.candidate.round) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report round (${String(rawRound)}) does not match expected candidate round (${String(params.candidate.round)}).`,
    };
  }
  const rawRunId = parsed["developerRunId"] ?? parsed["sourceRunId"];
  if (rawRunId !== undefined && rawRunId !== params.candidate.sourceRunId) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report developerRunId (${String(rawRunId)}) does not match candidate sourceRunId (${params.candidate.sourceRunId}).`,
    };
  }
  const rawDiffSha = parsed["diffSha256"];
  if (params.requireNonZeroTests === true) {
    if (typeof rawDiffSha !== "string" || rawDiffSha !== params.candidate.diffSha256) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Verification report diffSha256 (${String(rawDiffSha)}) does not match candidate ${params.candidate.candidateId} diffSha256.`,
      };
    }
  } else if (rawDiffSha !== undefined && rawDiffSha !== params.candidate.diffSha256) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report diffSha256 (${String(rawDiffSha)}) does not match candidate ${params.candidate.candidateId} diffSha256.`,
    };
  }
  const rawSnapshotSha = parsed["snapshotSha256"];
  if (params.requireNonZeroTests === true) {
    if (typeof rawSnapshotSha !== "string" || rawSnapshotSha !== params.candidate.snapshotSha256) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Verification report snapshotSha256 (${String(rawSnapshotSha)}) does not match candidate ${params.candidate.candidateId} snapshotSha256.`,
      };
    }
  } else if (rawSnapshotSha !== undefined && rawSnapshotSha !== params.candidate.snapshotSha256) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report snapshotSha256 (${String(rawSnapshotSha)}) does not match candidate ${params.candidate.candidateId} snapshotSha256.`,
    };
  }
  const rawPlan = parsed["verificationPlanVersion"];
  if (
    params.expectedPlanVersion !== null &&
    (typeof rawPlan !== "string" || rawPlan !== params.expectedPlanVersion)
  ) {
    return {
      ok: false,
      failureCode: "evidence_version_mismatch",
      reason: `Verification report verificationPlanVersion (${String(rawPlan)}) does not match expected (${params.expectedPlanVersion}).`,
    };
  }
  const rawReqVer = parsed["requirementVersion"];
  if (rawReqVer !== undefined && rawReqVer !== params.expectedReqVersion) {
    return {
      ok: false,
      failureCode: "evidence_version_mismatch",
      reason: `Verification report requirementVersion (${String(rawReqVer)}) does not match expected v${String(params.expectedReqVersion)}.`,
    };
  }
  const rawPassed = parsed["passed"];
  if (typeof rawPassed !== "boolean") {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: "Verification report must include boolean passed field.",
    };
  }
  const rawStatus = parsed["status"];
  if (params.claimedPassed === true && rawStatus !== undefined && rawStatus !== "passed") {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Verification report status is "${String(rawStatus)}", rejecting claimed pass.`,
    };
  }
  const rawTotalTests = parsed["totalTests"];
  if (
    params.claimedPassed === true &&
    (params.requireNonZeroTests === true || rawTotalTests !== undefined)
  ) {
    if (typeof rawTotalTests !== "number" || !Number.isInteger(rawTotalTests) || rawTotalTests <= 0) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Verification report recorded totalTests=${String(rawTotalTests)}; zero assertions cannot pass.`,
      };
    }
    const rawFailedTests = parsed["failedTests"];
    if (typeof rawFailedTests === "number" && rawFailedTests > 0) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Verification report recorded failedTests=${String(rawFailedTests)}; rejecting claimed pass.`,
      };
    }
  }
  if (params.claimedPassed === true && !rawPassed) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: "Verification report on disk reports passed=false, rejecting claimed pass.",
    };
  }
  return { ok: true, passed: rawPassed };
}

function validateReviewReportContent(
  parsed: Readonly<Record<string, unknown>>,
  params: {
    readonly candidate: CandidateRecord;
    readonly frozenReq: RequirementVersionRecord | null;
    readonly expectedPlanVersion: string | null;
    readonly claimedDeliveryEligible?: boolean;
    readonly requirePlanVersionMatch?: boolean;
  },
): ContentValidationResult {
  const isV02BReviewSchema = parsed["schemaVersion"] === "v02b-review-report.1";
  if (parsed["schemaVersion"] !== undefined && !isV02BReviewSchema) {
    if (!isCrossReviewReport(parsed)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: "Review report file failed strict CrossReviewReport schema validation.",
      };
    }
    if (parsed.developerRunId !== params.candidate.sourceRunId) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Review report developerRunId (${parsed.developerRunId}) does not match candidate ${params.candidate.candidateId} sourceRunId (${params.candidate.sourceRunId}).`,
      };
    }
    if (parsed.candidateDigestVersion !== CURRENT_CANDIDATE_DIGEST_VERSION) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: `Review report uses unsupported candidateDigestVersion (${String(parsed.candidateDigestVersion)}); requires ${CURRENT_CANDIDATE_DIGEST_VERSION}.`,
      };
    }
    if (parsed.candidateDigest !== params.candidate.candidateDigest) {
      return {
        ok: false,
        failureCode: "candidate_digest_mismatch",
        reason: `Review report candidateDigest (${parsed.candidateDigest.slice(0, 12)}) does not match candidate ${params.candidate.candidateId} (${params.candidate.candidateDigest.slice(0, 12)}).`,
      };
    }
    if (
      params.frozenReq?.sourceDesignId !== null &&
      params.frozenReq?.sourceDesignId !== undefined &&
      parsed.frozenDesignId !== params.frozenReq.sourceDesignId
    ) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: `Review report frozenDesignId (${String(parsed.frozenDesignId)}) does not match frozen requirement designId (${params.frozenReq.sourceDesignId}).`,
      };
    }
    if (
      params.frozenReq?.frozenRequirementSummary !== null &&
      params.frozenReq?.frozenRequirementSummary !== undefined &&
      parsed.frozenRequirementSummary?.trim() !== params.frozenReq.frozenRequirementSummary.trim()
    ) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: "Review report frozenRequirementSummary does not match task's frozen requirement version.",
      };
    }
    if (
      params.frozenReq !== null &&
      params.frozenReq.acceptanceCriteria.length > 0 &&
      (parsed.frozenAcceptanceCriteria === undefined ||
        !criteriaListsMatch(parsed.frozenAcceptanceCriteria, params.frozenReq.acceptanceCriteria))
    ) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: "Review report frozenAcceptanceCriteria do not match task's frozen requirement version.",
      };
    }
    const fileDeliveryEligible =
      parsed.status === "passed" &&
      parsed.deliveryEligible === true &&
      parsed.review?.verdict === "approve" &&
      parsed.independence.passed === true &&
      (parsed.developerStatus === undefined || parsed.developerStatus === "passed");
    if (params.claimedDeliveryEligible === true && !fileDeliveryEligible) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Review report on disk does not grant delivery eligibility (status=${parsed.status}, deliveryEligible=${String(parsed.deliveryEligible)}, verdict=${String(parsed.review?.verdict ?? null)}, independencePassed=${String(parsed.independence.passed)}).`,
      };
    }
    return { ok: true, deliveryEligible: fileDeliveryEligible };
  }

  // Structured offline review artifact (non-v01-c.1) MUST still carry explicit candidate binding fields.
  const rawRunId = parsed["developerRunId"];
  if (typeof rawRunId !== "string" || rawRunId !== params.candidate.sourceRunId) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Review artifact on disk lacks matching developerRunId (expected ${params.candidate.sourceRunId}, got ${String(rawRunId)}).`,
    };
  }
  const rawDigestVer = parsed["candidateDigestVersion"];
  if (rawDigestVer !== CURRENT_CANDIDATE_DIGEST_VERSION) {
    return {
      ok: false,
      failureCode: "evidence_version_mismatch",
      reason: `Review artifact on disk must declare candidateDigestVersion=${CURRENT_CANDIDATE_DIGEST_VERSION} (got ${String(rawDigestVer)}).`,
    };
  }
  const rawDigest = parsed["candidateDigest"];
  if (typeof rawDigest !== "string" || rawDigest !== params.candidate.candidateDigest) {
    return {
      ok: false,
      failureCode: "candidate_digest_mismatch",
      reason: `Review artifact candidateDigest (${String(rawDigest)}) does not match candidate ${params.candidate.candidateId} (${params.candidate.candidateDigest.slice(0, 12)}).`,
    };
  }
  const rawCandId = parsed["candidateId"];
  if (rawCandId !== undefined && rawCandId !== params.candidate.candidateId) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Review artifact candidateId (${String(rawCandId)}) does not match candidate ${params.candidate.candidateId}.`,
    };
  }
  const rawReqVer = parsed["requirementVersion"];
  if (rawReqVer !== undefined && rawReqVer !== params.candidate.requirementVersion) {
    return {
      ok: false,
      failureCode: "evidence_version_mismatch",
      reason: `Review artifact requirementVersion (${String(rawReqVer)}) does not match expected v${String(params.candidate.requirementVersion)}.`,
    };
  }
  const rawRound = parsed["round"];
  if (rawRound !== undefined && rawRound !== params.candidate.round) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Review artifact round (${String(rawRound)}) does not match expected candidate round (${String(params.candidate.round)}).`,
    };
  }
  const rawDiffSha = parsed["diffSha256"];
  if (params.requirePlanVersionMatch === true) {
    if (typeof rawDiffSha !== "string" || rawDiffSha !== params.candidate.diffSha256) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Review artifact diffSha256 (${String(rawDiffSha)}) does not match candidate ${params.candidate.candidateId} diffSha256.`,
      };
    }
  } else if (rawDiffSha !== undefined && rawDiffSha !== params.candidate.diffSha256) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Review artifact diffSha256 (${String(rawDiffSha)}) does not match candidate ${params.candidate.candidateId} diffSha256.`,
    };
  }
  const rawSnapshotSha = parsed["snapshotSha256"];
  if (params.requirePlanVersionMatch === true) {
    if (typeof rawSnapshotSha !== "string" || rawSnapshotSha !== params.candidate.snapshotSha256) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Review artifact snapshotSha256 (${String(rawSnapshotSha)}) does not match candidate ${params.candidate.candidateId} snapshotSha256.`,
      };
    }
  } else if (rawSnapshotSha !== undefined && rawSnapshotSha !== params.candidate.snapshotSha256) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: `Review artifact snapshotSha256 (${String(rawSnapshotSha)}) does not match candidate ${params.candidate.candidateId} snapshotSha256.`,
    };
  }
  const rawReviewerSessionId = parsed["reviewerSessionId"];
  const rawDeveloperSessionId = parsed["developerSessionId"];
  if (
    typeof rawReviewerSessionId === "string" &&
    typeof rawDeveloperSessionId === "string" &&
    rawReviewerSessionId.trim().length > 0 &&
    rawReviewerSessionId === rawDeveloperSessionId
  ) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: "Review artifact shares session ID with Developer; independent review requires a fresh session.",
    };
  }
  const rawDesignId = parsed["frozenDesignId"];
  if (
    params.frozenReq?.sourceDesignId !== null &&
    params.frozenReq?.sourceDesignId !== undefined &&
    rawDesignId !== undefined &&
    rawDesignId !== params.frozenReq.sourceDesignId
  ) {
    return {
      ok: false,
      failureCode: "evidence_version_mismatch",
      reason: `Review artifact frozenDesignId (${String(rawDesignId)}) does not match frozen requirement (${params.frozenReq.sourceDesignId}).`,
    };
  }
  const rawReqSummary = parsed["frozenRequirementSummary"];
  if (
    params.frozenReq?.frozenRequirementSummary !== null &&
    params.frozenReq?.frozenRequirementSummary !== undefined &&
    typeof rawReqSummary === "string" &&
    rawReqSummary.trim() !== params.frozenReq.frozenRequirementSummary.trim()
  ) {
    return {
      ok: false,
      failureCode: "evidence_version_mismatch",
      reason: "Review artifact frozenRequirementSummary does not match task's frozen requirement.",
    };
  }
  const rawPlanVer = parsed["verificationPlanVersion"];
  if (params.expectedPlanVersion !== null) {
    if (params.requirePlanVersionMatch === true) {
      if (typeof rawPlanVer !== "string" || rawPlanVer !== params.expectedPlanVersion) {
        return {
          ok: false,
          failureCode: "evidence_version_mismatch",
          reason: `Review artifact verificationPlanVersion (${String(rawPlanVer)}) must match expected (${params.expectedPlanVersion}).`,
        };
      }
    } else if (rawPlanVer !== undefined && rawPlanVer !== params.expectedPlanVersion) {
      return {
        ok: false,
        failureCode: "evidence_version_mismatch",
        reason: `Review artifact verificationPlanVersion (${String(rawPlanVer)}) does not match expected (${params.expectedPlanVersion}).`,
      };
    }
  }
  const rawIndependence = parsed["independence"];
  const independencePassed = isV02BReviewSchema
    ? isRecord(rawIndependence) && rawIndependence["passed"] === true
    : !isRecord(rawIndependence) || rawIndependence["passed"] === true;
  const rawCriteriaResults = parsed["criteriaResults"];
  let criteriaCoverageOk = true;
  let criteriaFailureReason: string | null = null;
  if (isV02BReviewSchema && rawCriteriaResults === undefined) {
    criteriaCoverageOk = false;
    criteriaFailureReason = "V02-B review report must include per-criterion criteriaResults.";
  } else if (rawCriteriaResults !== undefined) {
    if (!Array.isArray(rawCriteriaResults) || rawCriteriaResults.length === 0) {
      criteriaCoverageOk = false;
      criteriaFailureReason = "Review artifact criteriaResults must be a non-empty array.";
    } else {
      const seenIds = new Set<string>();
      for (const item of rawCriteriaResults) {
        if (!isRecord(item)) {
          criteriaCoverageOk = false;
          criteriaFailureReason = "Review artifact contains non-object criteriaResults entry.";
          break;
        }
        const cid = typeof item["id"] === "string" ? item["id"].trim() : "";
        const cStatus = typeof item["status"] === "string" ? item["status"] : "";
        const cEvidence = typeof item["evidence"] === "string" ? item["evidence"].trim() : "";
        if (cid.length === 0 || seenIds.has(cid)) {
          criteriaCoverageOk = false;
          criteriaFailureReason = `Review artifact criteriaResults has invalid or duplicate id "${cid}".`;
          break;
        }
        seenIds.add(cid);
        if (cStatus !== "pass" || cEvidence.length === 0) {
          criteriaCoverageOk = false;
          criteriaFailureReason = `Review criterion ${cid} did not pass with evidence (status=${cStatus || "missing"}).`;
          break;
        }
      }
      if (criteriaCoverageOk && params.frozenReq !== null && params.frozenReq.acceptanceCriteria.length > 0) {
        const expectedIds = params.frozenReq.acceptanceCriteria.map((c) => c.id.trim());
        if (seenIds.size !== expectedIds.length || !expectedIds.every((id) => seenIds.has(id))) {
          criteriaCoverageOk = false;
          criteriaFailureReason = "Review artifact criteriaResults does not cover all frozen acceptance criteria 1-to-1.";
        }
      }
    }
  }
  const rawEligible = parsed["deliveryEligible"];
  const nestedReview = parsed["review"];
  const rawVerdict =
    typeof parsed["verdict"] === "string"
      ? parsed["verdict"]
      : isRecord(nestedReview) && typeof nestedReview["verdict"] === "string"
        ? nestedReview["verdict"]
        : undefined;
  const rawStatus = parsed["status"];
  if (typeof rawEligible !== "boolean" || typeof rawVerdict !== "string") {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: "Review artifact on disk must include boolean deliveryEligible and string verdict.",
    };
  }
  const fileDeliveryEligible =
    rawEligible === true &&
    rawVerdict === "approve" &&
    independencePassed &&
    criteriaCoverageOk &&
    (rawStatus === undefined || rawStatus === "passed");
  if (params.claimedDeliveryEligible === true && !fileDeliveryEligible) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        criteriaFailureReason ??
        (!independencePassed
          ? "Review artifact independence check did not pass; delivery is blocked."
          : `Review artifact on disk does not approve delivery (deliveryEligible=${String(rawEligible)}, verdict=${rawVerdict}, status=${String(rawStatus ?? "none")}).`),
    };
  }
  return { ok: true, deliveryEligible: fileDeliveryEligible };
}

function hasNonMockRoleInConfigSnapshot(configSnapshot: Readonly<Record<string, unknown>>): boolean {
  const roles = configSnapshot["roles"];
  if (typeof roles !== "object" || roles === null || Array.isArray(roles)) {
    return false;
  }
  for (const roleCfg of Object.values(roles as Record<string, unknown>)) {
    if (typeof roleCfg !== "object" || roleCfg === null || Array.isArray(roleCfg)) {
      continue;
    }
    const toolKind = (roleCfg as Record<string, unknown>)["toolKind"];
    if (typeof toolKind === "string" && toolKind !== "mock") {
      return true;
    }
  }
  return false;
}

type V02BFailure = { readonly ok: false; readonly failureCode: string; readonly reason: string };

type V02BPlanResolution =
  | {
      readonly ok: true;
      readonly testPlanNode: ExecutionNodeRecord;
      readonly testPlanAttempt: ExecutionAttemptRecord;
      readonly testPlanEvidence: EvidenceRecord;
      readonly casesEvidence: EvidenceRecord;
      readonly plan: V02BSealedTestPlan;
    }
  | V02BFailure;

type V02BReworkResolution =
  | {
      readonly ok: true;
      readonly handoff: V02BMinimalFailureHandoff;
      readonly upstreamVerifyNode: ExecutionNodeRecord;
      readonly upstreamAttempt: ExecutionAttemptRecord;
      readonly evidence: EvidenceRecord;
    }
  | V02BFailure;

type V02BIndependenceResolution =
  | {
      readonly ok: true;
      readonly policy: IndependencePolicy;
      readonly facts: V02BIndependenceFacts;
    }
  | V02BFailure;

type V02BCandidateBundle =
  | {
      readonly ok: true;
      readonly candidate: CandidateRecord;
      readonly developNode: ExecutionNodeRecord;
      readonly developAttempt: ExecutionAttemptRecord;
      readonly devReport: Readonly<Record<string, unknown>>;
      readonly developerSessionId: string;
      readonly handoff: V02BMinimalFailureHandoff | null;
    }
  | V02BFailure;

export interface V02BEvidenceAuditResult {
  readonly ok: boolean;
  readonly failureCode: string | null;
  readonly reason: string;
  readonly failures: readonly EvidenceIntegrityCheck[];
}

export class TaskOrchestrator {
  readonly store: SqliteStateStore;
  readonly evidenceBaseDir: string;

  constructor(store: SqliteStateStore, evidenceBaseDir: string) {
    this.store = store;
    this.evidenceBaseDir = path.resolve(evidenceBaseDir);
  }

  private resolveTaskEvidenceDir(task: TaskRecord | null): string {
    if (task !== null && task.evidenceDir.trim().length > 0) {
      return path.resolve(task.evidenceDir);
    }
    return this.evidenceBaseDir;
  }

  verifyEvidenceFileOnDisk(
    evidenceId: string,
    evidenceType: EvidenceRecord["evidenceType"],
    filePath: string,
    expectedSha256: string,
    evidenceBaseDirOverride?: string,
  ): EvidenceIntegrityCheck {
    if (!isSafeRelativePosixPath(filePath)) {
      return {
        evidenceId,
        evidenceType,
        filePath,
        expectedSha256,
        actualSha256: null,
        exists: false,
        digestMatches: false,
        valid: false,
        reason: `Unsafe evidence relative path rejected: ${redactText(filePath)}`,
      };
    }
    const baseDir =
      evidenceBaseDirOverride !== undefined
        ? path.resolve(evidenceBaseDirOverride)
        : this.evidenceBaseDir;
    let absPath: string;
    try {
      absPath = resolveEvidencePath(baseDir, filePath);
    } catch (err: unknown) {
      return {
        evidenceId,
        evidenceType,
        filePath,
        expectedSha256,
        actualSha256: null,
        exists: false,
        digestMatches: false,
        valid: false,
        reason: err instanceof Error ? err.message : "Invalid evidence path.",
      };
    }
    if (!existsSync(absPath)) {
      return {
        evidenceId,
        evidenceType,
        filePath,
        expectedSha256,
        actualSha256: null,
        exists: false,
        digestMatches: false,
        valid: false,
        reason: `Evidence file missing on disk: ${filePath}`,
      };
    }
    const actualSha256 = computeFileSha256Sync(absPath);
    if (actualSha256 === null) {
      return {
        evidenceId,
        evidenceType,
        filePath,
        expectedSha256,
        actualSha256: null,
        exists: false,
        digestMatches: false,
        valid: false,
        reason: `Evidence file could not be read: ${filePath}`,
      };
    }
    const digestMatches = actualSha256 === expectedSha256;
    return {
      evidenceId,
      evidenceType,
      filePath,
      expectedSha256,
      actualSha256,
      exists: true,
      digestMatches,
      valid: digestMatches,
      reason: digestMatches
        ? "Evidence file exists and SHA-256 digest matches."
        : `Evidence SHA-256 mismatch for ${filePath} (expected=${expectedSha256.slice(0, 12)}, actual=${actualSha256.slice(0, 12)}).`,
    };
  }

  private getV02BCompletedAttempt(
    taskId: string,
    node: ExecutionNodeRecord,
  ): { readonly ok: true; readonly attempt: ExecutionAttemptRecord } | V02BFailure {
    if (node.taskId !== taskId || node.status !== "completed" || node.activeAttemptId !== null) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Node ${node.nodeId} (${node.nodeKey}) is not a cleanly completed execution node.`,
      };
    }
    const attempts = this.store.listAttemptsForNode(node.nodeId).filter((att) => att.taskId === taskId);
    const ambiguous = attempts.filter(
      (att) =>
        att.status === "running" ||
        att.status === "unknown_outcome" ||
        att.status === "unconfirmed_exit" ||
        att.exitConfirmed === false,
    );
    if (ambiguous.length > 0) {
      return {
        ok: false,
        failureCode: "unknown_process_state",
        reason: `Node ${node.nodeId} has an attempt whose exit/outcome is not confirmed.`,
      };
    }
    const completed = attempts.filter((att) => att.status === "completed");
    const attempt = completed.find((att) => att.attemptNo === node.latestAttemptNo);
    if (
      completed.length !== 1 ||
      attempt === undefined ||
      attempt.artifactSealed !== true ||
      attempt.exitConfirmed !== true ||
      attempt.leaseStatus !== "released" ||
      attempt.requirementVersion !== node.requirementVersion ||
      attempt.round !== node.round
    ) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Node ${node.nodeId} lacks one valid completed, sealed, exit-confirmed attempt.`,
      };
    }
    return { ok: true, attempt };
  }

  private getV02BPersistedIndependence(
    task: TaskRecord,
    developerAttempt: ExecutionAttemptRecord,
    reviewerAttempt: ExecutionAttemptRecord,
  ): V02BIndependenceResolution {
    const policy = task.configSnapshot["independencePolicy"];
    if (!isIndependencePolicy(policy)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Task ${task.taskId} has no valid persisted independencePolicy for V02-B review authorization.`,
      };
    }
    const roles = task.configSnapshot["roles"];
    if (!isRecord(roles)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Task ${task.taskId} config snapshot lacks persisted role execution facts.`,
      };
    }
    const developerCfg = roles["developer"];
    const reviewerCfg = roles["reviewer"];
    if (!isRecord(developerCfg) || !isRecord(reviewerCfg)) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Task ${task.taskId} config snapshot lacks developer/reviewer role bindings.`,
      };
    }
    const developerTool = developerCfg["toolKind"];
    const reviewerTool = reviewerCfg["toolKind"];
    const developerMode = developerCfg["executionMode"];
    const reviewerMode = reviewerCfg["executionMode"];
    if (
      typeof developerTool !== "string" ||
      typeof reviewerTool !== "string" ||
      typeof developerMode !== "string" ||
      typeof reviewerMode !== "string" ||
      developerMode !== developerAttempt.executionMode ||
      reviewerMode !== reviewerAttempt.executionMode ||
      developerTool !== developerAttempt.executorKind ||
      reviewerTool !== reviewerAttempt.executorKind
    ) {
      return {
        ok: false,
        failureCode: "candidate_evidence_mismatch",
        reason: `Persisted attempts do not match task ${task.taskId} configured developer/reviewer tools and execution modes.`,
      };
    }
    const isPersistedModelVerified = (
      configuredMode: string,
      attempt: ExecutionAttemptRecord,
    ): boolean =>
      configuredMode === "real_cli" &&
      attempt.executionMode === "real_cli" &&
      attempt.modelVerificationStatus === "verified" &&
      attempt.verifiedUpstreamModel !== null &&
      attempt.verifiedUpstreamModel.trim().length > 0 &&
      !isShortModelAlias(attempt.verifiedUpstreamModel);
    const developerModelVerified = isPersistedModelVerified(developerMode, developerAttempt);
    const reviewerModelVerified = isPersistedModelVerified(reviewerMode, reviewerAttempt);
    const observedModel = (
      verified: boolean,
      attempt: ExecutionAttemptRecord,
    ): string | null => {
      if (verified && attempt.verifiedUpstreamModel !== null) {
        return attempt.verifiedUpstreamModel.trim();
      }
      const returned = attempt.returnedModel?.trim() ?? "";
      return returned.length > 0 ? returned : null;
    };
    const developerObserved = observedModel(developerModelVerified, developerAttempt);
    const reviewerObserved = observedModel(reviewerModelVerified, reviewerAttempt);
    let differentModels: boolean | null = null;
    if (developerObserved !== null && reviewerObserved !== null) {
      const lowerDev = developerObserved.toLowerCase();
      const lowerRev = reviewerObserved.toLowerCase();
      if (
        lowerDev === lowerRev ||
        isSameModelOrVersionSnapshot(lowerDev, lowerRev) ||
        isSameModelOrVersionSnapshot(lowerRev, lowerDev)
      ) {
        differentModels = false;
      } else if (!isShortModelAlias(developerObserved) && !isShortModelAlias(reviewerObserved)) {
        differentModels = true;
      }
    }
    const developerCanonicalFamily = developerObserved !== null
      ? detectCanonicalModelFamily(developerObserved)
      : null;
    const reviewerCanonicalFamily = reviewerObserved !== null
      ? detectCanonicalModelFamily(reviewerObserved)
      : null;
    const differentModelFamilies =
      developerCanonicalFamily !== null && reviewerCanonicalFamily !== null
        ? developerCanonicalFamily.trim().toLowerCase() !==
          reviewerCanonicalFamily.trim().toLowerCase()
        : null;
    return {
      ok: true,
      policy,
      facts: {
        differentTools: developerTool !== reviewerTool,
        differentModels,
        differentModelFamilies,
        developerModelVerified,
        reviewerModelVerified,
        developerCanonicalFamily,
        reviewerCanonicalFamily,
      },
    };
  }

  private getV02BValidatedPlan(
    taskId: string,
    requirementVersion: number,
    planVersion: string | null,
  ): V02BPlanResolution {
    const task = this.store.getTask(taskId);
    const req = this.store.getRequirementVersion(taskId, requirementVersion);
    if (task === null || req === null || req.status !== "frozen" || req.requirementDigest === null) {
      return { ok: false, failureCode: "evidence_missing", reason: `Task ${taskId} lacks frozen requirement v${String(requirementVersion)}.` };
    }
    if (planVersion === null || planVersion.trim().length === 0) {
      return { ok: false, failureCode: "evidence_version_mismatch", reason: "A sealed verificationPlanVersion is required." };
    }
    const testPlanNode = this.store
      .listNodes(taskId)
      .find(
        (n) =>
          n.taskId === taskId &&
          n.nodeType === "test_plan" &&
          n.requirementVersion === requirementVersion &&
          n.verificationPlanVersion === planVersion &&
          n.status === "completed",
      );
    if (testPlanNode === undefined) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `No completed test_plan node matches plan ${planVersion}.` };
    }
    const attemptRes = this.getV02BCompletedAttempt(taskId, testPlanNode);
    if (!attemptRes.ok) return attemptRes;
    const bound = this.store
      .listEvidences(taskId)
      .filter(
        (ev) =>
          ev.valid &&
          ev.taskId === taskId &&
          ev.nodeId === testPlanNode.nodeId &&
          ev.attemptId === attemptRes.attempt.attemptId &&
          ev.requirementVersion === requirementVersion &&
          ev.verificationPlanVersion === planVersion,
      );
    const planEvs = bound.filter((ev) => ev.evidenceType === "test_plan");
    const casesEvs = bound.filter((ev) => ev.evidenceType === "independent_cases");
    if (planEvs.length !== 1 || casesEvs.length !== 1) {
      return {
        ok: false,
        failureCode: "evidence_missing",
        reason: `Completed test_plan ${testPlanNode.nodeId} must have exactly one bound test_plan and one bound independent_cases evidence.`,
      };
    }
    const planEvidence = planEvs[0]!;
    const casesEvidence = casesEvs[0]!;
    const taskDir = this.resolveTaskEvidenceDir(task);
    for (const ev of [planEvidence, casesEvidence]) {
      const disk = this.verifyEvidenceFileOnDisk(ev.evidenceId, ev.evidenceType, ev.filePath, ev.contentSha256, taskDir);
      if (!disk.valid) {
        return { ok: false, failureCode: disk.exists ? "evidence_digest_mismatch" : "evidence_missing", reason: disk.reason };
      }
    }
    const parsedPlan = readEvidenceJsonRecordSync(taskDir, planEvidence.filePath);
    if (!parsedPlan.ok) return parsedPlan;
    const planCheck = validateV02BSealedTestPlanContent(parsedPlan.record, {
      taskId,
      requirementVersion,
      requirementDigest: req.requirementDigest,
      baselineRef: task.baselineRef,
      expectedPlanVersion: planVersion,
      expectedCriteriaIds: req.acceptanceCriteria.map((item) => item.id.trim()),
    });
    if (!planCheck.ok || planCheck.plan === undefined) {
      return { ok: false, failureCode: planCheck.ok ? "candidate_evidence_mismatch" : planCheck.failureCode, reason: planCheck.ok ? "Sealed plan validation returned no plan." : planCheck.reason };
    }
    const plan = planCheck.plan;
    if (casesEvidence.filePath !== plan.casesScriptPath || casesEvidence.contentSha256 !== plan.casesSha256) {
      return { ok: false, failureCode: "evidence_version_mismatch", reason: "Recorded independent_cases evidence is not the sealed cases script." };
    }
    return { ok: true, testPlanNode, testPlanAttempt: attemptRes.attempt, testPlanEvidence: planEvidence, casesEvidence, plan };
  }

  public resolveV02BReworkHandoff(
    taskId: string,
    reworkNode: ExecutionNodeRecord,
  ): V02BReworkResolution {
    const task = this.store.getTask(taskId);
    if (task === null || task.workflowMode !== "four_role_v02b") {
      return { ok: false, failureCode: "workflow_mode_unsupported", reason: "Rework handoff resolution requires a four_role_v02b task." };
    }
    if (
      reworkNode.taskId !== taskId ||
      reworkNode.nodeType !== "develop" ||
      reworkNode.round <= 1
    ) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Node ${reworkNode.nodeId} is not a V02-B rework round.` };
    }
    const verificationDeps = this.store
      .listDependenciesForNode(reworkNode.nodeId)
      .filter((dep) => dep.taskId === taskId && dep.dependencyType === "verification");
    if (verificationDeps.length !== 1) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Rework node ${reworkNode.nodeId} must depend on exactly one failed verify node.` };
    }
    const dep = verificationDeps[0]!;
    if (dep.requiredStatus !== "completed") {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Rework dependency ${dep.dependsOnNodeId} requires completed status, got ${dep.requiredStatus}.` };
    }
    const upstream = this.store.getNode(dep.dependsOnNodeId);
    if (
      upstream === null ||
      upstream.taskId !== taskId ||
      upstream.nodeType !== "verify" ||
      upstream.status !== "completed" ||
      upstream.requirementVersion !== reworkNode.requirementVersion ||
      upstream.round !== reworkNode.round - 1 ||
      upstream.candidateId === null ||
      upstream.candidateDigest === null ||
      upstream.verificationPlanVersion === null
    ) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Rework dependency ${dep.dependsOnNodeId} is not the prior-round completed verify node.` };
    }
    if (
      reworkNode.verificationPlanVersion !== null &&
      reworkNode.verificationPlanVersion !== upstream.verificationPlanVersion
    ) {
      return { ok: false, failureCode: "evidence_version_mismatch", reason: "Rework node plan version does not match its verify dependency." };
    }
    const attemptRes = this.getV02BCompletedAttempt(taskId, upstream);
    if (!attemptRes.ok) return attemptRes;
    const candidate = this.store.getCandidate(upstream.candidateId);
    if (
      candidate === null ||
      candidate.taskId !== taskId ||
      candidate.candidateDigest !== upstream.candidateDigest ||
      candidate.requirementVersion !== upstream.requirementVersion ||
      candidate.round !== upstream.round
    ) {
      return { ok: false, failureCode: "candidate_digest_mismatch", reason: "Verify dependency candidate binding does not match the sealed candidate." };
    }
    const planRes = this.getV02BValidatedPlan(
      taskId,
      upstream.requirementVersion,
      upstream.verificationPlanVersion,
    );
    if (!planRes.ok) return planRes;
    const evidenceRows = this.store
      .listEvidences(taskId)
      .filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.taskId === taskId &&
          ev.nodeId === upstream.nodeId &&
          ev.attemptId === attemptRes.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === upstream.requirementVersion &&
          ev.verificationPlanVersion === upstream.verificationPlanVersion,
      );
    if (evidenceRows.length !== 1) {
      return { ok: false, failureCode: "evidence_missing", reason: `Rework dependency verify node ${upstream.nodeId} does not have exactly one bound verification report.` };
    }
    const evidence = evidenceRows[0]!;
    const taskDir = this.resolveTaskEvidenceDir(task);
    const disk = this.verifyEvidenceFileOnDisk(
      evidence.evidenceId,
      evidence.evidenceType,
      evidence.filePath,
      evidence.contentSha256,
      taskDir,
    );
    if (!disk.valid) {
      return { ok: false, failureCode: disk.exists ? "evidence_digest_mismatch" : "evidence_missing", reason: disk.reason };
    }
    const parsedReport = readEvidenceJsonRecordSync(taskDir, evidence.filePath);
    if (!parsedReport.ok) return parsedReport;
    const reportCheck = validateV02BVerificationReportContent(parsedReport.record, {
      taskId,
      candidate,
      plan: planRes.plan,
      expectedReqVersion: upstream.requirementVersion,
      expectedNodeId: upstream.nodeId,
      expectedAttemptId: attemptRes.attempt.attemptId,
      expectedReportPath: evidence.filePath,
      expectedTestPlanPath: planRes.testPlanEvidence.filePath,
      expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
      expectedPassed: false,
    });
    if (!reportCheck.ok || reportCheck.report === undefined) {
      return { ok: false, failureCode: reportCheck.ok ? "candidate_evidence_mismatch" : reportCheck.failureCode, reason: reportCheck.ok ? "Verification report validation returned no report." : reportCheck.reason };
    }
    if (
      reportCheck.passed !== false ||
      reportCheck.report.status !== "failed" ||
      reportCheck.report.failureCode !== "assertion_failed" ||
      reportCheck.handoff === undefined ||
      reportCheck.handoff === null
    ) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: "Rework dependency report is not a failed assertion verification with a minimal failure handoff." };
    }
    return {
      ok: true,
      handoff: reportCheck.handoff,
      upstreamVerifyNode: upstream,
      upstreamAttempt: attemptRes.attempt,
      evidence,
    };
  }

  private getV02BValidatedCandidateBundle(
    taskId: string,
    candidate: CandidateRecord,
  ): V02BCandidateBundle {
    const task = this.store.getTask(taskId);
    const req = this.store.getRequirementVersion(taskId, candidate.requirementVersion);
    if (
      task === null ||
      req === null ||
      req.status !== "frozen" ||
      req.sourceDesignId === null
    ) {
      return { ok: false, failureCode: "evidence_missing", reason: `Candidate ${candidate.candidateId} lacks a frozen requirement/design binding.` };
    }
    const developNode = this.store.getNode(candidate.nodeId);
    if (
      developNode === null ||
      developNode.taskId !== taskId ||
      developNode.nodeType !== "develop" ||
      developNode.status !== "completed" ||
      developNode.requirementVersion !== candidate.requirementVersion ||
      developNode.round !== candidate.round
    ) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Candidate ${candidate.candidateId} is not bound to a completed develop node.` };
    }
    const attemptRes = this.getV02BCompletedAttempt(taskId, developNode);
    if (!attemptRes.ok) return attemptRes;
    if (
      candidate.attemptId !== attemptRes.attempt.attemptId ||
      candidate.taskId !== taskId ||
      candidate.sourceRunId.trim().length === 0 ||
      candidate.changedFiles.length === 0
    ) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Candidate ${candidate.candidateId} attempt or source binding is invalid.` };
    }
    const bound = this.store
      .listEvidences(taskId)
      .filter(
        (ev) =>
          ev.valid &&
          ev.taskId === taskId &&
          ev.nodeId === developNode.nodeId &&
          ev.attemptId === attemptRes.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === candidate.requirementVersion,
      );
    const diffEvs = bound.filter((ev) => ev.evidenceType === "candidate_diff");
    const reportEvs = bound.filter((ev) => ev.evidenceType === "developer_report");
    if (diffEvs.length !== 1 || reportEvs.length !== 1) {
      return { ok: false, failureCode: "evidence_missing", reason: `Candidate ${candidate.candidateId} must have exactly one bound diff and developer report.` };
    }
    const diffEv = diffEvs[0]!;
    const reportEv = reportEvs[0]!;
    if (
      diffEv.filePath !== candidate.diffPath ||
      diffEv.contentSha256 !== candidate.diffSha256 ||
      reportEv.filePath !== candidate.reportPath
    ) {
      return { ok: false, failureCode: "candidate_evidence_mismatch", reason: `Candidate ${candidate.candidateId} evidence paths/digests do not match its sealed record.` };
    }
    const taskDir = this.resolveTaskEvidenceDir(task);
    for (const ev of [diffEv, reportEv]) {
      const disk = this.verifyEvidenceFileOnDisk(ev.evidenceId, ev.evidenceType, ev.filePath, ev.contentSha256, taskDir);
      if (!disk.valid) {
        return { ok: false, failureCode: disk.exists ? "evidence_digest_mismatch" : "evidence_missing", reason: disk.reason };
      }
    }
    let handoff: V02BMinimalFailureHandoff | null = null;
    if (candidate.round > 1) {
      const reworkRes = this.resolveV02BReworkHandoff(taskId, developNode);
      if (!reworkRes.ok) return reworkRes;
      handoff = reworkRes.handoff;
    }
    const parsed = readEvidenceJsonRecordSync(taskDir, reportEv.filePath);
    if (!parsed.ok) return parsed;
    const devCheck = validateV02BDeveloperReportContent(parsed.record, {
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
      expectedReworkHandoff: handoff,
    });
    if (!devCheck.ok || devCheck.developerSessionId === undefined) {
      return { ok: false, failureCode: devCheck.ok ? "candidate_evidence_mismatch" : devCheck.failureCode, reason: devCheck.ok ? "Developer report validation returned no session." : devCheck.reason };
    }
    return {
      ok: true,
      candidate,
      developNode,
      developAttempt: attemptRes.attempt,
      devReport: parsed.record,
      developerSessionId: devCheck.developerSessionId,
      handoff,
    };
  }

  public auditV02BEvidenceIntegrity(taskId: string): V02BEvidenceAuditResult {
    const task = this.store.getTask(taskId);
    if (task === null) {
      return { ok: false, failureCode: "task_not_found", reason: `Task not found: ${taskId}`, failures: [] };
    }
    if (task.workflowMode !== "four_role_v02b") {
      return { ok: true, failureCode: null, reason: "Not a V02-B task.", failures: [] };
    }
    const taskDir = this.resolveTaskEvidenceDir(task);
    const evidences = this.store.listEvidences(taskId);
    const diskFailures: EvidenceIntegrityCheck[] = [];
    for (const ev of evidences) {
      if (!ev.valid) continue;
      const disk = this.verifyEvidenceFileOnDisk(ev.evidenceId, ev.evidenceType, ev.filePath, ev.contentSha256, taskDir);
      if (!disk.valid) diskFailures.push(disk);
    }
    if (diskFailures.length > 0) {
      const missing = diskFailures.some((item) => !item.exists);
      return {
        ok: false,
        failureCode: missing ? "evidence_missing" : "evidence_digest_mismatch",
        reason: diskFailures.map((item) => item.reason).join(" "),
        failures: diskFailures,
      };
    }
    const req = this.store.getRequirementVersion(taskId, task.currentRequirementVersion);
    const completedNodes = this.store
      .listNodes(taskId)
      .filter(
        (n) =>
          n.status === "completed" &&
          n.requirementVersion === task.currentRequirementVersion,
      );
    if (completedNodes.length === 0) {
      return { ok: true, failureCode: null, reason: "No completed V02-B nodes yet.", failures: [] };
    }
    if (req === null || req.status !== "frozen" || req.frozenRequirementSummary === null || req.requirementDigest === null) {
      return { ok: false, failureCode: "evidence_missing", reason: `Task ${taskId} has completed nodes without a frozen requirement.`, failures: [] };
    }
    const deny = (failureCode: string, reason: string): V02BEvidenceAuditResult => ({
      ok: false,
      failureCode,
      reason,
      failures: [],
    });

    const designNodes = completedNodes.filter((n) => n.nodeType === "design");
    for (const node of designNodes) {
      const att = this.getV02BCompletedAttempt(taskId, node);
      if (!att.ok) return deny(att.failureCode, att.reason);
      const evs = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "design_report" &&
          ev.nodeId === node.nodeId &&
          ev.attemptId === att.attempt.attemptId,
      );
      if (evs.length !== 1 || req.sourceDesignId === null) {
        return deny("evidence_missing", `Completed design node ${node.nodeId} lacks exactly one bound design report.`);
      }
      const parsed = readEvidenceJsonRecordSync(taskDir, evs[0]!.filePath);
      if (!parsed.ok) return deny(parsed.failureCode, parsed.reason);
      const check = validateV02BDesignReportContent(parsed.record, {
        taskId,
        requirementVersion: req.version,
        baselineRef: task.baselineRef,
        rawRequirement: req.rawRequirement,
        requirementSummary: req.frozenRequirementSummary,
        acceptanceCriteria: req.acceptanceCriteria,
        sourceDesignId: req.sourceDesignId,
      });
      if (!check.ok) return deny(check.failureCode, check.reason);
    }

    for (const node of completedNodes.filter((n) => n.nodeType === "test_plan")) {
      const planRes = this.getV02BValidatedPlan(taskId, node.requirementVersion, node.verificationPlanVersion);
      if (!planRes.ok) return deny(planRes.failureCode, planRes.reason);
    }

    const bundles = new Map<string, V02BCandidateBundle>();
    for (const node of completedNodes.filter((n) => n.nodeType === "develop")) {
      const candidates = this.store
        .listCandidates(taskId)
        .filter((cand) => cand.nodeId === node.nodeId && cand.round === node.round);
      if (candidates.length !== 1) {
        return deny("candidate_evidence_mismatch", `Completed develop node ${node.nodeId} must map to exactly one sealed candidate.`);
      }
      const bundle = this.getV02BValidatedCandidateBundle(taskId, candidates[0]!);
      if (!bundle.ok) return deny(bundle.failureCode, bundle.reason);
      bundles.set(bundle.candidate.candidateId, bundle);
    }

    for (const node of completedNodes.filter((n) => n.nodeType === "verify")) {
      if (node.candidateId === null || node.candidateDigest === null) {
        return deny("candidate_evidence_mismatch", `Completed verify node ${node.nodeId} lacks candidate binding.`);
      }
      const candidate = this.store.getCandidate(node.candidateId);
      if (
        candidate === null ||
        candidate.taskId !== taskId ||
        candidate.candidateDigest !== node.candidateDigest ||
        candidate.requirementVersion !== node.requirementVersion ||
        candidate.round !== node.round
      ) {
        return deny("candidate_digest_mismatch", `Verify node ${node.nodeId} candidate binding is stale or mismatched.`);
      }
      const bundle = this.getV02BValidatedCandidateBundle(taskId, candidate);
      if (!bundle.ok) return deny(bundle.failureCode, bundle.reason);
      const planRes = this.getV02BValidatedPlan(taskId, node.requirementVersion, node.verificationPlanVersion);
      if (!planRes.ok) return deny(planRes.failureCode, planRes.reason);
      const att = this.getV02BCompletedAttempt(taskId, node);
      if (!att.ok) return deny(att.failureCode, att.reason);
      const evs = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.nodeId === node.nodeId &&
          ev.attemptId === att.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === node.requirementVersion &&
          ev.verificationPlanVersion === node.verificationPlanVersion,
      );
      if (evs.length !== 1) {
        return deny("evidence_missing", `Completed verify node ${node.nodeId} must have exactly one bound verification report.`);
      }
      const parsed = readEvidenceJsonRecordSync(taskDir, evs[0]!.filePath);
      if (!parsed.ok) return deny(parsed.failureCode, parsed.reason);
      const check = validateV02BVerificationReportContent(parsed.record, {
        taskId,
        candidate,
        plan: planRes.plan,
        expectedReqVersion: node.requirementVersion,
        expectedNodeId: node.nodeId,
        expectedAttemptId: att.attempt.attemptId,
        expectedReportPath: evs[0]!.filePath,
        expectedTestPlanPath: planRes.testPlanEvidence.filePath,
        expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
        ...(node.failureCode === null ? { expectedPassed: true } : {}),
      });
      if (!check.ok) return deny(check.failureCode, check.reason);
    }

    for (const node of completedNodes.filter((n) => n.nodeType === "review")) {
      if (node.candidateId === null || node.candidateDigest === null || node.verificationPlanVersion === null) {
        return deny("candidate_evidence_mismatch", `Completed review node ${node.nodeId} lacks candidate/plan binding.`);
      }
      const candidate = this.store.getCandidate(node.candidateId);
      if (
        candidate === null ||
        candidate.taskId !== taskId ||
        candidate.candidateDigest !== node.candidateDigest ||
        candidate.requirementVersion !== node.requirementVersion ||
        candidate.round !== node.round
      ) {
        return deny("candidate_digest_mismatch", `Review node ${node.nodeId} candidate binding is stale or mismatched.`);
      }
      const bundle = bundles.get(candidate.candidateId) ?? this.getV02BValidatedCandidateBundle(taskId, candidate);
      if (!bundle.ok) return deny(bundle.failureCode, bundle.reason);
      const planRes = this.getV02BValidatedPlan(taskId, node.requirementVersion, node.verificationPlanVersion);
      if (!planRes.ok) return deny(planRes.failureCode, planRes.reason);
      const verifyNode = this.store
        .listNodes(taskId)
        .find(
          (n) =>
            n.nodeType === "verify" &&
            n.status === "completed" &&
            n.candidateId === candidate.candidateId &&
            n.candidateDigest === candidate.candidateDigest &&
            n.requirementVersion === node.requirementVersion &&
            n.round === node.round &&
            n.verificationPlanVersion === node.verificationPlanVersion,
        );
      if (verifyNode === undefined) {
        return deny("candidate_evidence_mismatch", `Review node ${node.nodeId} has no matching completed verify node.`);
      }
      const verifyAtt = this.getV02BCompletedAttempt(taskId, verifyNode);
      if (!verifyAtt.ok) return deny(verifyAtt.failureCode, verifyAtt.reason);
      const verifyEvs = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "verification_report" &&
          ev.nodeId === verifyNode.nodeId &&
          ev.attemptId === verifyAtt.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === node.requirementVersion &&
          ev.verificationPlanVersion === node.verificationPlanVersion,
      );
      if (verifyEvs.length !== 1) {
        return deny("evidence_missing", `Review node ${node.nodeId} lacks exactly one bound passing verification report.`);
      }
      const parsedVerify = readEvidenceJsonRecordSync(taskDir, verifyEvs[0]!.filePath);
      if (!parsedVerify.ok) return deny(parsedVerify.failureCode, parsedVerify.reason);
      const verifyCheck = validateV02BVerificationReportContent(parsedVerify.record, {
        taskId,
        candidate,
        plan: planRes.plan,
        expectedReqVersion: node.requirementVersion,
        expectedNodeId: verifyNode.nodeId,
        expectedAttemptId: verifyAtt.attempt.attemptId,
        expectedReportPath: verifyEvs[0]!.filePath,
        expectedTestPlanPath: planRes.testPlanEvidence.filePath,
        expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
        expectedPassed: true,
      });
      if (!verifyCheck.ok || verifyCheck.passed !== true) {
        return deny(
          verifyCheck.ok ? "candidate_not_authorized" : verifyCheck.failureCode,
          verifyCheck.ok ? `Verification evidence for review ${node.nodeId} is not passing.` : verifyCheck.reason,
        );
      }
      const att = this.getV02BCompletedAttempt(taskId, node);
      if (!att.ok) return deny(att.failureCode, att.reason);
      const revEvs = evidences.filter(
        (ev) =>
          ev.valid &&
          ev.evidenceType === "review_report" &&
          ev.nodeId === node.nodeId &&
          ev.attemptId === att.attempt.attemptId &&
          ev.candidateId === candidate.candidateId &&
          ev.candidateDigest === candidate.candidateDigest &&
          ev.requirementVersion === node.requirementVersion &&
          ev.verificationPlanVersion === node.verificationPlanVersion,
      );
      if (revEvs.length !== 1) {
        return deny("evidence_missing", `Completed review node ${node.nodeId} must have exactly one bound review report.`);
      }
      const parsedRev = readEvidenceJsonRecordSync(taskDir, revEvs[0]!.filePath);
      if (!parsedRev.ok) return deny(parsedRev.failureCode, parsedRev.reason);
      const persistedIndependence = this.getV02BPersistedIndependence(
        task,
        bundle.developAttempt,
        att.attempt,
      );
      if (!persistedIndependence.ok) {
        return deny(persistedIndependence.failureCode, persistedIndependence.reason);
      }
      const revCheck = validateV02BReviewReportContent(parsedRev.record, {
        taskId,
        candidate,
        frozenReq: req,
        expectedPlanVersion: planRes.plan.verificationPlanVersion,
        expectedNodeId: node.nodeId,
        expectedAttemptId: att.attempt.attemptId,
        expectedReportPath: revEvs[0]!.filePath,
        expectedVerificationReportPath: verifyEvs[0]!.filePath,
        expectedDeveloperSessionId: bundle.developerSessionId,
        expectedTesterSessionId: planRes.plan.testerSessionId,
        expectedIndependencePolicy: persistedIndependence.policy,
        actualIndependenceFacts: persistedIndependence.facts,
        claimedDeliveryEligible: node.failureCode === null,
      });
      if (!revCheck.ok) return deny(revCheck.failureCode, revCheck.reason);
    }

    return { ok: true, failureCode: null, reason: "All recorded V02-B evidence is bound and valid on disk.", failures: [] };
  }

  createTask(input: CreateTaskInput): {
    readonly task: TaskRecord;
    readonly requirementVersion: RequirementVersionRecord;
    readonly initialNodes: readonly ExecutionNodeRecord[];
  } {
    const taskId = input.taskId ?? makeId("task");
    const workflowMode: WorkflowMode = input.workflowMode ?? "collab_v01";
    const workspaceKey = input.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
    const baselineRef = input.baselineRef ?? computeBaselineFixtureDigest();
    const now = new Date().toISOString();

    return this.store.runInTransaction(() => {
      const task = this.store.insertTask({
        taskId,
        collabId: input.collabId ?? null,
        workflowMode,
        workspaceKey,
        baselineRef,
        currentRequirementVersion: 1,
        status: "queued",
        configSnapshot: input.configSnapshot,
        evidenceDir: input.evidenceDir,
        statusReason: "Task created and queued for orchestration.",
        createdAt: now,
      });

      const frozen = input.initialFrozenRequirement;
      const reqDigest =
        frozen !== undefined
          ? computeRequirementDigest(frozen.frozenRequirementSummary, frozen.acceptanceCriteria)
          : null;
      const reqVersion = this.store.insertRequirementVersion({
        taskId,
        version: 1,
        status: frozen !== undefined ? "frozen" : "draft",
        rawRequirement: input.rawRequirement,
        frozenRequirementSummary: frozen?.frozenRequirementSummary ?? null,
        acceptanceCriteria: frozen?.acceptanceCriteria ?? [],
        requirementDigest: reqDigest,
        sourceDesignId: frozen?.sourceDesignId ?? null,
        sourceReportPath: frozen?.sourceReportPath ?? null,
        parentVersion: null,
        createdAt: now,
        frozenAt: frozen !== undefined ? now : null,
      });

      this.store.appendEvent({
        taskId,
        requirementVersion: 1,
        eventType: "task_created",
        processingResult: "applied",
        payload: {
          workflowMode,
          workspaceKey,
          baselineRef,
          ...(task.configSnapshot["v03b1"] !== undefined
            ? { executionProfileDigest: computeBufferSha256(JSON.stringify(task.configSnapshot)) }
            : {}),
          collabId: input.collabId ?? null,
        },
        createdAt: now,
      });

      this.store.appendEvent({
        taskId,
        requirementVersion: 1,
        eventType: frozen !== undefined ? "requirement_frozen" : "requirement_created",
        processingResult: "applied",
        payload: {
          version: 1,
          requirementDigest: reqDigest,
        },
        createdAt: now,
      });

      const initialNodes: ExecutionNodeRecord[] = [];
      if (frozen !== undefined && isFanInWorkflowMode(workflowMode)) {
        const testPlanNode = this.createNodeInternal({
          taskId,
          nodeKey: "test_plan:req-v1:r1",
          nodeType: "test_plan",
          role: "tester",
          requirementVersion: 1,
          round: 1,
          status: "ready",
          inputVersion: `req:v1:${reqDigest ?? "none"}`,
          dispatchDedupKey: "test_plan:req-v1:r1",
          createdAt: now,
        });
        const devNode = this.createNodeInternal({
          taskId,
          nodeKey: "develop:req-v1:r1",
          nodeType: "develop",
          role: "developer",
          requirementVersion: 1,
          round: 1,
          status: "ready",
          inputVersion: `req:v1:${reqDigest ?? "none"}`,
          dispatchDedupKey: "develop:req-v1:r1",
          ...(isFourRoleV02BWorkflow(workflowMode)
            ? {
                dependencies: [
                  {
                    dependsOnNodeId: testPlanNode.nodeId,
                    dependencyType: "test_plan" as const,
                  },
                ],
              }
            : {}),
          createdAt: now,
        });
        initialNodes.push(devNode, testPlanNode);
      } else {
        const designNode = this.createNodeInternal({
          taskId,
          nodeKey: "design:req-v1:r1",
          nodeType: "design",
          role: "designer",
          requirementVersion: 1,
          round: 1,
          status: "ready",
          inputVersion: "req:v1:draft",
          dispatchDedupKey: "design:req-v1:r1",
          createdAt: now,
        });
        initialNodes.push(designNode);
      }

      return { task, requirementVersion: reqVersion, initialNodes };
    });
  }

  private createNodeInternal(input: {
    readonly taskId: string;
    readonly nodeKey: string;
    readonly nodeType: NodeType;
    readonly role: NodeRole;
    readonly requirementVersion: number;
    readonly round: number;
    readonly status: NodeStatus;
    readonly inputVersion: string;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly verificationPlanVersion?: string | null;
    readonly dispatchDedupKey: string;
    readonly dependencies?: readonly {
      readonly dependsOnNodeId: string;
      readonly dependencyType: DependencyType;
      readonly requiredStatus?: NodeStatus;
    }[];
    readonly createdAt?: string;
  }): ExecutionNodeRecord {
    const existing = this.store.getNodeByDispatchDedupKey(input.taskId, input.dispatchDedupKey);
    if (existing !== null) {
      return existing;
    }
    const now = input.createdAt ?? new Date().toISOString();
    const nodeId = makeId("node");
    const node = this.store.insertNode({
      nodeId,
      taskId: input.taskId,
      nodeKey: input.nodeKey,
      nodeType: input.nodeType,
      role: input.role,
      requirementVersion: input.requirementVersion,
      round: input.round,
      status: input.status,
      inputVersion: input.inputVersion,
      candidateId: input.candidateId ?? null,
      candidateDigest: input.candidateDigest ?? null,
      verificationPlanVersion: input.verificationPlanVersion ?? null,
      dispatchDedupKey: input.dispatchDedupKey,
      createdAt: now,
    });
    if (input.dependencies !== undefined) {
      for (const dep of input.dependencies) {
        this.store.insertNodeDependency({
          taskId: input.taskId,
          nodeId: node.nodeId,
          dependsOnNodeId: dep.dependsOnNodeId,
          dependencyType: dep.dependencyType,
          requiredStatus: dep.requiredStatus ?? "completed",
        });
      }
    }
    this.store.appendEvent({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      nodeId: node.nodeId,
      round: input.round,
      candidateId: input.candidateId ?? null,
      eventType: input.dependencies && input.dependencies.length > 0 ? "node_dispatched" : "node_created",
      processingResult: "applied",
      payload: {
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        role: node.role,
        status: node.status,
        inputVersion: node.inputVersion,
        dispatchDedupKey: node.dispatchDedupKey,
        candidateDigest: node.candidateDigest,
        verificationPlanVersion: node.verificationPlanVersion,
      },
      createdAt: now,
    });
    return node;
  }

  createNewRequirementVersion(input: {
    readonly taskId: string;
    readonly rawRequirement: string;
    readonly frozenRequirementSummary?: string;
    readonly acceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
    readonly reason: string;
  }): {
    readonly task: TaskRecord;
    readonly requirementVersion: RequirementVersionRecord;
    readonly createdNodes: readonly ExecutionNodeRecord[];
  } {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      if (task.status === "cancelled" || task.status === "completed") {
        throw new Error(`Cannot create new requirement version for terminal task ${task.taskId} (${task.status}).`);
      }
      if (task.workflowMode === "four_role_v02c" && this.store.listAttempts(task.taskId).some(
        (attempt) => attempt.status === "running" || hasUnconfirmedExit(attempt),
      )) {
        throw new Error("Cannot supersede a requirement while execution or process exit remains unresolved.");
      }
      const prevVersion = task.currentRequirementVersion;
      const nextVersion = prevVersion + 1;
      const now = new Date().toISOString();

      const prevReq = this.store.getRequirementVersion(task.taskId, prevVersion);
      if (prevReq !== null && prevReq.status !== "superseded") {
        this.store.updateRequirementVersion({
          taskId: task.taskId,
          version: prevVersion,
          status: "superseded",
        });
      }

      for (const node of this.store.listNodes(task.taskId)) {
        if (node.requirementVersion === prevVersion && canTransitionNode(node.status, "superseded")) {
          this.store.updateNode({
            nodeId: node.nodeId,
            status: "superseded",
            activeAttemptId: null,
            resultSummary: `Superseded by requirement v${String(nextVersion)}: ${input.reason}`,
            updatedAt: now,
          });
        }
      }
      for (const attempt of this.store.listAttempts(task.taskId)) {
        if (attempt.requirementVersion === prevVersion && attempt.status === "running") {
          this.store.updateAttempt({
            attemptId: attempt.attemptId,
            status: "superseded",
            leaseStatus: "revoked",
            finishedAt: now,
            errorSummary: `Superseded by requirement v${String(nextVersion)}.`,
          });
        }
      }
      for (const candidate of this.store.listCandidates(task.taskId)) {
        if (candidate.requirementVersion === prevVersion && canTransitionCandidate(candidate.status, "superseded")) {
          this.store.updateCandidateStatus(candidate.candidateId, "superseded");
        }
      }
      this.store.invalidateEvidencesForRequirement(task.taskId, prevVersion);

      const isFrozen =
        input.frozenRequirementSummary !== undefined && input.acceptanceCriteria !== undefined;
      const reqDigest = isFrozen
        ? computeRequirementDigest(input.frozenRequirementSummary, input.acceptanceCriteria)
        : null;
      const reqRecord = this.store.insertRequirementVersion({
        taskId: task.taskId,
        version: nextVersion,
        status: isFrozen ? "frozen" : "draft",
        rawRequirement: input.rawRequirement,
        frozenRequirementSummary: input.frozenRequirementSummary ?? null,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        requirementDigest: reqDigest,
        parentVersion: prevVersion,
        createdAt: now,
        frozenAt: isFrozen ? now : null,
      });

      const nextTaskStatus: TaskStatus = task.status === "queued" ? "queued" : "running";
      const updatedTask = this.store.updateTask({
        taskId: task.taskId,
        expectedStateVersion: task.stateVersion,
        currentRequirementVersion: nextVersion,
        status: nextTaskStatus,
        statusReason: `Requirement upgraded from v${String(prevVersion)} to v${String(nextVersion)}: ${input.reason}`,
        failureCode: null,
        updatedAt: now,
      });

      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: nextVersion,
        eventType: "requirement_superseded",
        processingResult: "applied",
        payload: {
          previousVersion: prevVersion,
          newVersion: nextVersion,
          reason: input.reason,
        },
        createdAt: now,
      });

      const createdNodes: ExecutionNodeRecord[] = [];
      if (isFrozen && isFanInWorkflowMode(task.workflowMode)) {
        createdNodes.push(
          this.createNodeInternal({
            taskId: task.taskId,
            nodeKey: `develop:req-v${String(nextVersion)}:r1`,
            nodeType: "develop",
            role: "developer",
            requirementVersion: nextVersion,
            round: 1,
            status: "ready",
            inputVersion: `req:v${String(nextVersion)}:${reqDigest ?? "none"}`,
            dispatchDedupKey: `develop:req-v${String(nextVersion)}:r1`,
            createdAt: now,
          }),
          this.createNodeInternal({
            taskId: task.taskId,
            nodeKey: `test_plan:req-v${String(nextVersion)}:r1`,
            nodeType: "test_plan",
            role: "tester",
            requirementVersion: nextVersion,
            round: 1,
            status: "ready",
            inputVersion: `req:v${String(nextVersion)}:${reqDigest ?? "none"}`,
            dispatchDedupKey: `test_plan:req-v${String(nextVersion)}:r1`,
            createdAt: now,
          }),
        );
      } else {
        createdNodes.push(
          this.createNodeInternal({
            taskId: task.taskId,
            nodeKey: `design:req-v${String(nextVersion)}:r1`,
            nodeType: "design",
            role: "designer",
            requirementVersion: nextVersion,
            round: 1,
            status: "ready",
            inputVersion: `req:v${String(nextVersion)}:draft`,
            dispatchDedupKey: `design:req-v${String(nextVersion)}:r1`,
            createdAt: now,
          }),
        );
      }

      return { task: updatedTask, requirementVersion: reqRecord, createdNodes };
    });
  }

  dispatchNextDevelopRound(input: {
    readonly taskId: string;
    readonly reason: string;
    readonly previousCandidateId?: string;
  }): { readonly task: TaskRecord; readonly developNode: ExecutionNodeRecord } {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      if (task.status === "cancelled" || task.status === "completed") {
        throw new Error(`Cannot dispatch new round for terminal task ${task.taskId} (${task.status}).`);
      }
      const reqVersion = task.currentRequirementVersion;
      const reqRecord = this.store.getRequirementVersion(task.taskId, reqVersion);
      if (reqRecord === null || reqRecord.status !== "frozen") {
        throw new Error(`Requirement v${String(reqVersion)} must be frozen before dispatching a new develop round.`);
      }
      const existingDevNodes = this.store
        .listNodes(task.taskId)
        .filter((n) => n.nodeType === "develop" && n.requirementVersion === reqVersion);
      const maxRound = existingDevNodes.reduce((max, n) => Math.max(max, n.round), 0);
      const nextRound = maxRound + 1;
      const now = new Date().toISOString();

      // Supersede any non-terminal develop/verify/review nodes and running attempts from prior rounds
      for (const oldNode of this.store.listNodes(task.taskId)) {
        if (
          oldNode.requirementVersion === reqVersion &&
          oldNode.round < nextRound &&
          (oldNode.nodeType === "develop" ||
            oldNode.nodeType === "verify" ||
            oldNode.nodeType === "review") &&
          canTransitionNode(oldNode.status, "superseded")
        ) {
          this.store.updateNode({
            nodeId: oldNode.nodeId,
            status: "superseded",
            activeAttemptId: null,
            resultSummary: `Superseded by develop round ${String(nextRound)}: ${input.reason}`,
            updatedAt: now,
          });
        }
      }
      for (const oldAttempt of this.store.listAttempts(task.taskId)) {
        if (
          oldAttempt.requirementVersion === reqVersion &&
          oldAttempt.round < nextRound &&
          oldAttempt.status === "running"
        ) {
          this.store.updateAttempt({
            attemptId: oldAttempt.attemptId,
            status: "superseded",
            leaseStatus: "revoked",
            finishedAt: now,
            errorSummary: `Superseded by develop round ${String(nextRound)}.`,
          });
        }
      }

      // ALWAYS supersede ALL prior-round candidates for this requirement version (even if previousCandidateId is omitted)
      // and invalidate their evidences so old approvals can NEVER continue authorizing delivery.
      const candidatesToSupersede = new Set<string>();
      for (const cand of this.store.listCandidates(task.taskId)) {
        if (cand.requirementVersion === reqVersion && cand.round < nextRound) {
          candidatesToSupersede.add(cand.candidateId);
        }
      }
      if (input.previousCandidateId !== undefined) {
        candidatesToSupersede.add(input.previousCandidateId);
      }
      for (const candId of candidatesToSupersede) {
        const prevCand = this.store.getCandidate(candId);
        if (prevCand !== null && prevCand.taskId === task.taskId) {
          if (canTransitionCandidate(prevCand.status, "superseded")) {
            this.store.updateCandidateStatus(prevCand.candidateId, "superseded");
            this.store.appendEvent({
              taskId: task.taskId,
              requirementVersion: reqVersion,
              candidateId: prevCand.candidateId,
              eventType: "candidate_status_changed",
              processingResult: "applied",
              payload: {
                from: prevCand.status,
                to: "superseded",
                reason: input.reason,
                nextRound,
              },
              createdAt: now,
            });
          }
          this.store.invalidateEvidencesForCandidate(task.taskId, prevCand.candidateId);
        }
      }

      const designNode = this.store
        .listNodes(task.taskId)
        .find((n) => n.nodeType === "design" && n.requirementVersion === reqVersion && n.status === "completed");

      const developNode = this.createNodeInternal({
        taskId: task.taskId,
        nodeKey: `develop:req-v${String(reqVersion)}:r${String(nextRound)}`,
        nodeType: "develop",
        role: "developer",
        requirementVersion: reqVersion,
        round: nextRound,
        status: "ready",
        inputVersion: `req:v${String(reqVersion)}:${reqRecord.requirementDigest ?? "none"}:r${String(nextRound)}`,
        dispatchDedupKey: `develop:req-v${String(reqVersion)}:r${String(nextRound)}`,
        ...(designNode !== undefined
          ? { dependencies: [{ dependsOnNodeId: designNode.nodeId, dependencyType: "requirement" as const }] }
          : {}),
        createdAt: now,
      });

      let updatedTask = task;
      if (task.status !== "running" && canTransitionTask(task.status, "running")) {
        updatedTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "running",
          statusReason: `Dispatched develop round ${String(nextRound)}: ${input.reason}`,
          failureCode: null,
          updatedAt: now,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: reqVersion,
          round: nextRound,
          nodeId: developNode.nodeId,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "running", reason: input.reason },
          createdAt: now,
        });
      }

      return { task: updatedTask, developNode };
    });
  }

  acquireWorkspaceLease(input: {
    readonly workspaceKey: string;
    readonly taskId: string;
    readonly nodeId?: string | null;
    readonly attemptId?: string | null;
    readonly holderPid?: number;
    readonly leaseTtlMs?: number;
    readonly reason?: string;
  }): AcquireWorkspaceLeaseResult {
    const result = this.store.acquireWorkspaceLease(input);
    const task = this.store.getTask(input.taskId);
    if (task !== null) {
      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: task.currentRequirementVersion,
        nodeId: input.nodeId ?? null,
        attemptId: input.attemptId ?? null,
        leaseToken: result.acquired ? result.lease.leaseToken : result.existingLease.leaseToken,
        eventType: result.acquired ? "lease_acquired" : "lease_blocked",
        processingResult: result.acquired ? "applied" : "rejected_conflict",
        rejectionReason: result.acquired ? null : result.reason,
        payload: result.acquired
          ? { workspaceKey: input.workspaceKey, holderPid: result.lease.holderPid }
          : {
              workspaceKey: input.workspaceKey,
              failureCode: result.failureCode,
              existingHolderPid: result.existingLease.holderPid,
              existingTaskId: result.existingLease.taskId,
            },
      });
    }
    return result;
  }

  releaseWorkspaceLease(workspaceKey: string, leaseToken: string, taskId?: string): boolean {
    const released = this.store.releaseWorkspaceLease(workspaceKey, leaseToken);
    if (released && taskId !== undefined) {
      const task = this.store.getTask(taskId);
      if (task !== null) {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          leaseToken,
          eventType: "lease_released",
          processingResult: "applied",
          payload: { workspaceKey },
        });
      }
    }
    return released;
  }

  startNodeAttempt(input: StartAttemptInput): StartAttemptResult {
    return this.store.runInTransaction<StartAttemptResult>(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Task not found: ${input.taskId}`,
        };
      }
      if (task.status === "cancelled" || task.status === "cancelling") {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: input.nodeId,
          eventType: "event_rejected",
          processingResult: "rejected_cancelled",
          rejectionReason: `Cannot start attempt on ${task.status} task.`,
          payload: { action: "startNodeAttempt", taskStatus: task.status },
        });
        return {
          started: false,
          failureCode: "task_cancelled",
          reason: `Task ${task.taskId} is ${task.status} and cannot execute new attempts.`,
        };
      }
      const node = this.store.getNode(input.nodeId);
      if (node === null || node.taskId !== task.taskId) {
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Execution node not found for task ${task.taskId}: ${input.nodeId}`,
        };
      }
      if (node.requirementVersion !== task.currentRequirementVersion) {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "event_rejected",
          processingResult: "rejected_stale",
          rejectionReason: `Node belongs to requirement v${String(node.requirementVersion)} while current requirement is v${String(task.currentRequirementVersion)}.`,
          payload: { action: "startNodeAttempt" },
        });
        return {
          started: false,
          failureCode: "stale_requirement_version",
          reason: `Node ${node.nodeId} targets stale requirement v${String(node.requirementVersion)} (current v${String(task.currentRequirementVersion)}).`,
        };
      }
      if (!canTransitionNode(node.status, "running") || node.status !== "ready") {
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "event_rejected",
          processingResult: "rejected_invalid_transition",
          rejectionReason: `Node ${node.nodeId} is in status "${node.status}", expected "ready" before starting attempt.`,
          payload: { currentStatus: node.status, targetStatus: "running" },
        });
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Node ${node.nodeId} cannot transition from "${node.status}" to "running".`,
        };
      }
      if (node.activeAttemptId !== null) {
        return {
          started: false,
          failureCode: "invalid_state_transition",
          reason: `Node ${node.nodeId} already has active attempt ${node.activeAttemptId}.`,
        };
      }

      const deps = this.store.listDependenciesForNode(node.nodeId);
      for (const dep of deps) {
        const upstream = this.store.getNode(dep.dependsOnNodeId);
        if (upstream === null || upstream.status !== dep.requiredStatus) {
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            eventType: "event_rejected",
            processingResult: "rejected_invalid_transition",
            rejectionReason: `Dependency ${dep.dependsOnNodeId} is not in required status "${dep.requiredStatus}" (actual: ${String(upstream?.status ?? "missing")}).`,
            payload: { dependsOnNodeId: dep.dependsOnNodeId, dependencyType: dep.dependencyType },
          });
          return {
            started: false,
            failureCode: "dependencies_incomplete",
            reason: `Node ${node.nodeId} dependency ${dep.dependsOnNodeId} is not satisfied.`,
          };
        }
      }

      if (input.requireWorkspaceLease === true || input.workspaceLeaseToken !== undefined) {
        const activeLease = this.store.getWorkspaceLease(task.workspaceKey);
        if (
          activeLease === null ||
          activeLease.status !== "active" ||
          activeLease.taskId !== task.taskId ||
          (input.workspaceLeaseToken !== undefined &&
            input.workspaceLeaseToken !== null &&
            activeLease.leaseToken !== input.workspaceLeaseToken)
        ) {
          return {
            started: false,
            failureCode: "writer_lease_busy",
            reason: `Workspace "${task.workspaceKey}" lease is missing, blocked, or owned by another writer.`,
          };
        }
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const leaseTtlMs = Math.max(100, input.leaseTtlMs ?? DEFAULT_ATTEMPT_LEASE_TTL_MS);
      const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
      const nextAttemptNo = node.latestAttemptNo + 1;
      const attemptId = makeId("att");
      const leaseToken = `lease-${randomUUID()}`;

      let updatedTask = task;
      if (task.status !== "running") {
        if (!canTransitionTask(task.status, "running")) {
          return {
            started: false,
            failureCode: "invalid_state_transition",
            reason: `Task ${task.taskId} cannot transition from "${task.status}" to "running".`,
          };
        }
        updatedTask = this.store.updateTask({
          taskId: task.taskId,
          expectedStateVersion: task.stateVersion,
          status: "running",
          statusReason: `Running node ${node.nodeKey} (attempt ${String(nextAttemptNo)}).`,
          failureCode: null,
          updatedAt: nowIso,
        });
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          eventType: "task_status_changed",
          processingResult: "applied",
          payload: { from: task.status, to: "running" },
          createdAt: nowIso,
        });
      }

      const attempt = this.store.insertAttempt({
        attemptId,
        taskId: task.taskId,
        nodeId: node.nodeId,
        attemptNo: nextAttemptNo,
        requirementVersion: node.requirementVersion,
        round: node.round,
        role: node.role,
        executorKind: input.executorKind,
        executionMode: input.executionMode,
        leaseToken,
        holderPid: input.holderPid ?? process.pid,
        childPid: input.childPid ?? null,
        leaseExpiresAt,
        leaseStatus: "active",
        inputVersion: node.inputVersion,
        status: "running",
        startedAt: nowIso,
      });

      const updatedNode = this.store.updateNode({
        nodeId: node.nodeId,
        status: "running",
        latestAttemptNo: nextAttemptNo,
        activeAttemptId: attemptId,
        failureCode: null,
        updatedAt: nowIso,
      });

      if (input.workspaceLeaseToken !== undefined && input.workspaceLeaseToken !== null) {
        this.store.updateWorkspaceLease({
          workspaceKey: task.workspaceKey,
          leaseToken: input.workspaceLeaseToken,
          nodeId: node.nodeId,
          attemptId,
          childPid: input.childPid ?? null,
          reason: `Executing ${node.nodeKey} attempt ${String(nextAttemptNo)}.`,
        });
      }

      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: node.requirementVersion,
        nodeId: node.nodeId,
        round: node.round,
        attemptId,
        attemptNo: nextAttemptNo,
        leaseToken,
        candidateId: node.candidateId,
        eventType: "attempt_started",
        processingResult: "applied",
        payload: {
          nodeKey: node.nodeKey,
          role: node.role,
          executorKind: input.executorKind,
          executionMode: input.executionMode,
          inputVersion: node.inputVersion,
          leaseExpiresAt,
        },
        createdAt: nowIso,
      });

      return {
        started: true,
        attempt,
        node: updatedNode,
        task: updatedTask,
      };
    });
  }

  revokeAttemptLease(
    taskId: string,
    attemptId: string,
    reason: string,
    mode: "revoked" | "expired" = "revoked",
  ): ExecutionAttemptRecord {
    return this.store.runInTransaction(() => {
      const attempt = this.store.getAttempt(attemptId);
      if (attempt === null || attempt.taskId !== taskId) {
        throw new Error(`Attempt not found for task ${taskId}: ${attemptId}`);
      }
      const now = new Date().toISOString();
      const updated = this.store.updateAttempt({
        attemptId,
        leaseStatus: mode,
        status: attempt.status === "running" ? "superseded" : attempt.status,
        errorSummary: reason,
        finishedAt: attempt.finishedAt ?? now,
      });
      const node = this.store.getNode(attempt.nodeId);
      if (node !== null && node.activeAttemptId === attemptId) {
        this.store.updateNode({
          nodeId: node.nodeId,
          status: node.status === "running" ? "ready" : node.status,
          activeAttemptId: null,
          updatedAt: now,
        });
      }
      this.store.appendEvent({
        taskId,
        requirementVersion: attempt.requirementVersion,
        nodeId: attempt.nodeId,
        round: attempt.round,
        attemptId,
        attemptNo: attempt.attemptNo,
        leaseToken: attempt.leaseToken,
        eventType: "lease_released",
        processingResult: "applied",
        payload: { mode, reason },
        createdAt: now,
      });
      return updated;
    });
  }

  submitAttemptCompletion(input: SubmitCompletionInput): SubmitCompletionResult {
    return this.store.runInTransaction<SubmitCompletionResult>(
      () => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const existingByEventId = this.store.getEventByEventId(input.eventId);
        if (existingByEventId !== null) {
          return {
            accepted: false,
            processingResult: "deduplicated",
            failureCode: "duplicate_event_id",
            reason: `Event ID "${input.eventId}" was already processed (seq=${String(existingByEventId.seq)}, result=${existingByEventId.processingResult}); ignoring duplicate submission.`,
            event: existingByEventId,
            task: this.store.getTask(input.taskId),
            node: this.store.getNode(input.nodeId),
            attempt: this.store.getAttempt(input.attemptId),
            candidate: null,
            createdNextNodeIds: [],
          };
        }

        const task = this.store.getTask(input.taskId);
        if (task === null) {
          return {
            accepted: false,
            processingResult: "rejected_invalid_transition",
            failureCode: "invalid_state_transition",
            reason: `Task not found: ${input.taskId}`,
            event: null,
            task: null,
            node: null,
            attempt: null,
            candidate: null,
            createdNextNodeIds: [],
          };
        }

        const node = this.store.getNode(input.nodeId);
        const attempt = this.store.getAttempt(input.attemptId);

        const rejectAndLog = (
          processingResult: EventProcessingResult,
          failureCode: string,
          reason: string,
          eventType: "event_rejected" | "event_deduplicated" = "event_rejected",
        ): SubmitCompletionResult => {
          const ev = this.store.appendEvent({
            eventId: input.eventId,
            taskId: task.taskId,
            requirementVersion: input.requirementVersion,
            nodeId: input.nodeId,
            round: input.round,
            attemptId: input.attemptId,
            attemptNo: input.attemptNo,
            leaseToken: input.leaseToken,
            eventType,
            processingResult,
            rejectionReason: reason,
            payload: {
              outcome: input.outcome,
              failureCode,
            },
            createdAt: nowIso,
          });
          return {
            accepted: false,
            processingResult,
            failureCode,
            reason,
            event: ev,
            task,
            node,
            attempt,
            candidate: null,
            createdNextNodeIds: [],
          };
        };

        if (task.status === "cancelled" || node?.status === "cancelled") {
          return rejectAndLog(
            "rejected_cancelled",
            "task_cancelled",
            `Task ${task.taskId} (or node ${input.nodeId}) is cancelled; late completion event cannot revive or advance state.`,
          );
        }
        if (
          task.status === "cancelling" &&
          input.outcome !== "cancelled" &&
          input.outcome !== "unconfirmed_exit" &&
          input.outcome !== "unknown_outcome"
        ) {
          return rejectAndLog(
            "rejected_cancelled",
            "task_cancelled",
            `Task ${task.taskId} is cancelling; only confirmed cancellation or unconfirmed_exit outcomes are accepted.`,
          );
        }

        if (node === null || node.taskId !== task.taskId) {
          return rejectAndLog(
            "rejected_invalid_transition",
            "invalid_state_transition",
            `Execution node ${input.nodeId} does not exist on task ${task.taskId}.`,
          );
        }
        if (attempt === null || attempt.taskId !== task.taskId || attempt.nodeId !== node.nodeId) {
          return rejectAndLog(
            "rejected_invalid_transition",
            "invalid_state_transition",
            `Execution attempt ${input.attemptId} does not belong to node ${node.nodeId}.`,
          );
        }

        const businessDedupKey =
          input.businessCompletionKey ?? this.computeBusinessCompletionKey(input);

        const existingAppliedByBusiness = this.store.getAppliedEventByBusinessKey(
          task.taskId,
          businessDedupKey,
        );
        if (
          existingAppliedByBusiness !== null ||
          (attempt.completionFingerprint !== null &&
            attempt.completionFingerprint === businessDedupKey)
        ) {
          return rejectAndLog(
            "deduplicated",
            "duplicate_business_completion",
            `Business completion result (${businessDedupKey}) was already applied under event "${existingAppliedByBusiness?.eventId ?? "prior"}"; refusing duplicate downstream dispatch.`,
            "event_deduplicated",
          );
        }

        if (
          input.requirementVersion !== task.currentRequirementVersion ||
          node.requirementVersion !== task.currentRequirementVersion ||
          attempt.requirementVersion !== task.currentRequirementVersion
        ) {
          return rejectAndLog(
            "rejected_stale",
            "stale_requirement_version",
            `Stale requirement version: event=${String(input.requirementVersion)}, node=${String(node.requirementVersion)}, current=${String(task.currentRequirementVersion)}.`,
          );
        }
        const maxRoundForType = this.store
          .listNodes(task.taskId)
          .filter(
            (n) =>
              n.requirementVersion === task.currentRequirementVersion &&
              n.nodeType === node.nodeType,
          )
          .reduce((max, n) => Math.max(max, n.round), node.round);
        if (
          input.round !== node.round ||
          input.round !== attempt.round ||
          node.round < maxRoundForType
        ) {
          return rejectAndLog(
            "rejected_stale",
            "stale_round",
            `Stale round: event=${String(input.round)}, node=${String(node.round)}, latestRound=${String(maxRoundForType)}.`,
          );
        }
        if (
          input.attemptNo !== attempt.attemptNo ||
          input.attemptNo !== node.latestAttemptNo
        ) {
          return rejectAndLog(
            "rejected_stale",
            "stale_attempt",
            `Stale attempt: event attemptNo=${String(input.attemptNo)}/id=${input.attemptId}, latestAttemptNo=${String(node.latestAttemptNo)}.`,
          );
        }
        if (
          input.leaseToken !== attempt.leaseToken ||
          attempt.leaseStatus !== "active" ||
          Date.parse(attempt.leaseExpiresAt) <= nowMs
        ) {
          return rejectAndLog(
            "rejected_lease_invalid",
            "invalid_or_expired_lease",
            `Execution lease invalid, revoked, or expired (leaseStatus=${attempt.leaseStatus}, expiresAt=${attempt.leaseExpiresAt}).`,
          );
        }
        if (node.activeAttemptId !== attempt.attemptId) {
          return rejectAndLog(
            "rejected_stale",
            "stale_attempt",
            `Attempt ${attempt.attemptId} is no longer the active attempt on node ${node.nodeId} (activeAttemptId=${String(node.activeAttemptId)}).`,
          );
        }

        const workspaceLease = this.store.getWorkspaceLease(task.workspaceKey);
        if (
          input.workspaceLeaseToken != null ||
          (workspaceLease?.taskId === task.taskId && workspaceLease.attemptId === attempt.attemptId)
        ) {
          if (
            workspaceLease === null ||
            workspaceLease.status !== "active" ||
            workspaceLease.holderPid !== process.pid ||
            workspaceLease.taskId !== task.taskId ||
            workspaceLease.attemptId !== attempt.attemptId ||
            workspaceLease.leaseToken !== input.workspaceLeaseToken
          ) {
            return rejectAndLog(
              "rejected_lease_invalid",
              "writer_lease_busy",
              "Attempt completion requires the current workspace lease holder.",
            );
          }
        }

        const targetNodeStatus: NodeStatus =
          input.outcome === "completed"
            ? "completed"
            : input.outcome === "unconfirmed_exit" || input.outcome === "unknown_outcome"
              ? "needs_inspection"
              : input.outcome === "blocked"
                ? "blocked"
                : input.outcome === "cancelled"
                  ? "cancelled"
                  : "failed";
        if (
          !canTransitionAttempt(attempt.status, input.outcome) ||
          !canTransitionNode(node.status, targetNodeStatus)
        ) {
          return rejectAndLog(
            "rejected_invalid_transition",
            "invalid_state_transition",
            `Illegal state transition: attempt ${attempt.status}->${input.outcome}, node ${node.status}->${targetNodeStatus}.`,
          );
        }

        const taskEvidenceDir = this.resolveTaskEvidenceDir(task);
        const isExternalAttempt = attempt.executionMode !== "programmatic";
        const isDiagnosticBlockedDispatch =
          node.nodeType === "develop" &&
          input.outcome === "blocked" &&
          input.allowDiagnosticDispatchOnBlocked === true;

        // P1-5 / P1-C: Strictly validate artifact sealing and process exit confirmation BEFORE any state mutation.
        if (input.outcome === "completed") {
          if (input.artifactSealed === false) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "unsealed_attempt_artifact",
              `Cannot accept outcome=completed for node ${node.nodeKey} when artifactSealed=false; unsealed artifacts cannot seal candidates or dispatch successors.`,
            );
          }
          if (input.telemetry?.exitConfirmed === false) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "exit_unconfirmed",
              `Cannot accept outcome=completed for node ${node.nodeKey} when telemetry.exitConfirmed=false.`,
            );
          }
          if (isExternalAttempt && input.telemetry?.exitConfirmed !== true) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "unknown_process_state",
              `External execution attempt ${attempt.attemptId} (${attempt.executionMode}) cannot complete with unknown process exit status (telemetry.exitConfirmed must be true).`,
            );
          }
        } else if (isDiagnosticBlockedDispatch) {
          if (input.artifactSealed !== true) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "unsealed_attempt_artifact",
              `Cannot seal candidate or dispatch diagnostic review for blocked node ${node.nodeKey} unless artifactSealed=true (got ${String(input.artifactSealed)}).`,
            );
          }
          if (input.telemetry?.exitConfirmed === false) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "exit_unconfirmed",
              `Cannot seal candidate or dispatch diagnostic review for blocked node ${node.nodeKey} when telemetry.exitConfirmed=false.`,
            );
          }
          if (isExternalAttempt && input.telemetry?.exitConfirmed !== true) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "unknown_process_state",
              `External blocked attempt ${attempt.attemptId} (${attempt.executionMode}) cannot seal candidate or dispatch diagnostic review with unknown process exit status (telemetry.exitConfirmed must be true).`,
            );
          }
        } else if (
          input.outcome === "cancelled" &&
          isExternalAttempt &&
          input.telemetry?.exitConfirmed === false
        ) {
          return rejectAndLog(
            "rejected_evidence_invalid",
            "exit_unconfirmed",
            `Cannot finalize cancelled outcome for external attempt ${attempt.attemptId} when telemetry.exitConfirmed=false; report unconfirmed_exit instead.`,
          );
        }

        const evidenceInputs = input.evidences ?? [];
        const shouldVerifyEvidence = input.outcome === "completed" || isDiagnosticBlockedDispatch;

        if (shouldVerifyEvidence) {
          if (evidenceInputs.length === 0) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "evidence_missing",
              `Completion of node ${node.nodeKey} requires at least one verified evidence artifact.`,
            );
          }
          for (const evInput of evidenceInputs) {
            const evReqVer = evInput.requirementVersion ?? input.requirementVersion;
            if (evReqVer !== node.requirementVersion) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_version_mismatch",
                `Evidence ${evInput.evidenceType} targets requirement v${String(evReqVer)}, expected v${String(node.requirementVersion)}.`,
              );
            }
            const diskCheck = this.verifyEvidenceFileOnDisk(
              "pending",
              evInput.evidenceType,
              evInput.filePath,
              evInput.contentSha256,
              taskEvidenceDir,
            );
            if (!diskCheck.valid) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                diskCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
                diskCheck.reason,
              );
            }
          }
        }

        const reqVersionRecordForCheck = this.store.getRequirementVersion(
          task.taskId,
          node.requirementVersion,
        );
        let v02bExpectedReworkHandoff: V02BMinimalFailureHandoff | null = null;
        let v02bValidatedVerification: {
          readonly report: V02BVerificationReport;
          readonly handoff: V02BMinimalFailureHandoff | null;
        } | null = null;

        // P1-1 / P1-C: Strictly validate ACTUAL evidence file contents on disk (never trust caller summary/metadata alone).
        if (input.outcome === "completed") {
          if (node.nodeType === "design") {
            if (
              input.frozenDesign === undefined ||
              input.frozenDesign.requirementSummary.trim().length === 0 ||
              input.frozenDesign.acceptanceCriteria.length === 0
            ) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "missing_acceptance_criteria",
                "Design node completion requires non-empty frozen requirementSummary and acceptanceCriteria.",
              );
            }
            const designEv = evidenceInputs.find(
              (e) =>
                e.evidenceType === "design_report" &&
                e.filePath === input.frozenDesign!.sourceReportPath,
            );
            if (designEv === undefined) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                `Design node completion requires design_report evidence matching sourceReportPath (${input.frozenDesign.sourceReportPath}).`,
              );
            }
            const parsedDesign = readEvidenceJsonRecordSync(taskEvidenceDir, designEv.filePath);
            if (!parsedDesign.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                parsedDesign.failureCode,
                parsedDesign.reason,
              );
            }
            const designContentCheck = validateDesignReportContent(
              parsedDesign.record,
              input.frozenDesign,
            );
            if (!designContentCheck.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                designContentCheck.failureCode,
                designContentCheck.reason,
              );
            }
            if (isFourRoleV02BWorkflow(task.workflowMode)) {
              const strictDesignCheck = validateV02BDesignReportContent(parsedDesign.record, {
                taskId: task.taskId,
                requirementVersion: node.requirementVersion,
                baselineRef: task.baselineRef,
                rawRequirement: reqVersionRecordForCheck?.rawRequirement ?? "",
                requirementSummary: input.frozenDesign.requirementSummary,
                acceptanceCriteria: input.frozenDesign.acceptanceCriteria,
                sourceDesignId: input.frozenDesign.sourceDesignId,
              });
              if (!strictDesignCheck.ok) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  strictDesignCheck.failureCode,
                  strictDesignCheck.reason,
                );
              }
            }
          } else if (node.nodeType === "develop") {
            if (input.sealedCandidate === undefined) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                "Develop node completion requires a sealedCandidate payload.",
              );
            }
            const diffCheck = this.verifyEvidenceFileOnDisk(
              "candidate-diff",
              "candidate_diff",
              input.sealedCandidate.diffPath,
              input.sealedCandidate.diffSha256,
              taskEvidenceDir,
            );
            if (!diffCheck.valid) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                diffCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
                diffCheck.reason,
              );
            }
            const devRepEv = evidenceInputs.find(
              (e) =>
                e.evidenceType === "developer_report" &&
                e.filePath === input.sealedCandidate!.reportPath,
            );
            if (devRepEv === undefined) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                `Develop node completion requires developer_report evidence matching reportPath (${input.sealedCandidate.reportPath}).`,
              );
            }
            const parsedDev = readEvidenceJsonRecordSync(taskEvidenceDir, devRepEv.filePath);
            if (!parsedDev.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                parsedDev.failureCode,
                parsedDev.reason,
              );
            }
            const devContentCheck = validateDeveloperReportContent(
              parsedDev.record,
              input.sealedCandidate,
              reqVersionRecordForCheck,
              true,
            );
            if (!devContentCheck.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                devContentCheck.failureCode,
                devContentCheck.reason,
              );
            }
            if (isFourRoleV02BWorkflow(task.workflowMode)) {
              if (node.round > 1) {
                const reworkRes = this.resolveV02BReworkHandoff(task.taskId, node);
                if (!reworkRes.ok) {
                  return rejectAndLog(
                    "rejected_evidence_invalid",
                    reworkRes.failureCode,
                    reworkRes.reason,
                  );
                }
                v02bExpectedReworkHandoff = reworkRes.handoff;
              }
              if (
                reqVersionRecordForCheck === null ||
                reqVersionRecordForCheck.sourceDesignId === null
              ) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "evidence_version_mismatch",
                  "V02-B developer report cannot be validated without a frozen sourceDesignId.",
                );
              }
              const strictDevCheck = validateV02BDeveloperReportContent(parsedDev.record, {
                taskId: task.taskId,
                requirementVersion: node.requirementVersion,
                round: node.round,
                baselineRef: task.baselineRef,
                frozenDesignId: reqVersionRecordForCheck.sourceDesignId,
                sourceRunId: input.sealedCandidate.sourceRunId,
                diffPath: input.sealedCandidate.diffPath,
                diffSha256: input.sealedCandidate.diffSha256,
                snapshotSha256: input.sealedCandidate.snapshotSha256,
                changedFiles: input.sealedCandidate.changedFiles,
                expectedReworkHandoff: v02bExpectedReworkHandoff,
              });
              if (!strictDevCheck.ok) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  strictDevCheck.failureCode,
                  strictDevCheck.reason,
                );
              }
            }
          } else if (node.nodeType === "test_plan") {
            if (
              input.testPlan === undefined ||
              input.testPlan.verificationPlanVersion.trim().length === 0
            ) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_version_mismatch",
                "Test plan node completion requires a non-empty verificationPlanVersion.",
              );
            }
            const tpEvs = evidenceInputs.filter((e) => e.evidenceType === "test_plan");
            if (tpEvs.length === 0 || (isFourRoleV02BWorkflow(task.workflowMode) && tpEvs.length !== 1)) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                "Test plan node completion requires a test_plan evidence artifact.",
              );
            }
            const tpEv = tpEvs[0]!;
            const parsedTp = readEvidenceJsonRecordSync(taskEvidenceDir, tpEv.filePath);
            if (!parsedTp.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                parsedTp.failureCode,
                parsedTp.reason,
              );
            }
            const rawPlanVer = parsedTp.record["verificationPlanVersion"];
            if (
              typeof rawPlanVer === "string" &&
              rawPlanVer !== input.testPlan.verificationPlanVersion
            ) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_version_mismatch",
                `Test plan artifact verificationPlanVersion (${rawPlanVer}) does not match submitted plan (${input.testPlan.verificationPlanVersion}).`,
              );
            }
            if (isFourRoleV02BWorkflow(task.workflowMode)) {
              if (
                reqVersionRecordForCheck === null ||
                reqVersionRecordForCheck.status !== "frozen" ||
                reqVersionRecordForCheck.requirementDigest === null
              ) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "evidence_version_mismatch",
                  "V02-B test plan requires a frozen requirement digest.",
                );
              }
              const casesEvs = evidenceInputs.filter((e) => e.evidenceType === "independent_cases");
              if (casesEvs.length !== 1) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "evidence_missing",
                  "V02-B test plan completion requires exactly one independent_cases evidence artifact.",
                );
              }
              const casesEv = casesEvs[0]!;
              const strictPlanCheck = validateV02BSealedTestPlanContent(parsedTp.record, {
                taskId: task.taskId,
                requirementVersion: node.requirementVersion,
                requirementDigest: reqVersionRecordForCheck.requirementDigest,
                baselineRef: task.baselineRef,
                expectedPlanVersion: input.testPlan.verificationPlanVersion,
                expectedCriteriaIds: reqVersionRecordForCheck.acceptanceCriteria.map((item) => item.id.trim()),
              });
              if (!strictPlanCheck.ok || strictPlanCheck.plan === undefined) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  strictPlanCheck.ok ? "candidate_evidence_mismatch" : strictPlanCheck.failureCode,
                  strictPlanCheck.ok ? "Sealed test plan validation returned no plan." : strictPlanCheck.reason,
                );
              }
              const sealedPlan = strictPlanCheck.plan;
              if (
                tpEv.verificationPlanVersion !== sealedPlan.verificationPlanVersion ||
                casesEv.verificationPlanVersion !== sealedPlan.verificationPlanVersion ||
                casesEv.filePath !== sealedPlan.casesScriptPath ||
                casesEv.contentSha256 !== sealedPlan.casesSha256
              ) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "candidate_evidence_mismatch",
                  "V02-B test plan/independent_cases evidence is not bound to the sealed plan version and hashes.",
                );
              }
            }
          } else if (node.nodeType === "verify") {
            const vo = input.verificationOutcome;
            if (vo === undefined) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                "Verify node completion requires verificationOutcome binding candidate & plan version.",
              );
            }
            if (
              node.candidateId !== vo.candidateId ||
              node.candidateDigest !== vo.candidateDigest
            ) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "candidate_digest_mismatch",
                `Verify outcome candidate (${vo.candidateId}/${vo.candidateDigest.slice(0, 12)}) does not match node binding (${String(node.candidateId)}/${String(node.candidateDigest?.slice(0, 12))}).`,
              );
            }
            if (node.verificationPlanVersion !== vo.verificationPlanVersion) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_version_mismatch",
                `Verify outcome plan version (${vo.verificationPlanVersion}) does not match node binding (${String(node.verificationPlanVersion)}).`,
              );
            }
            const upstreamCheck = this.verifyCandidateUpstreamEvidenceIntegrity(task.taskId, vo.candidateId);
            if (!upstreamCheck.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                upstreamCheck.failureCode,
                upstreamCheck.reason,
              );
            }
            const verifyCand = this.store.getCandidate(vo.candidateId);
            if (verifyCand === null) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "candidate_digest_mismatch",
                `Candidate ${vo.candidateId} not found.`,
              );
            }
            const verEvs = evidenceInputs.filter((e) => e.evidenceType === "verification_report");
            if (verEvs.length === 0 || (isFourRoleV02BWorkflow(task.workflowMode) && verEvs.length !== 1)) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                "Verify node completion requires a verification_report evidence artifact.",
              );
            }
            const verEv = verEvs[0]!;
            const parsedVer = readEvidenceJsonRecordSync(taskEvidenceDir, verEv.filePath);
            if (!parsedVer.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                parsedVer.failureCode,
                parsedVer.reason,
              );
            }
            if (isFourRoleV02BWorkflow(task.workflowMode)) {
              if (
                verEv.candidateId !== verifyCand.candidateId ||
                verEv.candidateDigest !== verifyCand.candidateDigest ||
                verEv.requirementVersion !== node.requirementVersion ||
                verEv.verificationPlanVersion !== node.verificationPlanVersion
              ) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "candidate_evidence_mismatch",
                  "V02-B verification evidence input is not explicitly bound to the candidate, requirement, and plan version.",
                );
              }
              const planRes = this.getV02BValidatedPlan(
                task.taskId,
                node.requirementVersion,
                node.verificationPlanVersion,
              );
              if (!planRes.ok) {
                return rejectAndLog("rejected_evidence_invalid", planRes.failureCode, planRes.reason);
              }
              const strictVerCheck = validateV02BVerificationReportContent(parsedVer.record, {
                taskId: task.taskId,
                candidate: verifyCand,
                plan: planRes.plan,
                expectedReqVersion: node.requirementVersion,
                expectedNodeId: node.nodeId,
                expectedAttemptId: attempt.attemptId,
                expectedReportPath: verEv.filePath,
                expectedTestPlanPath: planRes.testPlanEvidence.filePath,
                expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
                expectedPassed: vo.passed,
              });
              if (!strictVerCheck.ok || strictVerCheck.report === undefined) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  strictVerCheck.ok ? "candidate_evidence_mismatch" : strictVerCheck.failureCode,
                  strictVerCheck.ok ? "Strict verification validation returned no report." : strictVerCheck.reason,
                );
              }
              v02bValidatedVerification = {
                report: strictVerCheck.report,
                handoff: strictVerCheck.handoff ?? null,
              };
            } else {
              const verContentCheck = validateVerificationReportContent(parsedVer.record, {
                candidate: verifyCand,
                expectedPlanVersion: node.verificationPlanVersion,
                expectedReqVersion: node.requirementVersion,
                claimedPassed: vo.passed,
                requireNonZeroTests: false,
              });
              if (!verContentCheck.ok) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  verContentCheck.failureCode,
                  verContentCheck.reason,
                );
              }
            }
          } else if (node.nodeType === "review") {
            const ro = input.reviewOutcome;
            if (ro === undefined) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                "Review node completion requires reviewOutcome binding candidate digest.",
              );
            }
            if (
              node.candidateId !== ro.candidateId ||
              node.candidateDigest !== ro.candidateDigest
            ) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "candidate_digest_mismatch",
                `Review outcome candidate (${ro.candidateId}/${ro.candidateDigest.slice(0, 12)}) does not match node binding (${String(node.candidateId)}/${String(node.candidateDigest?.slice(0, 12))}).`,
              );
            }
            if (
              ro.verificationPlanVersion !== undefined &&
              node.verificationPlanVersion !== null &&
              ro.verificationPlanVersion !== node.verificationPlanVersion
            ) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_version_mismatch",
                `Review outcome plan version (${ro.verificationPlanVersion}) does not match node binding (${node.verificationPlanVersion}).`,
              );
            }
            const upstreamCheck = this.verifyCandidateUpstreamEvidenceIntegrity(task.taskId, ro.candidateId);
            if (!upstreamCheck.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                upstreamCheck.failureCode,
                upstreamCheck.reason,
              );
            }
            const reviewCand = this.store.getCandidate(ro.candidateId);
            if (reviewCand === null) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "candidate_digest_mismatch",
                `Candidate ${ro.candidateId} not found.`,
              );
            }
            const revEvs = evidenceInputs.filter((e) => e.evidenceType === "review_report");
            if (revEvs.length === 0 || (isFourRoleV02BWorkflow(task.workflowMode) && revEvs.length !== 1)) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                "evidence_missing",
                "Review node completion requires a review_report evidence artifact on disk.",
              );
            }
            const revEv = revEvs[0]!;
            const parsedRev = readEvidenceJsonRecordSync(taskEvidenceDir, revEv.filePath);
            if (!parsedRev.ok) {
              return rejectAndLog(
                "rejected_evidence_invalid",
                parsedRev.failureCode,
                parsedRev.reason,
              );
            }
            if (isFourRoleV02BWorkflow(task.workflowMode)) {
              if (
                reqVersionRecordForCheck === null ||
                reqVersionRecordForCheck.status !== "frozen" ||
                reqVersionRecordForCheck.sourceDesignId === null ||
                node.verificationPlanVersion === null ||
                revEv.candidateId !== reviewCand.candidateId ||
                revEv.candidateDigest !== reviewCand.candidateDigest ||
                revEv.requirementVersion !== node.requirementVersion ||
                revEv.verificationPlanVersion !== node.verificationPlanVersion
              ) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "candidate_evidence_mismatch",
                  "V02-B review evidence input is not explicitly bound to the candidate, frozen requirement, and plan version.",
                );
              }
              const planRes = this.getV02BValidatedPlan(
                task.taskId,
                node.requirementVersion,
                node.verificationPlanVersion,
              );
              if (!planRes.ok) {
                return rejectAndLog("rejected_evidence_invalid", planRes.failureCode, planRes.reason);
              }
              const bundle = this.getV02BValidatedCandidateBundle(task.taskId, reviewCand);
              if (!bundle.ok) {
                return rejectAndLog("rejected_evidence_invalid", bundle.failureCode, bundle.reason);
              }
              const verifyNode = this.store
                .listNodes(task.taskId)
                .find(
                  (n) =>
                    n.nodeType === "verify" &&
                    n.status === "completed" &&
                    n.candidateId === reviewCand.candidateId &&
                    n.candidateDigest === reviewCand.candidateDigest &&
                    n.requirementVersion === node.requirementVersion &&
                    n.round === node.round &&
                    n.verificationPlanVersion === node.verificationPlanVersion,
                );
              if (verifyNode === undefined) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "candidate_not_authorized",
                  `Review node ${node.nodeId} has no matching completed verify node for ${reviewCand.candidateId}.`,
                );
              }
              const verifyAttempt = this.getV02BCompletedAttempt(task.taskId, verifyNode);
              if (!verifyAttempt.ok) {
                return rejectAndLog("rejected_evidence_invalid", verifyAttempt.failureCode, verifyAttempt.reason);
              }
              const boundVerifyEvs = this.store
                .listEvidences(task.taskId)
                .filter(
                  (ev) =>
                    ev.valid &&
                    ev.evidenceType === "verification_report" &&
                    ev.nodeId === verifyNode.nodeId &&
                    ev.attemptId === verifyAttempt.attempt.attemptId &&
                    ev.candidateId === reviewCand.candidateId &&
                    ev.candidateDigest === reviewCand.candidateDigest &&
                    ev.requirementVersion === node.requirementVersion &&
                    ev.verificationPlanVersion === node.verificationPlanVersion,
                );
              if (boundVerifyEvs.length !== 1) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  "candidate_not_authorized",
                  `Review approval for ${reviewCand.candidateId} lacks exactly one execution-bound verification report.`,
                );
              }
              const parsedBoundVerify = readEvidenceJsonRecordSync(taskEvidenceDir, boundVerifyEvs[0]!.filePath);
              if (!parsedBoundVerify.ok) {
                return rejectAndLog("rejected_evidence_invalid", parsedBoundVerify.failureCode, parsedBoundVerify.reason);
              }
              const boundVerifyCheck = validateV02BVerificationReportContent(parsedBoundVerify.record, {
                taskId: task.taskId,
                candidate: reviewCand,
                plan: planRes.plan,
                expectedReqVersion: node.requirementVersion,
                expectedNodeId: verifyNode.nodeId,
                expectedAttemptId: verifyAttempt.attempt.attemptId,
                expectedReportPath: boundVerifyEvs[0]!.filePath,
                expectedTestPlanPath: planRes.testPlanEvidence.filePath,
                expectedTestPlanSha256: planRes.testPlanEvidence.contentSha256,
                expectedPassed: true,
              });
              if (!boundVerifyCheck.ok || boundVerifyCheck.passed !== true) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  boundVerifyCheck.ok ? "candidate_not_authorized" : boundVerifyCheck.failureCode,
                  boundVerifyCheck.ok ? "Bound verification is not passing." : boundVerifyCheck.reason,
                );
              }
              const persistedIndependence = this.getV02BPersistedIndependence(
                task,
                bundle.developAttempt,
                attempt,
              );
              if (!persistedIndependence.ok) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  persistedIndependence.failureCode,
                  persistedIndependence.reason,
                );
              }
              const strictReviewCheck = validateV02BReviewReportContent(parsedRev.record, {
                taskId: task.taskId,
                candidate: reviewCand,
                frozenReq: reqVersionRecordForCheck,
                expectedPlanVersion: planRes.plan.verificationPlanVersion,
                expectedNodeId: node.nodeId,
                expectedAttemptId: attempt.attemptId,
                expectedReportPath: revEv.filePath,
                expectedVerificationReportPath: boundVerifyEvs[0]!.filePath,
                expectedDeveloperSessionId: bundle.developerSessionId,
                expectedTesterSessionId: planRes.plan.testerSessionId,
                expectedIndependencePolicy: persistedIndependence.policy,
                actualIndependenceFacts: persistedIndependence.facts,
                claimedDeliveryEligible: ro.deliveryEligible,
              });
              if (!strictReviewCheck.ok || strictReviewCheck.deliveryEligible !== ro.deliveryEligible) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  strictReviewCheck.ok ? "candidate_evidence_mismatch" : strictReviewCheck.failureCode,
                  strictReviewCheck.ok
                    ? "Review outcome deliveryEligible contradicts the strict report on disk."
                    : strictReviewCheck.reason,
                );
              }
            } else {
              const revContentCheck = validateReviewReportContent(parsedRev.record, {
                candidate: reviewCand,
                frozenReq: reqVersionRecordForCheck,
                expectedPlanVersion: node.verificationPlanVersion,
                claimedDeliveryEligible: ro.deliveryEligible,
                requirePlanVersionMatch: false,
              });
              if (!revContentCheck.ok) {
                return rejectAndLog(
                  "rejected_evidence_invalid",
                  revContentCheck.failureCode,
                  revContentCheck.reason,
                );
              }
            }
          }
        } else if (isDiagnosticBlockedDispatch) {
          if (input.sealedCandidate === undefined) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "evidence_missing",
              "Diagnostic blocked develop dispatch requires a sealedCandidate payload.",
            );
          }
          const diffCheck = this.verifyEvidenceFileOnDisk(
            "candidate-diff",
            "candidate_diff",
            input.sealedCandidate.diffPath,
            input.sealedCandidate.diffSha256,
            taskEvidenceDir,
          );
          if (!diffCheck.valid) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              diffCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
              diffCheck.reason,
            );
          }
          const devRepEv = evidenceInputs.find(
            (e) =>
              e.evidenceType === "developer_report" &&
              e.filePath === input.sealedCandidate!.reportPath,
          );
          if (devRepEv === undefined) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              "evidence_missing",
              `Diagnostic blocked develop dispatch requires developer_report evidence matching reportPath (${input.sealedCandidate.reportPath}).`,
            );
          }
          const parsedDev = readEvidenceJsonRecordSync(taskEvidenceDir, devRepEv.filePath);
          if (!parsedDev.ok) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              parsedDev.failureCode,
              parsedDev.reason,
            );
          }
          const devContentCheck = validateDeveloperReportContent(
            parsedDev.record,
            input.sealedCandidate,
            reqVersionRecordForCheck,
            false,
          );
          if (!devContentCheck.ok) {
            return rejectAndLog(
              "rejected_evidence_invalid",
              devContentCheck.failureCode,
              devContentCheck.reason,
            );
          }
        }

        const isUnconfirmedOutcome =
          input.outcome === "unconfirmed_exit" || input.outcome === "unknown_outcome";
        const nextLeaseStatus = isUnconfirmedOutcome ? "unconfirmed_exit" : "released";
        const artifactSealed =
          input.outcome === "completed"
            ? true
            : (input.artifactSealed ?? false);

        const updatedAttempt = this.store.updateAttempt({
          attemptId: attempt.attemptId,
          status: input.outcome,
          leaseStatus: nextLeaseStatus,
          completionFingerprint: businessDedupKey,
          ...(input.telemetry?.cliVersion !== undefined
            ? { cliVersion: input.telemetry.cliVersion }
            : {}),
          ...(input.telemetry?.requestedModel !== undefined
            ? { requestedModel: input.telemetry.requestedModel }
            : {}),
          ...(input.telemetry?.returnedModel !== undefined
            ? { returnedModel: input.telemetry.returnedModel }
            : {}),
          ...(input.telemetry?.verifiedUpstreamModel !== undefined
            ? { verifiedUpstreamModel: input.telemetry.verifiedUpstreamModel }
            : {}),
          ...(input.telemetry?.modelVerificationStatus !== undefined
            ? { modelVerificationStatus: input.telemetry.modelVerificationStatus }
            : {}),
          ...(input.telemetry?.usageSource !== undefined
            ? { usageSource: input.telemetry.usageSource }
            : {}),
          ...(input.telemetry?.billingMode !== undefined
            ? { billingMode: input.telemetry.billingMode }
            : {}),
          ...(input.telemetry?.cliLaunchCount !== undefined
            ? { cliLaunchCount: input.telemetry.cliLaunchCount }
            : {}),
          ...(input.telemetry?.totalTokens !== undefined
            ? { totalTokens: input.telemetry.totalTokens }
            : {}),
          ...(input.telemetry?.costUsd !== undefined ? { costUsd: input.telemetry.costUsd } : {}),
          ...(input.telemetry?.exitConfirmed !== undefined
            ? { exitConfirmed: input.telemetry.exitConfirmed }
            : {}),
          ...(input.telemetry?.artifactRefs !== undefined
            ? { artifactRefs: input.telemetry.artifactRefs }
            : {}),
          artifactSealed,
          failureCode: input.failureCode ?? null,
          errorSummary: input.errorSummary ?? null,
          finishedAt: nowIso,
        });

        if (isUnconfirmedOutcome) {
          this.store.forceMarkWorkspaceLeaseBlocked(
            task.workspaceKey,
            input.errorSummary ??
              `Attempt ${attempt.attemptId} ended with ${input.outcome}; workspace lease blocked until manual inspection.`,
          );
        }

        let frozenReqRecord = this.store.getRequirementVersion(task.taskId, node.requirementVersion);
        if (node.nodeType === "design" && input.outcome === "completed" && input.frozenDesign !== undefined) {
          const reqDigest = computeRequirementDigest(
            input.frozenDesign.requirementSummary,
            input.frozenDesign.acceptanceCriteria,
          );
          frozenReqRecord = this.store.updateRequirementVersion({
            taskId: task.taskId,
            version: node.requirementVersion,
            status: "frozen",
            frozenRequirementSummary: input.frozenDesign.requirementSummary,
            acceptanceCriteria: input.frozenDesign.acceptanceCriteria,
            requirementDigest: reqDigest,
            sourceDesignId: input.frozenDesign.sourceDesignId,
            sourceReportPath: input.frozenDesign.sourceReportPath,
            frozenAt: nowIso,
          });
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            attemptId: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            eventType: "requirement_frozen",
            processingResult: "applied",
            payload: {
              version: node.requirementVersion,
              requirementDigest: reqDigest,
              criterionCount: input.frozenDesign.acceptanceCriteria.length,
              sourceDesignId: input.frozenDesign.sourceDesignId,
            },
            createdAt: nowIso,
          });
        } else if (
          node.nodeType === "design" &&
          input.failureCode === "design_needs_clarification"
        ) {
          this.store.updateRequirementVersion({
            taskId: task.taskId,
            version: node.requirementVersion,
            status: "needs_clarification",
          });
        }

        let createdCandidate: CandidateRecord | null = null;
        const canSealCandidate =
          node.nodeType === "develop" &&
          input.sealedCandidate !== undefined &&
          artifactSealed === true &&
          input.telemetry?.exitConfirmed !== false &&
          (!isExternalAttempt || input.telemetry?.exitConfirmed === true) &&
          (input.outcome === "completed" || isDiagnosticBlockedDispatch);

        if (canSealCandidate && input.sealedCandidate !== undefined) {
          const sc = input.sealedCandidate;
          const candidateId = sc.candidateId ?? makeId("cand");
          const computedDigest =
            sc.candidateDigest ??
            computeCandidateDigest({
              developerRunId: sc.sourceRunId,
              allowedPaths: sc.allowedPaths ?? ["src/tags.mjs"],
              diffText: sc.diffText ?? sc.diffSha256,
              ...(frozenReqRecord?.frozenRequirementSummary !== null &&
              frozenReqRecord?.frozenRequirementSummary !== undefined
                ? { requirementSummary: frozenReqRecord.frozenRequirementSummary }
                : {}),
              ...(frozenReqRecord !== null && frozenReqRecord.acceptanceCriteria.length > 0
                ? { acceptanceCriteria: frozenReqRecord.acceptanceCriteria }
                : {}),
            });
          createdCandidate = this.store.insertCandidate({
            candidateId,
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            round: node.round,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            sourceRunId: sc.sourceRunId,
            candidateDigest: computedDigest,
            candidateDigestVersion: sc.candidateDigestVersion ?? CURRENT_CANDIDATE_DIGEST_VERSION,
            diffSha256: sc.diffSha256,
            snapshotSha256: sc.snapshotSha256,
            changedFiles: sc.changedFiles,
            diffPath: sc.diffPath,
            reportPath: sc.reportPath,
            status: "sealed",
            createdAt: nowIso,
            sealedAt: nowIso,
          });
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            attemptId: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            candidateId: createdCandidate.candidateId,
            eventType: "candidate_sealed",
            processingResult: "applied",
            payload: {
              candidateId: createdCandidate.candidateId,
              candidateDigest: createdCandidate.candidateDigest,
              candidateDigestVersion: createdCandidate.candidateDigestVersion,
              diffSha256: createdCandidate.diffSha256,
              snapshotSha256: createdCandidate.snapshotSha256,
              sourceRunId: createdCandidate.sourceRunId,
            },
            createdAt: nowIso,
          });
        }

        const effectiveCandidateId =
          createdCandidate?.candidateId ??
          input.verificationOutcome?.candidateId ??
          input.reviewOutcome?.candidateId ??
          node.candidateId;
        const effectiveCandidateDigest =
          createdCandidate?.candidateDigest ??
          input.verificationOutcome?.candidateDigest ??
          input.reviewOutcome?.candidateDigest ??
          node.candidateDigest;
        const effectivePlanVersion =
          input.testPlan?.verificationPlanVersion ??
          input.verificationOutcome?.verificationPlanVersion ??
          input.reviewOutcome?.verificationPlanVersion ??
          input.verificationPlanVersion ??
          node.verificationPlanVersion;

        for (const evInput of evidenceInputs) {
          const evidenceId = makeId("ev");
          this.store.insertEvidence({
            evidenceId,
            taskId: task.taskId,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            candidateId: evInput.candidateId !== undefined ? evInput.candidateId : effectiveCandidateId,
            candidateDigest:
              evInput.candidateDigest !== undefined
                ? evInput.candidateDigest
                : effectiveCandidateDigest,
            requirementVersion: evInput.requirementVersion ?? node.requirementVersion,
            verificationPlanVersion:
              evInput.verificationPlanVersion !== undefined
                ? evInput.verificationPlanVersion
                : effectivePlanVersion,
            evidenceType: evInput.evidenceType,
            contentSha256: evInput.contentSha256,
            filePath: evInput.filePath,
            summary: evInput.summary ?? {},
            valid: true,
            createdAt: nowIso,
          });
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            attemptId: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            candidateId: effectiveCandidateId,
            eventType: "evidence_recorded",
            processingResult: "applied",
            payload: {
              evidenceId,
              evidenceType: evInput.evidenceType,
              filePath: evInput.filePath,
              contentSha256: evInput.contentSha256,
              candidateDigest: effectiveCandidateDigest,
              verificationPlanVersion: effectivePlanVersion,
            },
            createdAt: nowIso,
          });
        }

        const updatedNode = this.store.updateNode({
          nodeId: node.nodeId,
          status: targetNodeStatus,
          activeAttemptId: null,
          candidateId: effectiveCandidateId,
          candidateDigest: effectiveCandidateDigest,
          verificationPlanVersion: effectivePlanVersion,
          resultSummary: input.resultSummary ?? null,
          failureCode: input.failureCode ?? null,
          updatedAt: nowIso,
        });

        const completionEvent = this.store.appendEvent({
          eventId: input.eventId,
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          attemptId: attempt.attemptId,
          attemptNo: attempt.attemptNo,
          leaseToken: attempt.leaseToken,
          candidateId: effectiveCandidateId,
          eventType: input.outcome === "completed" ? "attempt_completed" : "attempt_failed",
          businessDedupKey,
          processingResult: "applied",
          payload: {
            nodeKey: node.nodeKey,
            nodeType: node.nodeType,
            outcome: input.outcome,
            failureCode: input.failureCode ?? null,
            artifactSealed,
            candidateId: effectiveCandidateId,
            candidateDigest: effectiveCandidateDigest,
            verificationPlanVersion: effectivePlanVersion,
          },
          createdAt: nowIso,
        });

        const createdNextNodeIds: string[] = [];
        let nextTaskStatus: TaskStatus = task.status;
        let nextTaskReason: string | null = task.statusReason;
        let nextTaskFailureCode: string | null = task.failureCode;

        if (input.outcome === "completed") {
          if (node.nodeType === "design" && frozenReqRecord !== null) {
            const reqInputVer = `req:v${String(node.requirementVersion)}:${frozenReqRecord.requirementDigest ?? "none"}`;
            if (isFanInWorkflowMode(task.workflowMode)) {
              const tpDedup = `test_plan:req-v${String(node.requirementVersion)}:r1`;
              const tpExisted = this.store.getNodeByDispatchDedupKey(task.taskId, tpDedup) !== null;
              const tpNode = this.createNodeInternal({
                taskId: task.taskId,
                nodeKey: tpDedup,
                nodeType: "test_plan",
                role: "tester",
                requirementVersion: node.requirementVersion,
                round: 1,
                status: "ready",
                inputVersion: reqInputVer,
                dispatchDedupKey: tpDedup,
                dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "requirement" }],
                createdAt: nowIso,
              });
              if (!tpExisted) {
                createdNextNodeIds.push(tpNode.nodeId);
              }

              const devDedup = `develop:req-v${String(node.requirementVersion)}:r1`;
              const devExisted = this.store.getNodeByDispatchDedupKey(task.taskId, devDedup) !== null;
              const devNode = this.createNodeInternal({
                taskId: task.taskId,
                nodeKey: devDedup,
                nodeType: "develop",
                role: "developer",
                requirementVersion: node.requirementVersion,
                round: 1,
                status: "ready",
                inputVersion: reqInputVer,
                dispatchDedupKey: devDedup,
                dependencies:
                  task.workflowMode === "four_role_v02b"
                    ? [
                        { dependsOnNodeId: node.nodeId, dependencyType: "requirement" },
                        { dependsOnNodeId: tpNode.nodeId, dependencyType: "test_plan" },
                      ]
                    : [{ dependsOnNodeId: node.nodeId, dependencyType: "requirement" }],
                createdAt: nowIso,
              });
              if (!devExisted) {
                createdNextNodeIds.push(devNode.nodeId);
              }
            } else {
              const devDedup = `develop:req-v${String(node.requirementVersion)}:r1`;
              const devExisted = this.store.getNodeByDispatchDedupKey(task.taskId, devDedup) !== null;
              const devNode = this.createNodeInternal({
                taskId: task.taskId,
                nodeKey: devDedup,
                nodeType: "develop",
                role: "developer",
                requirementVersion: node.requirementVersion,
                round: 1,
                status: "ready",
                inputVersion: reqInputVer,
                dispatchDedupKey: devDedup,
                dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "requirement" }],
                createdAt: nowIso,
              });
              if (!devExisted) {
                createdNextNodeIds.push(devNode.nodeId);
              }
            }
            nextTaskStatus = "running";
            nextTaskReason = `Requirement v${String(node.requirementVersion)} frozen; downstream execution dispatched.`;
            nextTaskFailureCode = null;
          } else if (node.nodeType === "develop" && createdCandidate !== null) {
            if (task.workflowMode === "collab_v01") {
              const planVer = effectivePlanVersion ?? DEFAULT_VERIFICATION_PLAN_VERSION;
              const revDedup = `review:req-v${String(node.requirementVersion)}:cand-${createdCandidate.candidateDigest}:plan-${planVer}`;
              const revExisted = this.store.getNodeByDispatchDedupKey(task.taskId, revDedup) !== null;
              const revNode = this.createNodeInternal({
                taskId: task.taskId,
                nodeKey: `review:req-v${String(node.requirementVersion)}:r${String(node.round)}:${createdCandidate.candidateDigest.slice(0, 12)}`,
                nodeType: "review",
                role: "reviewer",
                requirementVersion: node.requirementVersion,
                round: node.round,
                status: "ready",
                inputVersion: `req:v${String(node.requirementVersion)}|cand:${createdCandidate.candidateDigest}|plan:${planVer}`,
                candidateId: createdCandidate.candidateId,
                candidateDigest: createdCandidate.candidateDigest,
                verificationPlanVersion: planVer,
                dispatchDedupKey: revDedup,
                dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "candidate" }],
                createdAt: nowIso,
              });
              if (!revExisted) {
                createdNextNodeIds.push(revNode.nodeId);
              }
              nextTaskStatus = "running";
              nextTaskReason = `Candidate ${createdCandidate.candidateId} sealed; independent review dispatched.`;
              nextTaskFailureCode = null;
            } else if (isFanInWorkflowMode(task.workflowMode)) {
              const dispatchedVerify = this.tryDispatchFanInVerify(
                task.taskId,
                node.requirementVersion,
                createdCandidate,
                node,
                nowIso,
              );
              if (dispatchedVerify !== null) {
                createdNextNodeIds.push(dispatchedVerify.nodeId);
                nextTaskReason = `Both candidate ${createdCandidate.candidateId} and test plan ready; verification dispatched.`;
              } else {
                nextTaskReason = `Candidate ${createdCandidate.candidateId} sealed; waiting for test_plan prerequisite.`;
              }
              nextTaskStatus = "running";
              nextTaskFailureCode = null;
            }
          } else if (node.nodeType === "test_plan") {
            if (isFanInWorkflowMode(task.workflowMode)) {
              const candidatesForReq = this.store
                .listCandidates(task.taskId)
                .filter(
                  (c) =>
                    c.requirementVersion === node.requirementVersion &&
                    c.status === "sealed",
                );
              for (const cand of candidatesForReq) {
                const devNode = this.store.getNode(cand.nodeId);
                if (devNode !== null && devNode.status === "completed") {
                  const dispatchedVerify = this.tryDispatchFanInVerify(
                    task.taskId,
                    node.requirementVersion,
                    cand,
                    devNode,
                    nowIso,
                  );
                  if (dispatchedVerify !== null) {
                    createdNextNodeIds.push(dispatchedVerify.nodeId);
                  }
                }
              }
              nextTaskStatus = "running";
              nextTaskReason =
                createdNextNodeIds.length > 0
                  ? `Test plan (${String(effectivePlanVersion)}) ready and candidate sealed; verification dispatched.`
                  : `Test plan (${String(effectivePlanVersion)}) ready; waiting for sealed candidate.`;
              nextTaskFailureCode = null;
            }
          } else if (node.nodeType === "verify" && input.verificationOutcome !== undefined) {
            const vo = input.verificationOutcome;
            if (vo.passed) {
              const revDedup = `review:req-v${String(node.requirementVersion)}:cand-${vo.candidateDigest}:plan-${vo.verificationPlanVersion}`;
              const revExisted = this.store.getNodeByDispatchDedupKey(task.taskId, revDedup) !== null;
              const revNode = this.createNodeInternal({
                taskId: task.taskId,
                nodeKey: `review:req-v${String(node.requirementVersion)}:r${String(node.round)}:${vo.candidateDigest.slice(0, 12)}`,
                nodeType: "review",
                role: "reviewer",
                requirementVersion: node.requirementVersion,
                round: node.round,
                status: "ready",
                inputVersion: `req:v${String(node.requirementVersion)}|cand:${vo.candidateDigest}|plan:${vo.verificationPlanVersion}`,
                candidateId: vo.candidateId,
                candidateDigest: vo.candidateDigest,
                verificationPlanVersion: vo.verificationPlanVersion,
                dispatchDedupKey: revDedup,
                dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "verification" }],
                createdAt: nowIso,
              });
              if (!revExisted) {
                createdNextNodeIds.push(revNode.nodeId);
              }
              nextTaskStatus = "running";
              nextTaskReason = `Verification passed for candidate ${vo.candidateId}; review dispatched.`;
              nextTaskFailureCode = null;
            } else {
              const cand = this.store.getCandidate(vo.candidateId);
              if (cand !== null && canTransitionCandidate(cand.status, "rejected")) {
                this.store.updateCandidateStatus(cand.candidateId, "rejected");
                this.store.appendEvent({
                  taskId: task.taskId,
                  requirementVersion: node.requirementVersion,
                  nodeId: node.nodeId,
                  round: node.round,
                  candidateId: cand.candidateId,
                  eventType: "candidate_status_changed",
                  processingResult: "applied",
                  payload: {
                    from: cand.status,
                    to: "rejected",
                    reason: vo.summary ?? `Verification failed for candidate ${cand.candidateId}.`,
                  },
                  createdAt: nowIso,
                });
              }
              const v02bHandoff = v02bValidatedVerification?.handoff ?? null;
              const maxReworkRounds = isFourRoleV02BWorkflow(task.workflowMode)
                ? Math.min(vo.maxReworkRounds ?? 1, 1)
                : (vo.maxReworkRounds ?? 1);
              const isAssertionDefect = isFourRoleV02BWorkflow(task.workflowMode)
                ? input.failureCode === "assertion_failed" && v02bHandoff !== null
                : input.failureCode === undefined ||
                  input.failureCode === null ||
                  input.failureCode === "assertion_failed";
              const canDispatchControlledRework =
                task.workflowMode === "four_role_v02b" &&
                vo.allowRework !== false &&
                isAssertionDefect &&
                maxReworkRounds >= 1 &&
                node.round <= maxReworkRounds;
              if (canDispatchControlledRework) {
                const nextRound = node.round + 1;
                const reworkDedup = `develop:req-v${String(node.requirementVersion)}:r${String(nextRound)}`;
                const reworkExisted =
                  this.store.getNodeByDispatchDedupKey(task.taskId, reworkDedup) !== null;
                const reqRec = this.store.getRequirementVersion(task.taskId, node.requirementVersion);
                const designNode = this.store
                  .listNodes(task.taskId)
                  .find(
                    (n) =>
                      n.nodeType === "design" &&
                      n.requirementVersion === node.requirementVersion &&
                      n.status === "completed",
                  );
                const reworkDeps: {
                  readonly dependsOnNodeId: string;
                  readonly dependencyType: DependencyType;
                }[] = [{ dependsOnNodeId: node.nodeId, dependencyType: "verification" }];
                if (designNode !== undefined) {
                  reworkDeps.push({ dependsOnNodeId: designNode.nodeId, dependencyType: "requirement" });
                }
                const reworkNode = this.createNodeInternal({
                  taskId: task.taskId,
                  nodeKey: reworkDedup,
                  nodeType: "develop",
                  role: "developer",
                  requirementVersion: node.requirementVersion,
                  round: nextRound,
                  status: "ready",
                  inputVersion: `req:v${String(node.requirementVersion)}:${reqRec?.requirementDigest ?? "none"}:rework-from-${vo.candidateId}:r${String(nextRound)}`,
                  verificationPlanVersion: vo.verificationPlanVersion,
                  dispatchDedupKey: reworkDedup,
                  dependencies: reworkDeps,
                  createdAt: nowIso,
                });
                if (!reworkExisted) {
                  createdNextNodeIds.push(reworkNode.nodeId);
                }
                nextTaskStatus = "running";
                nextTaskReason = v02bHandoff !== null
                  ? buildReworkHandoffSummary(v02bHandoff, nextRound)
                  : `Verification failed for candidate ${vo.candidateId} (round ${String(node.round)}); dispatched controlled rework round ${String(nextRound)}.`;
                nextTaskFailureCode = null;
              } else {
                nextTaskStatus = "failed";
                nextTaskReason = vo.summary ?? `Verification failed for candidate ${vo.candidateId}.`;
                nextTaskFailureCode = input.failureCode ?? "assertion_failed";
              }
            }
          } else if (node.nodeType === "review" && input.reviewOutcome !== undefined) {
            const ro = input.reviewOutcome;
            const cand = this.store.getCandidate(ro.candidateId);
            if (ro.deliveryEligible) {
              if (cand !== null && canTransitionCandidate(cand.status, "verified")) {
                this.store.updateCandidateStatus(cand.candidateId, "verified");
                this.store.appendEvent({
                  taskId: task.taskId,
                  requirementVersion: node.requirementVersion,
                  nodeId: node.nodeId,
                  round: node.round,
                  candidateId: cand.candidateId,
                  eventType: "candidate_status_changed",
                  processingResult: "applied",
                  payload: { from: cand.status, to: "verified" },
                  createdAt: nowIso,
                });
              }
              nextTaskStatus = "ready_for_delivery";
              nextTaskReason =
                ro.summary ??
                `Candidate ${ro.candidateId} passed independent review and local delivery gates (local only; no remote push).`;
              nextTaskFailureCode = null;
            } else {
              if (cand !== null && canTransitionCandidate(cand.status, "rejected")) {
                this.store.updateCandidateStatus(cand.candidateId, "rejected");
              }
              nextTaskStatus = "failed";
              nextTaskReason = ro.summary ?? `Review did not approve candidate ${ro.candidateId}.`;
              nextTaskFailureCode = input.failureCode ?? "review_changes_requested";
            }
          }
        } else {
          if (
            node.nodeType === "develop" &&
            input.outcome === "blocked" &&
            input.allowDiagnosticDispatchOnBlocked === true &&
            createdCandidate !== null
          ) {
            const planVer = effectivePlanVersion ?? DEFAULT_VERIFICATION_PLAN_VERSION;
            const revDedup = `review:req-v${String(node.requirementVersion)}:cand-${createdCandidate.candidateDigest}:plan-${planVer}`;
            const revExisted = this.store.getNodeByDispatchDedupKey(task.taskId, revDedup) !== null;
            const revNode = this.createNodeInternal({
              taskId: task.taskId,
              nodeKey: `review:req-v${String(node.requirementVersion)}:r${String(node.round)}:${createdCandidate.candidateDigest.slice(0, 12)}`,
              nodeType: "review",
              role: "reviewer",
              requirementVersion: node.requirementVersion,
              round: node.round,
              status: "ready",
              inputVersion: `req:v${String(node.requirementVersion)}|cand:${createdCandidate.candidateDigest}|plan:${planVer}`,
              candidateId: createdCandidate.candidateId,
              candidateDigest: createdCandidate.candidateDigest,
              verificationPlanVersion: planVer,
              dispatchDedupKey: revDedup,
              dependencies: [
                {
                  dependsOnNodeId: node.nodeId,
                  dependencyType: "candidate",
                  requiredStatus: "blocked",
                },
              ],
              createdAt: nowIso,
            });
            if (!revExisted) {
              createdNextNodeIds.push(revNode.nodeId);
            }
            nextTaskStatus = "running";
            nextTaskReason = `Developer blocked (${String(input.failureCode)}); diagnostic review dispatched (deliveryEligible remains false).`;
            nextTaskFailureCode = input.failureCode ?? null;
          } else if (input.outcome === "unconfirmed_exit" || input.outcome === "unknown_outcome") {
            nextTaskStatus = "needs_inspection";
            nextTaskReason =
              input.errorSummary ??
              "Subprocess exit could not be confirmed or outcome is unknown; manual inspection required.";
            nextTaskFailureCode =
              input.failureCode ??
              (input.outcome === "unconfirmed_exit" ? "exit_unconfirmed" : "unknown_process_state");
          } else if (input.outcome === "blocked") {
            nextTaskStatus =
              input.failureCode === "design_needs_clarification" ? "waiting_decision" : "blocked";
            nextTaskReason = input.errorSummary ?? input.resultSummary ?? `Node ${node.nodeKey} blocked.`;
            nextTaskFailureCode = input.failureCode ?? null;
          } else if (input.outcome === "cancelled") {
            for (const otherNode of this.store.listNodes(task.taskId)) {
              if (otherNode.nodeId !== node.nodeId && canTransitionNode(otherNode.status, "cancelled")) {
                this.store.updateNode({
                  nodeId: otherNode.nodeId,
                  status: "cancelled",
                  activeAttemptId: null,
                  failureCode: "cancelled",
                  resultSummary: input.errorSummary ?? "Execution cancelled.",
                  updatedAt: nowIso,
                });
              }
            }
            this.invalidateCandidatesForCancellation(
              task.taskId,
              node.requirementVersion,
              input.errorSummary ?? "Execution cancelled.",
              nowIso,
            );
            nextTaskStatus = "cancelled";
            nextTaskReason = input.errorSummary ?? "Execution cancelled.";
            nextTaskFailureCode = "cancelled";
          } else {
            nextTaskStatus = "failed";
            nextTaskReason = input.errorSummary ?? input.resultSummary ?? `Node ${node.nodeKey} failed.`;
            nextTaskFailureCode = input.failureCode ?? null;
          }
        }

        let updatedTask = task;
        if (
          nextTaskStatus !== task.status ||
          nextTaskReason !== task.statusReason ||
          nextTaskFailureCode !== task.failureCode
        ) {
          if (nextTaskStatus !== task.status && !canTransitionTask(task.status, nextTaskStatus)) {
            throw new Error(
              `Internal state machine error: cannot transition task ${task.taskId} from ${task.status} to ${nextTaskStatus}.`,
            );
          }
          updatedTask = this.store.updateTask({
            taskId: task.taskId,
            expectedStateVersion: task.stateVersion,
            status: nextTaskStatus,
            statusReason: nextTaskReason,
            failureCode: nextTaskFailureCode,
            updatedAt: nowIso,
          });
          if (nextTaskStatus !== task.status) {
            this.store.appendEvent({
              taskId: task.taskId,
              requirementVersion: node.requirementVersion,
              nodeId: node.nodeId,
              round: node.round,
              attemptId: attempt.attemptId,
              attemptNo: attempt.attemptNo,
              candidateId: effectiveCandidateId,
              eventType: nextTaskStatus === "cancelled" ? "task_cancelled" : "task_status_changed",
              processingResult: "applied",
              payload: {
                from: task.status,
                to: nextTaskStatus,
                failureCode: nextTaskFailureCode,
                reason: nextTaskReason,
                preservedEvidenceCount: this.store.listEvidences(task.taskId).length,
              },
              createdAt: nowIso,
            });
          }
        }

        return {
          accepted: true,
          processingResult: "applied",
          failureCode: null,
          reason: "Completion event accepted and committed atomically.",
          event: completionEvent,
          task: updatedTask,
          node: updatedNode,
          attempt: updatedAttempt,
          candidate: createdCandidate,
          createdNextNodeIds,
        };
      },
      input.faultInjectBeforeCommit !== undefined
        ? { faultInjectBeforeCommit: input.faultInjectBeforeCommit }
        : undefined,
    );
  }

  private tryDispatchFanInVerify(
    taskId: string,
    requirementVersion: number,
    candidate: CandidateRecord,
    developNode: ExecutionNodeRecord,
    nowIso: string,
  ): ExecutionNodeRecord | null {
    const testPlanNode = this.store
      .listNodes(taskId)
      .find(
        (n) =>
          n.nodeType === "test_plan" &&
          n.requirementVersion === requirementVersion &&
          n.status === "completed" &&
          n.verificationPlanVersion !== null,
      );
    if (testPlanNode === null || testPlanNode === undefined || testPlanNode.verificationPlanVersion === null) {
      return null;
    }
    const testPlanEvidence = this.store
      .listEvidences(taskId)
      .find(
        (ev) =>
          ev.valid &&
          ev.nodeId === testPlanNode.nodeId &&
          ev.evidenceType === "test_plan" &&
          ev.requirementVersion === requirementVersion &&
          ev.verificationPlanVersion === testPlanNode.verificationPlanVersion,
      );
    if (testPlanEvidence === undefined) {
      return null;
    }
    const planVer = testPlanNode.verificationPlanVersion;
    const verifyDedupKey = `verify:req-v${String(requirementVersion)}:cand-${candidate.candidateDigest}:plan-${planVer}`;
    const existing = this.store.getNodeByDispatchDedupKey(taskId, verifyDedupKey);
    if (existing !== null) {
      return null;
    }
    return this.createNodeInternal({
      taskId,
      nodeKey: `verify:req-v${String(requirementVersion)}:r${String(candidate.round)}:${candidate.candidateDigest.slice(0, 12)}:${planVer}`,
      nodeType: "verify",
      role: "verifier",
      requirementVersion,
      round: candidate.round,
      status: "ready",
      inputVersion: `req:v${String(requirementVersion)}|cand:${candidate.candidateDigest}|plan:${planVer}`,
      candidateId: candidate.candidateId,
      candidateDigest: candidate.candidateDigest,
      verificationPlanVersion: planVer,
      dispatchDedupKey: verifyDedupKey,
      dependencies: [
        { dependsOnNodeId: developNode.nodeId, dependencyType: "candidate" },
        { dependsOnNodeId: testPlanNode.nodeId, dependencyType: "test_plan" },
      ],
      createdAt: nowIso,
    });
  }

  private verifyCandidateUpstreamEvidenceIntegrity(
    taskId: string,
    candidateId: string,
  ): { readonly ok: true } | { readonly ok: false; readonly failureCode: string; readonly reason: string } {
    const task = this.store.getTask(taskId);
    const taskEvidenceDir = this.resolveTaskEvidenceDir(task);
    const candidate = this.store.getCandidate(candidateId);
    if (candidate === null || candidate.taskId !== taskId) {
      return {
        ok: false,
        failureCode: "candidate_digest_mismatch",
        reason: `Candidate ${candidateId} not found on task ${taskId}.`,
      };
    }
    if (candidate.status === "invalidated" || candidate.status === "superseded") {
      return {
        ok: false,
        failureCode: "candidate_digest_mismatch",
        reason: `Candidate ${candidateId} is ${candidate.status} and cannot be validated as current.`,
      };
    }
    const diffCheck = this.verifyEvidenceFileOnDisk(
      candidate.candidateId,
      "candidate_diff",
      candidate.diffPath,
      candidate.diffSha256,
      taskEvidenceDir,
    );
    if (!diffCheck.valid) {
      return {
        ok: false,
        failureCode: diffCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
        reason: diffCheck.reason,
      };
    }
    const candidateEvidences = this.store
      .listEvidences(taskId)
      .filter((ev) => ev.valid && ev.candidateId === candidateId);
    for (const ev of candidateEvidences) {
      if (ev.candidateDigest !== null && ev.candidateDigest !== candidate.candidateDigest) {
        return {
          ok: false,
          failureCode: "candidate_digest_mismatch",
          reason: `Evidence ${ev.evidenceId} digest does not match candidate ${candidateId}.`,
        };
      }
      const diskCheck = this.verifyEvidenceFileOnDisk(
        ev.evidenceId,
        ev.evidenceType,
        ev.filePath,
        ev.contentSha256,
        taskEvidenceDir,
      );
      if (!diskCheck.valid) {
        return {
          ok: false,
          failureCode: diskCheck.exists ? "evidence_digest_mismatch" : "evidence_missing",
          reason: diskCheck.reason,
        };
      }
    }
    return { ok: true };
  }

  private invalidateCandidatesForCancellation(
    taskId: string,
    requirementVersion: number,
    reason: string,
    nowIso: string,
  ): void {
    for (const cand of this.store.listCandidates(taskId)) {
      if (canTransitionCandidate(cand.status, "invalidated")) {
        this.store.updateCandidateStatus(cand.candidateId, "invalidated");
        this.store.appendEvent({
          taskId,
          requirementVersion,
          nodeId: cand.nodeId,
          round: cand.round,
          candidateId: cand.candidateId,
          eventType: "candidate_status_changed",
          processingResult: "applied",
          payload: {
            from: cand.status,
            to: "invalidated",
            reason: `Task cancelled: ${reason}`,
          },
          createdAt: nowIso,
        });
      }
    }
  }

  private computeBusinessCompletionKey(input: SubmitCompletionInput): string {
    const canonical = JSON.stringify({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      nodeId: input.nodeId,
      round: input.round,
      attemptId: input.outcome === "completed" ? null : input.attemptId,
      outcome: input.outcome,
      candidateDigest:
        input.sealedCandidate?.candidateDigest ??
        input.sealedCandidate?.diffSha256 ??
        input.verificationOutcome?.candidateDigest ??
        input.reviewOutcome?.candidateDigest ??
        null,
      verificationPlanVersion:
        input.testPlan?.verificationPlanVersion ??
        input.verificationOutcome?.verificationPlanVersion ??
        input.reviewOutcome?.verificationPlanVersion ??
        input.verificationPlanVersion ??
        null,
      sourceDesignId: input.frozenDesign?.sourceDesignId ?? null,
      failureCode: input.failureCode ?? null,
    });
    return `bkey:${createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32)}`;
  }

  transitionTaskStatus(input: {
    readonly taskId: string;
    readonly targetStatus: TaskStatus;
    readonly reason: string;
    readonly failureCode?: string | null;
  }): TransitionTaskResult {
    return this.store.runInTransaction<TransitionTaskResult>(() => {
      const task = this.store.getTask(input.taskId);
      if (task === null) {
        return {
          transitioned: false,
          failureCode: "invalid_state_transition",
          reason: `Task not found: ${input.taskId}`,
          task: null,
        };
      }
      if (!canTransitionTask(task.status, input.targetStatus)) {
        const reason = `Illegal task status transition: ${task.status} -> ${input.targetStatus}.`;
        this.store.appendEvent({
          taskId: task.taskId,
          requirementVersion: task.currentRequirementVersion,
          eventType: "event_rejected",
          processingResult: "rejected_invalid_transition",
          rejectionReason: reason,
          payload: {
            from: task.status,
            to: input.targetStatus,
            requestedReason: input.reason,
          },
        });
        return {
          transitioned: false,
          failureCode: "invalid_state_transition",
          reason,
          task,
        };
      }
      const nowIso = new Date().toISOString();
      const updated = this.store.updateTask({
        taskId: task.taskId,
        expectedStateVersion: task.stateVersion,
        status: input.targetStatus,
        statusReason: input.reason,
        failureCode: input.failureCode ?? null,
        updatedAt: nowIso,
      });
      if (input.targetStatus === "cancelled") {
        this.invalidateCandidatesForCancellation(
          task.taskId,
          task.currentRequirementVersion,
          input.reason,
          nowIso,
        );
      }
      this.store.appendEvent({
        taskId: task.taskId,
        requirementVersion: task.currentRequirementVersion,
        eventType: "task_status_changed",
        processingResult: "applied",
        payload: {
          from: task.status,
          to: input.targetStatus,
          reason: input.reason,
          failureCode: input.failureCode ?? null,
        },
        createdAt: nowIso,
      });
      return {
        transitioned: true,
        failureCode: null,
        reason: input.reason,
        task: updated,
      };
    });
  }

  cancelTask(
    taskId: string,
    reason: string = "Cancelled by user request.",
    workspaceLeaseToken?: string | null,
  ): CancelTaskResult {
    return this.store.runInTransaction<CancelTaskResult>(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const preservedEvidenceCount = this.store.listEvidences(taskId).length;
      if (task.status === "cancelled") {
        return {
          cancelled: true,
          alreadyCancelled: true,
          cancellationRequested: false,
          cancellationState: "cancelled",
          activeHolderPid: null,
          task,
          preservedEvidenceCount,
          reason: "Task was already cancelled; existing evidence remains preserved.",
        };
      }
      if (!canTransitionTask(task.status, "cancelled") && !canTransitionTask(task.status, "cancelling")) {
        throw new Error(
          `Cannot cancel task ${taskId} in terminal status "${task.status}".`,
        );
      }
      const now = new Date().toISOString();
      const wsLease = this.store.getWorkspaceLease(task.workspaceKey);
      const attempts = this.store.listAttempts(taskId);
      const runningAttempts = attempts.filter((att) => att.status === "running");
      const confirmedIdleOwner =
        wsLease !== null &&
        wsLease.taskId === taskId &&
        wsLease.status === "active" &&
        wsLease.holderPid === process.pid &&
        wsLease.leaseToken === workspaceLeaseToken &&
        (wsLease.childPid === null || !isPidAlive(wsLease.childPid)) &&
        !attempts.some((att) => att.status === "running" || hasUnconfirmedExit(att));

      if (wsLease !== null && wsLease.taskId === taskId && wsLease.status !== "waiting_decision" && !confirmedIdleOwner) {
        if (wsLease.status === "blocked_unconfirmed_exit") {
          let updatedTask = task;
          if (canTransitionTask(task.status, "needs_inspection")) {
            updatedTask = this.store.updateTask({
              taskId,
              expectedStateVersion: task.stateVersion,
              status: "needs_inspection",
              statusReason: `Cannot complete cancellation cleanly: workspace lease is blocked_unconfirmed_exit (${wsLease.reason}).`,
              failureCode: "exit_unconfirmed",
              updatedAt: now,
            });
          }
          return {
            cancelled: false,
            alreadyCancelled: false,
            cancellationRequested: true,
            cancellationState: "needs_inspection",
            activeHolderPid: wsLease.holderPid,
            task: updatedTask,
            preservedEvidenceCount,
            reason: `Workspace lease is blocked_unconfirmed_exit (${wsLease.reason}); refusing to release lease until inspected.`,
          };
        }
        const holderAlive = isPidAlive(wsLease.holderPid);
        const childAlive = wsLease.childPid !== null && isPidAlive(wsLease.childPid);
        if (holderAlive || childAlive) {
          let updatedTask = task;
          if (task.status !== "cancelling") {
            updatedTask = this.store.updateTask({
              taskId,
              expectedStateVersion: task.stateVersion,
              status: "cancelling",
              statusReason: reason,
              failureCode: "cancelled",
              updatedAt: now,
            });
          }
          this.store.appendEvent({
            taskId,
            requirementVersion: task.currentRequirementVersion,
            leaseToken: wsLease.leaseToken,
            eventType: "task_cancel_requested",
            processingResult: "applied",
            payload: {
              previousStatus: task.status,
              reason,
              activeHolderPid: wsLease.holderPid,
              childPid: wsLease.childPid,
              preservedEvidenceCount,
            },
            createdAt: now,
          });
          return {
            cancelled: false,
            alreadyCancelled: false,
            cancellationRequested: true,
            cancellationState: "cancelling",
            activeHolderPid: wsLease.holderPid,
            task: updatedTask,
            preservedEvidenceCount,
            reason: `Cancellation requested for active executor pid=${String(wsLease.holderPid)}; workspace lease retained until process-group exit is confirmed.`,
          };
        }
        if (!holderAlive) {
          this.store.forceMarkWorkspaceLeaseBlocked(
            task.workspaceKey,
            `Cancel requested while stale workspace lease from dead pid=${String(wsLease.holderPid)} was unreleased; exit cannot be confirmed.`,
          );
          let updatedTask = task;
          if (canTransitionTask(task.status, "needs_inspection")) {
            updatedTask = this.store.updateTask({
              taskId,
              expectedStateVersion: task.stateVersion,
              status: "needs_inspection",
              statusReason: `Executor pid=${String(wsLease.holderPid)} died without releasing lease; cannot confirm child exit.`,
              failureCode: "unknown_process_state",
              updatedAt: now,
            });
          }
          this.store.appendEvent({
            taskId,
            requirementVersion: task.currentRequirementVersion,
            leaseToken: wsLease.leaseToken,
            eventType: "recovery_blocked",
            processingResult: "applied",
            rejectionReason: `Stale lease from dead pid=${String(wsLease.holderPid)} during cancellation; blocked for inspection.`,
            payload: { action: "cancelTask", deadHolderPid: wsLease.holderPid },
            createdAt: now,
          });
          return {
            cancelled: false,
            alreadyCancelled: false,
            cancellationRequested: true,
            cancellationState: "needs_inspection",
            activeHolderPid: wsLease.holderPid,
            task: updatedTask,
            preservedEvidenceCount,
            reason: `Executor pid=${String(wsLease.holderPid)} exited unexpectedly without releasing lease; moved to needs_inspection and retained blocked lease.`,
          };
        }
      }

      const unconfirmedAttempts = attempts.filter(hasUnconfirmedExit);
      const noActiveTaskLease =
        wsLease === null || wsLease.taskId !== taskId || wsLease.status !== "active";
      const v02cUnleasedRunningAttempts =
        task.workflowMode === "four_role_v02c" && noActiveTaskLease ? runningAttempts : [];
      if (unconfirmedAttempts.length > 0 || v02cUnleasedRunningAttempts.length > 0) {
        const offending = unconfirmedAttempts[0] ?? v02cUnleasedRunningAttempts[0]!;
        const failureCode = unconfirmedAttempts.length > 0 ? "exit_unconfirmed" : "unknown_process_state";
        const unconfirmedIds = unconfirmedAttempts.map((att) => att.attemptId);
        const orphanRunningIds = v02cUnleasedRunningAttempts.map((att) => att.attemptId);
        const blockReason =
          unconfirmedIds.length > 0 && orphanRunningIds.length > 0
            ? `Cannot fabricate cancelled status: ${String(unconfirmedIds.length)} attempt(s) have unconfirmed/unknown exit (${unconfirmedIds.join(", ")}) and ${String(orphanRunningIds.length)} attempt(s) remain running without a live workspace lease (${orphanRunningIds.join(", ")}); moved to needs_inspection.`
            : unconfirmedIds.length > 0
              ? `Cannot fabricate cancelled status: ${String(unconfirmedIds.length)} attempt(s) have unconfirmed or unknown process exit (${unconfirmedIds.join(", ")}); moved to needs_inspection.`
              : `Cannot fabricate cancelled status: ${String(orphanRunningIds.length)} attempt(s) remain running without a live workspace lease (${orphanRunningIds.join(", ")}); process exit cannot be confirmed, moved to needs_inspection.`;
        let updatedTask = task;
        if (task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
          updatedTask = this.store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "needs_inspection",
            statusReason: blockReason,
            failureCode,
            updatedAt: now,
          });
        }
        this.store.appendEvent({
          taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: offending.nodeId,
          attemptId: offending.attemptId,
          attemptNo: offending.attemptNo,
          leaseToken: offending.leaseToken,
          eventType: "recovery_blocked",
          processingResult: "applied",
          rejectionReason: blockReason,
          payload: {
            action: "cancelTask",
            failureCode,
            unconfirmedAttemptIds: unconfirmedIds,
            orphanRunningAttemptIds: orphanRunningIds,
          },
          createdAt: now,
        });
        return {
          cancelled: false,
          alreadyCancelled: false,
          cancellationRequested: true,
          cancellationState: "needs_inspection",
          activeHolderPid: offending.holderPid,
          task: updatedTask,
          preservedEvidenceCount,
          reason: blockReason,
        };
      }

      // Also check if a remote process has a running attempt even without a workspace lease
      const remoteRunning = runningAttempts.find(
        (att) =>
          (att.holderPid !== null && att.holderPid !== process.pid && isPidAlive(att.holderPid)) ||
          (att.childPid !== null && isPidAlive(att.childPid)),
      );
      if (remoteRunning !== undefined) {
        let updatedTask = task;
        if (task.status !== "cancelling") {
          updatedTask = this.store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "cancelling",
            statusReason: reason,
            failureCode: "cancelled",
            updatedAt: now,
          });
        }
        this.store.appendEvent({
          taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: remoteRunning.nodeId,
          attemptId: remoteRunning.attemptId,
          attemptNo: remoteRunning.attemptNo,
          leaseToken: remoteRunning.leaseToken,
          eventType: "task_cancel_requested",
          processingResult: "applied",
          payload: {
            previousStatus: task.status,
            reason,
            activeHolderPid: remoteRunning.holderPid,
            childPid: remoteRunning.childPid,
          },
          createdAt: now,
        });
        return {
          cancelled: false,
          alreadyCancelled: false,
          cancellationRequested: true,
          cancellationState: "cancelling",
          activeHolderPid: remoteRunning.holderPid,
          task: updatedTask,
          preservedEvidenceCount,
          reason: `Cancellation requested for running attempt ${remoteRunning.attemptId} (pid=${String(remoteRunning.holderPid)}).`,
        };
      }

      const orphanRunningAttempts = runningAttempts.filter(
        (att) =>
          att.holderPid === null ||
          att.holderPid !== process.pid ||
          att.childPid !== null,
      );
      if (orphanRunningAttempts.length > 0) {
        const offending = orphanRunningAttempts[0]!;
        const orphanRunningIds = orphanRunningAttempts.map((att) => att.attemptId);
        const blockReason = `Cannot fabricate cancelled status: ${String(orphanRunningIds.length)} attempt(s) remain running without a live workspace lease (${orphanRunningIds.join(", ")}); process exit cannot be confirmed, moved to needs_inspection.`;
        let updatedTask = task;
        if (task.status !== "needs_inspection" && canTransitionTask(task.status, "needs_inspection")) {
          updatedTask = this.store.updateTask({
            taskId,
            expectedStateVersion: task.stateVersion,
            status: "needs_inspection",
            statusReason: blockReason,
            failureCode: "unknown_process_state",
            updatedAt: now,
          });
        }
        this.store.appendEvent({
          taskId,
          requirementVersion: task.currentRequirementVersion,
          nodeId: offending.nodeId,
          attemptId: offending.attemptId,
          attemptNo: offending.attemptNo,
          leaseToken: offending.leaseToken,
          eventType: "recovery_blocked",
          processingResult: "applied",
          rejectionReason: blockReason,
          payload: {
            action: "cancelTask",
            failureCode: "unknown_process_state",
            orphanRunningAttemptIds: orphanRunningIds,
          },
          createdAt: now,
        });
        return {
          cancelled: false,
          alreadyCancelled: false,
          cancellationRequested: true,
          cancellationState: "needs_inspection",
          activeHolderPid: offending.holderPid,
          task: updatedTask,
          preservedEvidenceCount,
          reason: blockReason,
        };
      }

      // Either the current owner is between stages, or no workspace lease is held for this task.
      for (const attempt of runningAttempts) {
        this.store.updateAttempt({
          attemptId: attempt.attemptId,
          status: "cancelled",
          leaseStatus: "revoked",
          exitConfirmed: true,
          failureCode: "cancelled",
          errorSummary: reason,
          finishedAt: now,
        });
      }
      for (const node of this.store.listNodes(taskId)) {
        if (canTransitionNode(node.status, "cancelled")) {
          this.store.updateNode({
            nodeId: node.nodeId,
            status: "cancelled",
            activeAttemptId: null,
            failureCode: "cancelled",
            resultSummary: reason,
            updatedAt: now,
          });
        }
      }

      this.invalidateCandidatesForCancellation(
        taskId,
        task.currentRequirementVersion,
        reason,
        now,
      );

      if (
        wsLease !== null &&
        (confirmedIdleOwner || (wsLease.taskId === taskId && wsLease.status === "waiting_decision"))
      ) {
        this.store.releaseWorkspaceLease(task.workspaceKey, wsLease.leaseToken);
      }

      const updatedTask = this.store.updateTask({
        taskId,
        expectedStateVersion: task.stateVersion,
        status: "cancelled",
        statusReason: reason,
        failureCode: "cancelled",
        updatedAt: now,
      });

      this.store.appendEvent({
        taskId,
        requirementVersion: task.currentRequirementVersion,
        eventType: "task_cancelled",
        processingResult: "applied",
        payload: {
          previousStatus: task.status,
          reason,
          preservedEvidenceCount,
        },
        createdAt: now,
      });

      return {
        cancelled: true,
        alreadyCancelled: false,
        cancellationRequested: true,
        cancellationState: "cancelled",
        activeHolderPid: null,
        task: updatedTask,
        preservedEvidenceCount,
        reason,
      };
    });
  }

  setTaskCollabId(taskId: string, collabId: string | null): TaskRecord {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (task.collabId === collabId) {
        return task;
      }
      return this.store.updateTask({
        taskId,
        expectedStateVersion: task.stateVersion,
        collabId,
      });
    });
  }

  verifyCandidateAuthorization(
    taskId: string,
    candidateId: string,
    options?: {
      readonly expectedRequirementVersion?: number;
      readonly expectedVerificationPlanVersion?: string;
      readonly requireReviewPass?: boolean;
      readonly requireVerificationAndReview?: boolean;
    },
  ): CandidateAuthorizationResult {
    const task = this.store.getTask(taskId);
    if (task === null) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: "",
        requirementVersion: 0,
        verificationPlanVersion: null,
        failureCode: "candidate_not_authorized",
        reason: `Task not found: ${taskId}`,
        matchedEvidenceIds: [],
      };
    }
    if (task.workflowMode === "four_role_v02c") {
      const authoritative = new V02COrchestrator(
        this.store,
        this.resolveTaskEvidenceDir(task),
      ).verifyCandidateAuthorization(taskId, candidateId);
      if (!authoritative.authorized) return authoritative;
      if (
        options?.expectedRequirementVersion !== undefined &&
        authoritative.requirementVersion !== options.expectedRequirementVersion
      ) {
        return {
          ...authoritative,
          authorized: false,
          failureCode: "stale_requirement_version",
          reason: `V02-C candidate belongs to requirement v${String(authoritative.requirementVersion)}, expected v${String(options.expectedRequirementVersion)}.`,
          matchedEvidenceIds: [],
        };
      }
      if (
        options?.expectedVerificationPlanVersion !== undefined &&
        authoritative.verificationPlanVersion !== options.expectedVerificationPlanVersion
      ) {
        return {
          ...authoritative,
          authorized: false,
          failureCode: "evidence_version_mismatch",
          reason: `V02-C candidate is authorized under plan ${String(authoritative.verificationPlanVersion)}, not expected ${options.expectedVerificationPlanVersion}.`,
          matchedEvidenceIds: [],
        };
      }
      return authoritative;
    }
    const candidate = this.store.getCandidate(candidateId);
    if (candidate === null || candidate.taskId !== taskId) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: "",
        requirementVersion: task.currentRequirementVersion,
        verificationPlanVersion: null,
        failureCode: task.status === "cancelled" || task.status === "cancelling" ? "task_cancelled" : "candidate_not_authorized",
        reason:
          task.status === "cancelled" || task.status === "cancelling"
            ? `Task ${taskId} is ${task.status}; candidate authorization is revoked.`
            : `Candidate ${candidateId} not found on task ${taskId}.`,
        matchedEvidenceIds: [],
      };
    }
    if (task.status === "cancelled" || task.status === "cancelling") {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: null,
        failureCode: "task_cancelled",
        reason: `Task ${taskId} is ${task.status}; candidate ${candidateId} authorization is revoked (historical evidence remains preserved).`,
        matchedEvidenceIds: [],
      };
    }
    const targetReqVersion = options?.expectedRequirementVersion ?? task.currentRequirementVersion;
    if (candidate.requirementVersion !== targetReqVersion) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: null,
        failureCode: "stale_requirement_version",
        reason: `Candidate ${candidateId} belongs to requirement v${String(candidate.requirementVersion)}, expected v${String(targetReqVersion)}.`,
        matchedEvidenceIds: [],
      };
    }
    if (candidate.status === "invalidated" || candidate.status === "superseded" || candidate.status === "rejected") {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: null,
        failureCode: "candidate_not_authorized",
        reason: `Candidate ${candidateId} status is "${candidate.status}" and cannot be authorized.`,
        matchedEvidenceIds: [],
      };
    }

    if (isFourRoleV02BWorkflow(task.workflowMode)) {
      const deny = (failureCode: string, reason: string, planVersion: string | null = null): CandidateAuthorizationResult => ({
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: planVersion,
        failureCode,
        reason,
        matchedEvidenceIds: [],
      });
      if (task.status !== "ready_for_delivery" && task.status !== "completed") {
        return deny(
          "candidate_not_authorized",
          `Task ${taskId} status is "${task.status}"; V02-B delivery authorization requires ready_for_delivery/completed.`,
        );
      }
      if (candidate.status !== "verified") {
        return deny(
          "candidate_not_authorized",
          `Candidate ${candidateId} status is "${candidate.status}"; V02-B delivery authorization requires verified.`,
        );
      }
      const audit = this.auditV02BEvidenceIntegrity(taskId);
      if (!audit.ok) {
        return deny(audit.failureCode ?? "candidate_not_authorized", audit.reason);
      }
      const nodes = this.store.listNodes(taskId);
      const evidences = this.store.listEvidences(taskId);
      const reviewNodes = nodes.filter(
        (node) =>
          node.nodeType === "review" &&
          node.status === "completed" &&
          node.requirementVersion === targetReqVersion &&
          node.candidateId === candidate.candidateId &&
          node.candidateDigest === candidate.candidateDigest &&
          node.verificationPlanVersion !== null &&
          (options?.expectedVerificationPlanVersion === undefined ||
            node.verificationPlanVersion === options.expectedVerificationPlanVersion),
      );
      for (const reviewNode of reviewNodes) {
        const planVersion = reviewNode.verificationPlanVersion!;
        const verifyNode = nodes.find(
          (node) =>
            node.nodeType === "verify" &&
            node.status === "completed" &&
            node.requirementVersion === targetReqVersion &&
            node.candidateId === candidate.candidateId &&
            node.candidateDigest === candidate.candidateDigest &&
            node.round === reviewNode.round &&
            node.verificationPlanVersion === planVersion,
        );
        if (verifyNode === undefined) continue;
        const verifyAttempt = this.getV02BCompletedAttempt(taskId, verifyNode);
        const reviewAttempt = this.getV02BCompletedAttempt(taskId, reviewNode);
        if (!verifyAttempt.ok || !reviewAttempt.ok) continue;
        const verifyEvs = evidences.filter(
          (ev) =>
            ev.valid &&
            ev.evidenceType === "verification_report" &&
            ev.taskId === taskId &&
            ev.nodeId === verifyNode.nodeId &&
            ev.attemptId === verifyAttempt.attempt.attemptId &&
            ev.candidateId === candidate.candidateId &&
            ev.candidateDigest === candidate.candidateDigest &&
            ev.requirementVersion === targetReqVersion &&
            ev.verificationPlanVersion === planVersion,
        );
        const reviewEvs = evidences.filter(
          (ev) =>
            ev.valid &&
            ev.evidenceType === "review_report" &&
            ev.taskId === taskId &&
            ev.nodeId === reviewNode.nodeId &&
            ev.attemptId === reviewAttempt.attempt.attemptId &&
            ev.candidateId === candidate.candidateId &&
            ev.candidateDigest === candidate.candidateDigest &&
            ev.requirementVersion === targetReqVersion &&
            ev.verificationPlanVersion === planVersion,
        );
        if (verifyEvs.length !== 1 || reviewEvs.length !== 1) continue;
        return {
          authorized: true,
          taskId,
          candidateId,
          candidateDigest: candidate.candidateDigest,
          requirementVersion: candidate.requirementVersion,
          verificationPlanVersion: planVersion,
          failureCode: null,
          reason: `Candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}, plan=${planVersion}) is authorized by its completed verify attempt ${verifyAttempt.attempt.attemptId} and completed fresh-session review attempt ${reviewAttempt.attempt.attemptId}, with all required evidence re-validated on disk.`,
          matchedEvidenceIds: [verifyEvs[0]!.evidenceId, reviewEvs[0]!.evidenceId],
        };
      }
      return deny(
        "candidate_not_authorized",
        `Candidate ${candidateId} has no matching completed verify attempt and completed fresh-session review attempt for the same plan.`,
      );
    }

    const upstreamIntegrity = this.verifyCandidateUpstreamEvidenceIntegrity(taskId, candidateId);
    if (!upstreamIntegrity.ok) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: null,
        failureCode: upstreamIntegrity.failureCode,
        reason: upstreamIntegrity.reason,
        matchedEvidenceIds: [],
      };
    }

    const requireBoth =
      options?.requireVerificationAndReview === true || task.workflowMode === "four_role_v02b";
    const frozenReq = this.store.getRequirementVersion(taskId, targetReqVersion);
    const allEvidences = this.store.listEvidences(taskId);
    const candidateAuthEvidences = allEvidences.filter((ev) => {
      if (!ev.valid) {
        return false;
      }
      if (ev.candidateId !== candidate.candidateId) {
        return false;
      }
      if (ev.candidateDigest !== candidate.candidateDigest) {
        return false;
      }
      if (ev.requirementVersion !== targetReqVersion) {
        return false;
      }
      if (
        options?.expectedVerificationPlanVersion !== undefined &&
        ev.verificationPlanVersion !== options.expectedVerificationPlanVersion
      ) {
        return false;
      }
      if (!requireBoth && options?.requireReviewPass === true) {
        return ev.evidenceType === "review_report";
      }
      return ev.evidenceType === "review_report" || ev.evidenceType === "verification_report";
    });

    const taskEvidenceDir = this.resolveTaskEvidenceDir(task);
    const verifiedAuthEvidenceIds: string[] = [];
    const verifiedVerificationPlanVersions = new Map<string, string>();
    const verifiedReviewPlanVersions = new Map<string, string>();
    let verifiedPlanVersion: string | null = null;
    let lastContentFailure: { readonly code: string; readonly reason: string } | null = null;

    for (const ev of candidateAuthEvidences) {
      const check = this.verifyEvidenceFileOnDisk(
        ev.evidenceId,
        ev.evidenceType,
        ev.filePath,
        ev.contentSha256,
        taskEvidenceDir,
      );
      if (!check.valid) {
        return {
          authorized: false,
          taskId,
          candidateId,
          candidateDigest: candidate.candidateDigest,
          requirementVersion: candidate.requirementVersion,
          verificationPlanVersion: ev.verificationPlanVersion,
          failureCode: check.exists ? "evidence_digest_mismatch" : "evidence_missing",
          reason: check.reason,
          matchedEvidenceIds: [],
        };
      }
      const parsedEv = readEvidenceJsonRecordSync(taskEvidenceDir, ev.filePath);
      if (!parsedEv.ok) {
        lastContentFailure = { code: parsedEv.failureCode, reason: parsedEv.reason };
        continue;
      }
      if (ev.evidenceType === "review_report") {
        const revCheck = validateReviewReportContent(parsedEv.record, {
          candidate,
          frozenReq,
          expectedPlanVersion: options?.expectedVerificationPlanVersion ?? ev.verificationPlanVersion,
          claimedDeliveryEligible: true,
          requirePlanVersionMatch: requireBoth,
        });
        if (revCheck.ok && revCheck.deliveryEligible === true) {
          verifiedAuthEvidenceIds.push(ev.evidenceId);
          verifiedPlanVersion ??= ev.verificationPlanVersion;
          if (ev.verificationPlanVersion !== null) {
            verifiedReviewPlanVersions.set(ev.verificationPlanVersion, ev.evidenceId);
          }
        } else if (!revCheck.ok) {
          lastContentFailure = { code: revCheck.failureCode, reason: revCheck.reason };
        }
      } else if (ev.evidenceType === "verification_report") {
        const verCheck = validateVerificationReportContent(parsedEv.record, {
          candidate,
          expectedPlanVersion: options?.expectedVerificationPlanVersion ?? ev.verificationPlanVersion,
          expectedReqVersion: targetReqVersion,
          claimedPassed: true,
          requireNonZeroTests: requireBoth,
        });
        if (verCheck.ok && verCheck.passed === true) {
          verifiedAuthEvidenceIds.push(ev.evidenceId);
          verifiedPlanVersion ??= ev.verificationPlanVersion;
          if (ev.verificationPlanVersion !== null) {
            verifiedVerificationPlanVersions.set(ev.verificationPlanVersion, ev.evidenceId);
          }
        } else if (!verCheck.ok) {
          lastContentFailure = { code: verCheck.failureCode, reason: verCheck.reason };
        }
      }
    }

    if (requireBoth) {
      let matchedPlan: string | null = null;
      let matchedIds: string[] = [];
      for (const [planVer, verId] of verifiedVerificationPlanVersions.entries()) {
        const revId = verifiedReviewPlanVersions.get(planVer);
        if (revId !== undefined) {
          matchedPlan = planVer;
          matchedIds = [verId, revId];
          break;
        }
      }
      if (matchedPlan === null) {
        return {
          authorized: false,
          taskId,
          candidateId,
          candidateDigest: candidate.candidateDigest,
          requirementVersion: candidate.requirementVersion,
          verificationPlanVersion: options?.expectedVerificationPlanVersion ?? verifiedPlanVersion,
          failureCode: lastContentFailure?.code ?? "candidate_not_authorized",
          reason:
            lastContentFailure?.reason ??
            `Candidate ${candidateId} requires BOTH a passing verification_report and an independent passing review_report bound to the same requirementVersion (v${String(targetReqVersion)}), candidateDigest (${candidate.candidateDigest.slice(0, 12)}), round (${String(candidate.round)}), and verificationPlanVersion.`,
          matchedEvidenceIds: [],
        };
      }
      return {
        authorized: true,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: matchedPlan,
        failureCode: null,
        reason: `Candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}, plan=${matchedPlan}) is authorized by paired verification_report + review_report evidence.`,
        matchedEvidenceIds: matchedIds,
      };
    }

    if (verifiedAuthEvidenceIds.length === 0) {
      return {
        authorized: false,
        taskId,
        candidateId,
        candidateDigest: candidate.candidateDigest,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: options?.expectedVerificationPlanVersion ?? null,
        failureCode: lastContentFailure?.code ?? "candidate_not_authorized",
        reason:
          lastContentFailure?.reason ??
          `No valid passing verification/review evidence on disk matches candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}, req=v${String(targetReqVersion)}); pass records from other candidates cannot authorize this candidate.`,
        matchedEvidenceIds: [],
      };
    }

    return {
      authorized: true,
      taskId,
      candidateId,
      candidateDigest: candidate.candidateDigest,
      requirementVersion: candidate.requirementVersion,
      verificationPlanVersion: verifiedPlanVersion,
      failureCode: null,
      reason: `Candidate ${candidateId} (digest=${candidate.candidateDigest.slice(0, 12)}) is authorized by ${String(verifiedAuthEvidenceIds.length)} content-verified evidence record(s).`,
      matchedEvidenceIds: verifiedAuthEvidenceIds,
    };
  }

  async inspectTaskRecovery(taskId: string): Promise<RecoveryInspectionResult> {
    const preTask = this.store.getTask(taskId);
    if (preTask === null) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (preTask.workflowMode === "four_role_v02c") {
      return new V02COrchestrator(
        this.store,
        this.resolveTaskEvidenceDir(preTask),
      ).inspectRecovery(taskId);
    }
    const preTaskEvidenceDir = this.resolveTaskEvidenceDir(preTask);
    const writerLock = await readWriterLockState(preTaskEvidenceDir);
    return this.store.runInTransaction<RecoveryInspectionResult>(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const taskEvidenceDir = this.resolveTaskEvidenceDir(task);
      const now = new Date().toISOString();
      const workspaceLease = this.store.getWorkspaceLease(task.workspaceKey);
      const attempts = this.store.listAttempts(taskId);
      const evidences = this.store.listEvidences(taskId);
      const requiresExplicitPaidAuthorization = hasNonMockRoleInConfigSnapshot(task.configSnapshot);

      const blockers: string[] = [];
      const failureCodes: string[] = [];
      const unsealedAttemptIds: string[] = [];
      const evidenceFailures: EvidenceIntegrityCheck[] = [];

      if (task.status === "cancelled") {
        this.store.appendEvent({
          taskId,
          requirementVersion: task.currentRequirementVersion,
          eventType: "recovery_checked",
          processingResult: "applied",
          payload: { verdict: "cancelled" },
          createdAt: now,
        });
        return {
          taskId,
          verdict: "cancelled",
          canResume: false,
          taskStatus: task.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers: ["Task is cancelled and cannot be resumed."],
          failureCodes: ["task_cancelled"],
          workspaceLease,
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds: [],
          evidenceFailures: [],
          summary: "Task is cancelled; existing evidence is preserved and restart will not revive it.",
        };
      }

      if (task.status === "completed" || task.status === "ready_for_delivery") {
        for (const ev of evidences) {
          if (!ev.valid) {
            continue;
          }
          const check = this.verifyEvidenceFileOnDisk(
            ev.evidenceId,
            ev.evidenceType,
            ev.filePath,
            ev.contentSha256,
            taskEvidenceDir,
          );
          if (!check.valid) {
            evidenceFailures.push(check);
            failureCodes.push(check.exists ? "evidence_digest_mismatch" : "evidence_missing");
          }
        }
        if (isFourRoleV02BWorkflow(task.workflowMode)) {
          const terminalAudit = this.auditV02BEvidenceIntegrity(taskId);
          if (!terminalAudit.ok) {
            blockers.push(terminalAudit.reason);
            failureCodes.push(terminalAudit.failureCode ?? "candidate_evidence_mismatch");
            for (const failure of terminalAudit.failures) {
              if (!evidenceFailures.some((item) => item.evidenceId === failure.evidenceId)) {
                evidenceFailures.push(failure);
              }
            }
          }
        }
        if (evidenceFailures.length > 0 || blockers.length > 0) {
          const terminalBlockers = blockers.length > 0
            ? blockers
            : [`Terminal task ${taskId} has ${String(evidenceFailures.length)} missing or tampered evidence file(s).`];
          let inspectedTask = task;
          if (canTransitionTask(task.status, "needs_inspection")) {
            inspectedTask = this.store.updateTask({
              taskId,
              expectedStateVersion: task.stateVersion,
              status: "needs_inspection",
              statusReason: terminalBlockers.join(" "),
              failureCode: failureCodes[0] ?? "candidate_evidence_mismatch",
              updatedAt: now,
            });
            this.store.appendEvent({
              taskId,
              requirementVersion: inspectedTask.currentRequirementVersion,
              eventType: "task_status_changed",
              processingResult: "applied",
              payload: {
                from: task.status,
                to: "needs_inspection",
                reason: inspectedTask.statusReason,
              },
              createdAt: now,
            });
          }
          blockers.push(
            `Terminal task ${taskId} evidence/integrity re-validation failed; delivery authorization is blocked.`,
          );
          return {
            taskId,
            verdict: "needs_inspection",
            canResume: false,
            taskStatus: inspectedTask.status,
            requiresExplicitPaidAuthorization,
            nextReadyNodeIds: [],
            blockers,
            failureCodes: [...new Set(failureCodes)],
            workspaceLease,
            writerLockPresent: writerLock !== null,
            writerLockStatus: writerLock?.status ?? null,
            unsealedAttemptIds: [],
            evidenceFailures,
            summary: `Recovery blocked (needs_inspection): ${blockers.join(" ")}`,
          };
        }
        return {
          taskId,
          verdict: "already_terminal",
          canResume: false,
          taskStatus: task.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers: [],
          failureCodes: [],
          workspaceLease,
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds: [],
          evidenceFailures: [],
          summary: `Task ${taskId} is already in terminal/ready status "${task.status}".`,
        };
      }

      let activeWriterDetected = false;
      if (workspaceLease !== null) {
        if (workspaceLease.status === "waiting_decision") {
          if (workspaceLease.taskId !== task.taskId) {
            blockers.push(
              `Workspace "${task.workspaceKey}" is reserved by waiting task ${workspaceLease.taskId}; its compute slot is released but the repository mutex remains held.`,
            );
            failureCodes.push("writer_busy");
          }
        } else if (workspaceLease.status === "blocked_unconfirmed_exit") {
          blockers.push(
            `Workspace lease is blocked due to unconfirmed exit (${workspaceLease.reason}).`,
          );
          failureCodes.push("writer_lease_blocked");
        } else {
          const holderAlive = isPidAlive(workspaceLease.holderPid);
          const childAlive =
            workspaceLease.childPid !== null && isPidAlive(workspaceLease.childPid);
          if (holderAlive || childAlive) {
            activeWriterDetected = true;
            blockers.push(
              `Active writer process still running for workspace "${task.workspaceKey}" (holderPid=${String(workspaceLease.holderPid)}, childPid=${String(workspaceLease.childPid)}).`,
            );
            failureCodes.push("writer_lease_busy");
          } else {
            blockers.push(
              `Stale workspace lease left by dead process pid=${String(workspaceLease.holderPid)} without clean release; refusing automatic second writer.`,
            );
            failureCodes.push("unknown_process_state");
            this.store.forceMarkWorkspaceLeaseBlocked(
              task.workspaceKey,
              `Stale workspace lease detected during recovery (dead holderPid=${String(workspaceLease.holderPid)}).`,
            );
          }
        }
      }

      if (writerLock !== null) {
        if (writerLock.status === "blocked_unconfirmed_exit") {
          blockers.push(
            `Filesystem .writer-lock.json is blocked_unconfirmed_exit (run=${writerLock.runId}: ${writerLock.reason}).`,
          );
          failureCodes.push("writer_blocked_unconfirmed_exit");
        } else {
          const lockHolderAlive = isPidAlive(writerLock.holderPid);
          const lockChildAlive = writerLock.childPid !== null && isPidAlive(writerLock.childPid);
          if (lockHolderAlive || lockChildAlive) {
            activeWriterDetected = true;
            blockers.push(
              `Filesystem .writer-lock.json is actively held by pid=${String(writerLock.holderPid)} (run=${writerLock.runId}).`,
            );
            failureCodes.push("writer_busy");
          } else {
            blockers.push(
              `Stale .writer-lock.json from run ${writerLock.runId} (dead pid=${String(writerLock.holderPid)}) was not cleanly released.`,
            );
            failureCodes.push("writer_blocked_unconfirmed_exit");
          }
        }
      }

      for (const att of attempts) {
        if (att.status === "running") {
          const holderAlive = att.holderPid !== null && isPidAlive(att.holderPid);
          const childAlive = att.childPid !== null && isPidAlive(att.childPid);
          if (holderAlive || childAlive) {
            activeWriterDetected = true;
            blockers.push(
              `Attempt ${att.attemptId} on node ${att.nodeId} is still running (holderPid=${String(att.holderPid)}, childPid=${String(att.childPid)}).`,
            );
            failureCodes.push("writer_lease_busy");
          } else {
            unsealedAttemptIds.push(att.attemptId);
            blockers.push(
              `Attempt ${att.attemptId} on node ${att.nodeId} terminated without sealing artifacts or confirming clean exit (dead holderPid=${String(att.holderPid)}); refusing automatic second writer.`,
            );
            failureCodes.push("unknown_process_state", "unsealed_attempt_artifact");
            this.store.updateAttempt({
              attemptId: att.attemptId,
              status: "unknown_outcome",
              leaseStatus: "unconfirmed_exit",
              errorSummary: "Detected running attempt with dead holder process during restart recovery; outcome unknown.",
              finishedAt: now,
            });
            const attNode = this.store.getNode(att.nodeId);
            if (attNode !== null && canTransitionNode(attNode.status, "needs_inspection")) {
              this.store.updateNode({
                nodeId: attNode.nodeId,
                status: "needs_inspection",
                activeAttemptId: null,
                failureCode: "unknown_process_state",
                resultSummary: "Process exited unexpectedly without sealing artifacts; inspection required.",
                updatedAt: now,
              });
            }
          }
        } else if (
          att.status === "unconfirmed_exit" ||
          att.status === "unknown_outcome" ||
          att.exitConfirmed === false
        ) {
          unsealedAttemptIds.push(att.attemptId);
          blockers.push(
            `Attempt ${att.attemptId} has unconfirmed/unknown exit state (status=${att.status}, exitConfirmed=${String(att.exitConfirmed)}).`,
          );
          failureCodes.push("unknown_process_state");
          if (!att.artifactSealed) {
            failureCodes.push("unsealed_attempt_artifact");
          }
        } else if (att.status === "completed" && !att.artifactSealed) {
          unsealedAttemptIds.push(att.attemptId);
          blockers.push(
            `Attempt ${att.attemptId} is marked completed but artifact_sealed=0; refusing automatic continuation.`,
          );
          failureCodes.push("unsealed_attempt_artifact");
        }
      }

      for (const ev of evidences) {
        if (!ev.valid) {
          continue;
        }
        const check = this.verifyEvidenceFileOnDisk(
          ev.evidenceId,
          ev.evidenceType,
          ev.filePath,
          ev.contentSha256,
          taskEvidenceDir,
        );
        if (!check.valid) {
          evidenceFailures.push(check);
          blockers.push(check.reason);
          failureCodes.push(check.exists ? "evidence_digest_mismatch" : "evidence_missing");
        }
      }

      if (task.workflowMode === "four_role_v02c" && task.status === "waiting_decision" && blockers.length === 0) {
        const decisions = this.store.listV02CDecisions(taskId);
        const pending = decisions.find((item) => item.status === "pending");
        const activePending = pending !== undefined && Date.parse(pending.expiresAt) > Date.now();
        return {
          taskId,
          verdict: "waiting_decision",
          canResume: false,
          taskStatus: task.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers: [
            activePending
              ? `Waiting for local human decision ${pending.decisionId}; no model progress query is issued.`
              : "Pending decision expired without automatic approval; an explicit fresh decision or cancellation is required.",
          ],
          failureCodes: [activePending ? "decision_pending" : "decision_expired"],
          workspaceLease: this.store.getWorkspaceLease(task.workspaceKey),
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds: [],
          evidenceFailures,
          summary: activePending
            ? "Task is waiting_decision; the repository mutex is retained and the compute slot is released."
            : "Task decision expired without automatic approval.",
        };
      }
      if (isFourRoleV02BWorkflow(task.workflowMode)) {
        const v02bAudit = this.auditV02BEvidenceIntegrity(taskId);
        if (!v02bAudit.ok) {
          blockers.push(v02bAudit.reason);
          failureCodes.push(v02bAudit.failureCode ?? "candidate_evidence_mismatch");
          for (const failure of v02bAudit.failures) {
            if (!evidenceFailures.some((item) => item.evidenceId === failure.evidenceId)) {
              evidenceFailures.push(failure);
            }
          }
        }
      }

      const refreshedTask = this.store.getTask(taskId) ?? task;
      const refreshedNodes = this.store.listNodes(taskId);
      const readyNodeIds = refreshedNodes
        .filter(
          (n) =>
            n.requirementVersion === refreshedTask.currentRequirementVersion &&
            n.status === "ready",
        )
        .map((n) => n.nodeId);

      if (activeWriterDetected) {
        this.store.appendEvent({
          taskId,
          requirementVersion: refreshedTask.currentRequirementVersion,
          eventType: "recovery_blocked",
          processingResult: "rejected_conflict",
          rejectionReason: blockers.join(" "),
          payload: { verdict: "blocked_active_writer", failureCodes },
          createdAt: now,
        });
        return {
          taskId,
          verdict: "blocked_active_writer",
          canResume: false,
          taskStatus: refreshedTask.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers,
          failureCodes: [...new Set(failureCodes)],
          workspaceLease: this.store.getWorkspaceLease(refreshedTask.workspaceKey),
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds,
          evidenceFailures,
          summary: blockers.join(" "),
        };
      }

      if (task.status === "cancelling" && !activeWriterDetected) {
        blockers.push(
          `Task ${taskId} was in "cancelling" state without confirmed cancellation completion; manual inspection is required before taking further action.`,
        );
        failureCodes.push("unknown_process_state");
      }

      if (blockers.length > 0 || refreshedTask.status === "needs_inspection") {
        let finalTask = refreshedTask;
        if (
          refreshedTask.status !== "needs_inspection" &&
          canTransitionTask(refreshedTask.status, "needs_inspection")
        ) {
          finalTask = this.store.updateTask({
            taskId,
            expectedStateVersion: refreshedTask.stateVersion,
            status: "needs_inspection",
            statusReason: blockers.join(" ") || "Task requires manual inspection before resuming.",
            failureCode: failureCodes[0] ?? "unknown_process_state",
            updatedAt: now,
          });
          this.store.appendEvent({
            taskId,
            requirementVersion: finalTask.currentRequirementVersion,
            eventType: "task_status_changed",
            processingResult: "applied",
            payload: {
              from: refreshedTask.status,
              to: "needs_inspection",
              reason: finalTask.statusReason,
            },
            createdAt: now,
          });
        }
        this.store.appendEvent({
          taskId,
          requirementVersion: finalTask.currentRequirementVersion,
          eventType: "recovery_blocked",
          processingResult: "applied",
          rejectionReason: blockers.join(" "),
          payload: {
            verdict: "needs_inspection",
            failureCodes: [...new Set(failureCodes)],
            unsealedAttemptIds,
          },
          createdAt: now,
        });
        return {
          taskId,
          verdict: "needs_inspection",
          canResume: false,
          taskStatus: finalTask.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers: blockers.length > 0 ? blockers : [finalTask.statusReason ?? "Needs manual inspection."],
          failureCodes: [...new Set(failureCodes)],
          workspaceLease: this.store.getWorkspaceLease(finalTask.workspaceKey),
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds,
          evidenceFailures,
          summary: `Recovery blocked (needs_inspection): ${blockers.join(" ")}`,
        };
      }

      if (readyNodeIds.length === 0) {
        const verdict =
          refreshedTask.status === "failed" || refreshedTask.status === "blocked"
            ? "already_terminal"
            : "needs_inspection";
        return {
          taskId,
          verdict,
          canResume: false,
          taskStatus: refreshedTask.status,
          requiresExplicitPaidAuthorization,
          nextReadyNodeIds: [],
          blockers: ["No ready execution nodes available to resume."],
          failureCodes: [],
          workspaceLease: this.store.getWorkspaceLease(refreshedTask.workspaceKey),
          writerLockPresent: writerLock !== null,
          writerLockStatus: writerLock?.status ?? null,
          unsealedAttemptIds: [],
          evidenceFailures: [],
          summary: `Task ${taskId} (${refreshedTask.status}) has no ready nodes to resume.`,
        };
      }

      this.store.appendEvent({
        taskId,
        requirementVersion: refreshedTask.currentRequirementVersion,
        eventType: "recovery_checked",
        processingResult: "applied",
        payload: {
          verdict: "resumable",
          nextReadyNodeIds: readyNodeIds,
          requiresExplicitPaidAuthorization,
        },
        createdAt: now,
      });

      return {
        taskId,
        verdict: "resumable",
        canResume: true,
        taskStatus: refreshedTask.status,
        requiresExplicitPaidAuthorization,
        nextReadyNodeIds: readyNodeIds,
        blockers: [],
        failureCodes: [],
        workspaceLease: this.store.getWorkspaceLease(refreshedTask.workspaceKey),
        writerLockPresent: writerLock !== null,
        writerLockStatus: writerLock?.status ?? null,
        unsealedAttemptIds: [],
        evidenceFailures: [],
        summary: requiresExplicitPaidAuthorization
          ? `Task ${taskId} is clean and resumable (${String(readyNodeIds.length)} ready node(s)), but requires explicit --allow-real-execution authorization before launching non-mock CLIs.`
          : `Task ${taskId} is clean and resumable (${String(readyNodeIds.length)} ready node(s)).`,
      };
    });
  }

  getTaskDetail(taskId: string): TaskDetailSnapshot | null {
    const task = this.store.getTask(taskId);
    if (task === null) {
      return null;
    }
    const taskEvidenceDir = this.resolveTaskEvidenceDir(task);
    const evidences = this.store.listEvidences(taskId);
    const evidenceIntegrity = evidences.map((ev) =>
      this.verifyEvidenceFileOnDisk(
        ev.evidenceId,
        ev.evidenceType,
        ev.filePath,
        ev.contentSha256,
        taskEvidenceDir,
      ),
    );
    return {
      task,
      requirementVersions: this.store.listRequirementVersions(taskId),
      nodes: this.store.listNodes(taskId),
      dependencies: this.store.listNodeDependencies(taskId),
      attempts: this.store.listAttempts(taskId),
      candidates: this.store.listCandidates(taskId),
      evidences,
      events: this.store.listEvents(taskId),
      workspaceLease: this.store.getWorkspaceLease(task.workspaceKey),
      evidenceIntegrity,
    };
  }

  recordTaskEvidence(taskId: string, evInput: EvidenceInput): EvidenceRecord {
    return this.store.runInTransaction(() => {
      const task = this.store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const taskEvidenceDir = this.resolveTaskEvidenceDir(task);
      const diskCheck = this.verifyEvidenceFileOnDisk(
        "pending",
        evInput.evidenceType,
        evInput.filePath,
        evInput.contentSha256,
        taskEvidenceDir,
      );
      if (!diskCheck.valid) {
        throw new Error(`Cannot record invalid evidence: ${diskCheck.reason}`);
      }
      const evidenceId = makeId("ev");
      const nowIso = new Date().toISOString();
      const reqVer = evInput.requirementVersion ?? task.currentRequirementVersion;
      const record = this.store.insertEvidence({
        evidenceId,
        taskId,
        nodeId: null,
        attemptId: null,
        candidateId: evInput.candidateId ?? null,
        candidateDigest: evInput.candidateDigest ?? null,
        requirementVersion: reqVer,
        verificationPlanVersion: evInput.verificationPlanVersion ?? null,
        evidenceType: evInput.evidenceType,
        contentSha256: evInput.contentSha256,
        filePath: evInput.filePath,
        summary: evInput.summary ?? {},
        valid: true,
        createdAt: nowIso,
      });
      this.store.appendEvent({
        taskId,
        requirementVersion: reqVer,
        candidateId: evInput.candidateId ?? null,
        eventType: "evidence_recorded",
        processingResult: "applied",
        payload: {
          evidenceId,
          evidenceType: evInput.evidenceType,
          filePath: evInput.filePath,
          contentSha256: evInput.contentSha256,
        },
        createdAt: nowIso,
      });
      return record;
    });
  }

  listTasks(options?: { readonly status?: TaskStatus; readonly workspaceKey?: string }): readonly TaskRecord[] {
    return this.store.listTasks(options);
  }

  listEvents(taskId: string, afterSeq: number = 0): readonly OrchestrationEventRecord[] {
    return this.store.listEvents(taskId, { afterSeq });
  }
}
