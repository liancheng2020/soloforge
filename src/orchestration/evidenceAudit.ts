import { existsSync } from "node:fs";
import path from "node:path";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot } from "../adapters/adapterCommon.js";
import { isShortModelAlias } from "../config/executionConfig.js";
import { redactText, resolveEvidencePath } from "../security/redaction.js";
import { SqliteStateStore } from "../storage/stateStore.js";
import type {
  CandidateRecord, EvidenceIntegrityCheck, EvidenceRecord, ExecutionAttemptRecord,
  ExecutionNodeRecord, TaskRecord,
} from "../storage/stateTypes.js";
import { isIndependencePolicy, isRecord, isSafeRelativePosixPath, type IndependencePolicy } from "../types.js";
import {
  validateV02BDesignReportContent, validateV02BDeveloperReportContent,
  validateV02BReviewReportContent, validateV02BSealedTestPlanContent,
  validateV02BVerificationReportContent, type V02BIndependenceFacts,
} from "./sealedPlan/contracts.js";
import type { V02BMinimalFailureHandoff, V02BSealedTestPlan } from "../verification/planVerifier.js";
import { computeFileSha256Sync } from "./taskPrimitives.js";
import { readEvidenceJsonRecordSync } from "./reportValidation.js";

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

export type V02BReworkResolution =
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

export class TaskEvidenceAudit {
  constructor(readonly store: SqliteStateStore, readonly evidenceBaseDir: string) {}

  resolveTaskEvidenceDir(task: TaskRecord | null): string {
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

  getV02BCompletedAttempt(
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

  getV02BPersistedIndependence(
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

  getV02BValidatedPlan(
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

  getV02BValidatedCandidateBundle(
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

  verifyCandidateUpstreamEvidenceIntegrity(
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
}
