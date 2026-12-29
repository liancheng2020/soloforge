import { existsSync, readFileSync } from "node:fs";
import { redactText, resolveEvidencePath } from "../security/redaction.js";
import { CURRENT_CANDIDATE_DIGEST_VERSION } from "../roles/reviewRunner.js";
import type { CandidateRecord, RequirementVersionRecord, WorkflowMode } from "../storage/stateTypes.js";
import {
  isCrossReviewReport, isDesignReport, isRecord, isRunReport, isSafeRelativePosixPath,
  type NumberedAcceptanceCriterion,
} from "../types.js";
import type { FrozenDesignPayload, SealedCandidatePayload } from "./taskContracts.js";

export type ContentValidationResult =
  | { readonly ok: true; readonly deliveryEligible?: boolean; readonly passed?: boolean }
  | { readonly ok: false; readonly failureCode: string; readonly reason: string };

export function readEvidenceJsonRecordSync(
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

export function criteriaListsMatch(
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

export function validateDesignReportContent(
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

export function validateDeveloperReportContent(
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

export function isFanInWorkflowMode(mode: WorkflowMode): boolean {
  return mode === "fan_in_verify" || mode === "four_role_v02b";
}

export function isFourRoleV02BWorkflow(mode: WorkflowMode): boolean {
  return mode === "four_role_v02b";
}

export function validateVerificationReportContent(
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

export function validateReviewReportContent(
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

export function hasNonMockRoleInConfigSnapshot(configSnapshot: Readonly<Record<string, unknown>>): boolean {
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
