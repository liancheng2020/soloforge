import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot } from "../adapters/adapterCommon.js";
import { isShortModelAlias } from "../config/executionConfig.js";
import { resolveTaskPathPolicy } from "../workspace/pathPolicy.js";
import {
  isProjectProfileTask, parseProjectProfileBinding, validateProfileVerificationEvidenceContent,
} from "../verification/projectProfileVerifier.js";
import { redactText } from "../security/redaction.js";
import type {
  CandidateRecord, EvidenceRecord, EvidenceType, ExecutionAttemptRecord, ExecutionNodeRecord,
  RequirementVersionRecord, TaskDetailSnapshot, TaskRecord,
} from "../storage/stateTypes.js";
import { isIndependencePolicy, isRecord, isSafeRelativePosixPath, type IndependencePolicy } from "../types.js";
import {
  validateV02BDesignReportContent, validateV02BDeveloperReportContent,
  validateV02BReviewReportContent, validateV02BSealedTestPlanContent,
  validateV02BVerificationReportContent, type V02BIndependenceFacts,
} from "../orchestration/sealedPlan/contracts.js";
import type {
  V02BMinimalFailureHandoff, V02BSealedTestPlan, V02BVerificationReport,
} from "../verification/planVerifier.js";
import type { V02COrchestrator } from "../orchestration/fourRole/orchestrator.js";
import { isV02CFourRoleReport } from "../orchestration/fourRole/report.js";
import type {
  V02CDisagreementRecord, V02CFailureObservation, V02CFourRoleReport, V02CPlanRevisionRecord,
} from "../orchestration/fourRole/types.js";

export const MAX_RAW_EVIDENCE_BYTES = 8 * 1024 * 1024;

export interface SafeFileReadResult {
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

export interface CandidateDiffValidationResult {
  readonly valid: boolean;
  readonly code: string | null;
  readonly reason: string;
  readonly evidence: EvidenceRecord | null;
  readonly diffText: string | null;
  readonly disk: SafeFileReadResult | null;
}

export interface ValidatedEvidenceResult {
  readonly valid: boolean;
  readonly code: string | null;
  readonly reason: string;
  readonly disk: SafeFileReadResult;
  readonly parsedJson: Readonly<Record<string, unknown>> | null;
  readonly plan: V02BSealedTestPlan | null;
  readonly verificationReport: V02BVerificationReport | null;
  readonly developerSessionId: string | null;
  readonly receivedReworkHandoff: V02BMinimalFailureHandoff | null;
  readonly reviewDeliveryEligible: boolean | null;
  readonly collabReport: V02CFourRoleReport | null;
  readonly supersededByRequirementUpgrade: boolean;
}

export interface EvidenceValidationContext {
  readonly task: TaskRecord;
  readonly detail: TaskDetailSnapshot;
  readonly orchestrator: V02COrchestrator;
  readonly reqByVersion: ReadonlyMap<number, RequirementVersionRecord>;
  readonly nodeById: ReadonlyMap<string, ExecutionNodeRecord>;
  readonly attemptById: ReadonlyMap<string, ExecutionAttemptRecord>;
  readonly candidateById: ReadonlyMap<string, CandidateRecord>;
  readonly planRevisions: readonly V02CPlanRevisionRecord[];
  readonly diskCache: Map<string, SafeFileReadResult>;
  readonly resultCache: Map<string, ValidatedEvidenceResult>;
  readonly diffCache: Map<string, CandidateDiffValidationResult>;
}

export interface TesterPlanPairValidationInput {
  readonly task: TaskRecord;
  readonly req: RequirementVersionRecord | null;
  readonly planEv: EvidenceRecord;
  readonly casesEv: EvidenceRecord | null;
  readonly node: ExecutionNodeRecord | null;
  readonly attempt: ExecutionAttemptRecord | null;
  readonly matchingRevisions: readonly V02CPlanRevisionRecord[];
  readonly allowSuperseded?: boolean;
  readonly diskCache?: Map<string, SafeFileReadResult>;
}

export interface TesterPlanPairValidationResult {
  readonly valid: boolean;
  readonly code: string | null;
  readonly reason: string;
  readonly parsedJson: Readonly<Record<string, unknown>> | null;
  readonly plan: V02BSealedTestPlan | null;
  readonly planDisk: SafeFileReadResult | null;
  readonly casesDisk: SafeFileReadResult | null;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function parseJsonObject(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readSafeEvidenceFile(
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
    const segment = segments[i];
    if (segment === undefined) break;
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

function cachedDiskRead(
  evidenceBaseDir: string,
  relPath: string,
  expectedSha256: string,
  cache?: Map<string, SafeFileReadResult>,
): SafeFileReadResult {
  const key = `${relPath}::${expectedSha256}`;
  if (cache !== undefined) {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
  }
  const result = readSafeEvidenceFile(evidenceBaseDir, relPath, expectedSha256);
  if (cache !== undefined) cache.set(key, result);
  return result;
}

export function derivePersistedIndependenceFacts(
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

// A completed supplement remains the newest plan even if its revision row was lost.
// Keep its version for diagnostics, but never authorize without the matching revision.
export function resolveLatestTesterPlan(
  requirementVersion: number,
  nodes: readonly ExecutionNodeRecord[],
  evidences: readonly EvidenceRecord[],
  revisions: readonly V02CPlanRevisionRecord[],
): { version: string | null; revision: V02CPlanRevisionRecord | null; round: number } {
  const completed = nodes.filter(n =>
    n.requirementVersion === requirementVersion && n.nodeType === "test_plan" && n.status === "completed",
  );
  const plans = evidences.filter(e => e.requirementVersion === requirementVersion && e.evidenceType === "test_plan");
  const records = revisions.filter(r => r.requirementVersion === requirementVersion);
  let round = 0;
  for (const node of completed) round = Math.max(round, node.round);
  for (const record of records) round = Math.max(round, record.revision);
  for (const plan of plans) {
    const declared = plan.summary["planRevision"];
    if (typeof declared === "number" && Number.isSafeInteger(declared)) round = Math.max(round, declared);
  }
  const current = records.filter(r => r.revision === round);
  const revision = current.length === 1 ? current[0] ?? null : null;
  const nodeIds = new Set(completed.filter(n => n.round === round).map(n => n.nodeId));
  const evidence = plans.find(e => e.nodeId !== null && nodeIds.has(e.nodeId))
    ?? plans.find(e => e.summary["planRevision"] === round);
  return { version: revision?.verificationPlanVersion ?? evidence?.verificationPlanVersion ?? null, revision, round };
}

function hasNonEmptyId(value: string | null): value is string {
  return value !== null && value.trim().length > 0;
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function validateTesterPlanPair(
  input: TesterPlanPairValidationInput,
): TesterPlanPairValidationResult {
  const { task, req, planEv, casesEv, node, attempt, matchingRevisions, diskCache } = input;
  const allowSuperseded = input.allowSuperseded === true;
  const fail = (
    code: string,
    reason: string,
    planDisk: SafeFileReadResult | null = null,
    casesDisk: SafeFileReadResult | null = null,
  ): TesterPlanPairValidationResult => ({
    valid: false,
    code,
    reason: redactText(reason),
    parsedJson: null,
    plan: null,
    planDisk,
    casesDisk,
  });

  if (planEv.taskId !== task.taskId || planEv.evidenceType !== "test_plan") {
    return fail("test_plan_mismatch", "测试方案证据类型或归属任务与当前任务不一致。");
  }
  if (!planEv.valid && !allowSuperseded) {
    return fail("test_plan_invalid", "测试方案登记证据在数据库中已标记为无效。");
  }
  if (!hasNonEmptyId(planEv.verificationPlanVersion)) {
    return fail("test_plan_version_missing", "测试方案证据缺少有效的 verificationPlanVersion。");
  }
  if (!hasNonEmptyId(planEv.nodeId) || !hasNonEmptyId(planEv.attemptId)) {
    return fail("test_plan_unbound", "测试方案证据缺少有效的 Tester 节点或执行尝试绑定（禁止空 nodeId/attemptId）。");
  }
  if (
    node === null ||
    node.nodeId !== planEv.nodeId ||
    node.taskId !== task.taskId ||
    node.nodeType !== "test_plan" ||
    node.role !== "tester" ||
    node.requirementVersion !== planEv.requirementVersion ||
    node.activeAttemptId !== null ||
    (node.status !== "completed" && !(allowSuperseded && node.status === "superseded"))
  ) {
    return fail("test_plan_node_mismatch", "测试方案未绑定到已完成且有效的 Tester test_plan 节点。");
  }
  if (
    attempt === null ||
    attempt.attemptId !== planEv.attemptId ||
    attempt.taskId !== task.taskId ||
    attempt.nodeId !== node.nodeId ||
    attempt.role !== "tester" ||
    attempt.requirementVersion !== planEv.requirementVersion ||
    attempt.round !== node.round ||
    attempt.inputVersion !== node.inputVersion ||
    attempt.status !== "completed" ||
    !attempt.artifactSealed ||
    attempt.exitConfirmed !== true
  ) {
    return fail("test_plan_attempt_mismatch", "测试方案未绑定到已完成、已封存且确认退出的 Tester 执行尝试。");
  }

  const planDisk = cachedDiskRead(task.evidenceDir, planEv.filePath, planEv.contentSha256, diskCache);
  if (!planDisk.ok || planDisk.text === null) {
    return fail(
      planDisk.symlinkRejected ? "evidence_symlink_rejected" : "test_plan_disk_invalid",
      planDisk.reason,
      planDisk,
    );
  }
  const parsed = parseJsonObject(planDisk.text);
  if (parsed === null) {
    return fail("test_plan_malformed", "测试方案 JSON 格式损坏。", planDisk);
  }
  const pathPolicy = resolveTaskPathPolicy(task);
  const checked = validateV02BSealedTestPlanContent(parsed, {
    sourceMode: task.configSnapshot["sourceMode"],
    taskId: task.taskId,
    requirementVersion: planEv.requirementVersion,
    requirementDigest: req?.requirementDigest ?? null,
    baselineRef: task.baselineRef,
    expectedPlanVersion: planEv.verificationPlanVersion,
    expectedAllowedPaths: pathPolicy.allowedPaths,
    expectedProtectedPaths: pathPolicy.protectedPaths,
    ...(req !== null && req.acceptanceCriteria.length > 0
      ? { expectedCriteriaIds: req.acceptanceCriteria.map((item) => item.id.trim()) }
      : {}),
  });
  if (!checked.ok || checked.plan === undefined) {
    return fail(
      checked.ok ? "test_plan_invalid" : checked.failureCode,
      checked.ok ? "测试方案结构缺失。" : `测试方案合同校验失败：${checked.reason}`,
      planDisk,
    );
  }
  const plan = checked.plan;
  const planRevision = plan.planRevision ?? 1;
  if (node.round !== planRevision) {
    return fail("test_plan_node_mismatch", "测试方案修订轮次与绑定的 Tester test_plan 节点轮次不一致。", planDisk);
  }

  if (task.workflowMode === "four_role_v02c") {
    if (matchingRevisions.length === 0) {
      return fail("test_plan_revision_missing", "缺少与当前测试方案对应的持久化方案修订记录（v02c_plan_revisions）。", planDisk);
    }
    if (matchingRevisions.length > 1) {
      return fail("test_plan_revision_conflict", "存在多条冲突的测试方案修订记录（v02c_plan_revisions）。", planDisk);
    }
    const rev = matchingRevisions[0];
    const expectedCaseIds = plan.expectedCases.map((item) => item.caseId);
    if (
      rev === undefined ||
      rev.taskId !== task.taskId ||
      rev.requirementVersion !== planEv.requirementVersion ||
      rev.verificationPlanVersion !== plan.verificationPlanVersion ||
      rev.planEvidenceId !== planEv.evidenceId ||
      rev.revision !== planRevision ||
      rev.previousPlanVersion !== (plan.previousPlanVersion ?? null) ||
      rev.testerSessionId !== plan.testerSessionId ||
      !stringArraysEqual(rev.caseIds, expectedCaseIds)
    ) {
      return fail(
        "test_plan_revision_mismatch",
        "测试方案与持久化方案修订记录（planEvidenceId / revision / testerSessionId / caseIds）不一致。",
        planDisk,
      );
    }
  }

  if (casesEv === null) {
    return fail("independent_cases_missing", "测试方案缺少关联的 independent_cases 登记证据。", planDisk);
  }
  if (casesEv.taskId !== task.taskId || casesEv.evidenceType !== "independent_cases") {
    return fail("independent_cases_mismatch", "关联独立用例证据类型或归属任务与当前任务不一致。", planDisk);
  }
  if (!casesEv.valid && !allowSuperseded) {
    return fail("independent_cases_invalid", "关联的 independent_cases 登记证据已标记为无效。", planDisk);
  }
  if (!hasNonEmptyId(casesEv.nodeId) || !hasNonEmptyId(casesEv.attemptId)) {
    return fail("independent_cases_unbound", "独立用例脚本缺少有效的 Tester 节点或执行尝试绑定（禁止空 nodeId/attemptId）。", planDisk);
  }
  if (
    casesEv.nodeId !== planEv.nodeId ||
    casesEv.attemptId !== planEv.attemptId ||
    casesEv.requirementVersion !== planEv.requirementVersion ||
    casesEv.verificationPlanVersion !== plan.verificationPlanVersion
  ) {
    return fail(
      "independent_cases_identity_mismatch",
      "独立用例脚本绑定的执行节点、执行尝试、需求版本或方案版本与 Tester 测试方案不一致。",
      planDisk,
    );
  }
  if (casesEv.filePath !== plan.casesScriptPath || casesEv.contentSha256 !== plan.casesSha256) {
    return fail("independent_cases_mismatch", "独立用例脚本路径或摘要与封存测试方案不一致。", planDisk);
  }
  if (
    attempt.artifactRefs["planPath"] !== planEv.filePath ||
    attempt.artifactRefs["casesScriptPath"] !== casesEv.filePath
  ) {
    return fail("test_plan_artifacts_mismatch", "Tester 执行尝试封存的方案或用例路径与登记证据不一致。", planDisk);
  }
  const casesDisk = cachedDiskRead(task.evidenceDir, casesEv.filePath, casesEv.contentSha256, diskCache);
  if (!casesDisk.ok || casesDisk.actualSha256 !== plan.casesSha256) {
    return fail(
      casesDisk.symlinkRejected ? "evidence_symlink_rejected" : "independent_cases_disk_invalid",
      casesDisk.ok ? "独立用例脚本磁盘 SHA-256 与封存测试方案不一致。" : casesDisk.reason,
      planDisk,
      casesDisk,
    );
  }
  return {
    valid: true,
    code: null,
    reason: "ok",
    parsedJson: parsed,
    plan,
    planDisk,
    casesDisk,
  };
}

export function createEvidenceValidationContext(
  task: TaskRecord,
  detail: TaskDetailSnapshot,
  orchestrator: V02COrchestrator,
  planRevisions?: readonly V02CPlanRevisionRecord[],
): EvidenceValidationContext {
  return {
    task,
    detail,
    orchestrator,
    reqByVersion: new Map(detail.requirementVersions.map((item) => [item.version, item])),
    nodeById: new Map(detail.nodes.map((item) => [item.nodeId, item])),
    attemptById: new Map(detail.attempts.map((item) => [item.attemptId, item])),
    candidateById: new Map(detail.candidates.map((item) => [item.candidateId, item])),
    planRevisions: planRevisions ?? orchestrator.store.listV02CPlanRevisions(task.taskId),
    diskCache: new Map(),
    resultCache: new Map(),
    diffCache: new Map(),
  };
}

export function validateCandidateDiffEvidence(
  task: TaskRecord,
  candidate: CandidateRecord,
  evidences: readonly EvidenceRecord[],
  diskCache?: Map<string, SafeFileReadResult>,
  reqByVersion?: ReadonlyMap<number, RequirementVersionRecord>,
): CandidateDiffValidationResult {
  if (candidate.taskId !== task.taskId) {
    return {
      valid: false,
      code: "candidate_cross_task",
      reason: "候选归属任务与当前任务不一致。",
      evidence: null,
      diffText: null,
      disk: null,
    };
  }
  const matches = evidences.filter(
    (ev) => ev.evidenceType === "candidate_diff" && ev.candidateId === candidate.candidateId,
  );
  if (matches.length === 0) {
    return {
      valid: false,
      code: "candidate_diff_evidence_missing",
      reason: `候选 ${candidate.candidateId} 缺少已登记的 candidate_diff 证据记录，拒绝采信未登记 Diff 文件。`,
      evidence: null,
      diffText: null,
      disk: null,
    };
  }
  if (matches.length > 1) {
    return {
      valid: false,
      code: "candidate_diff_evidence_conflict",
      reason: `候选 ${candidate.candidateId} 存在 ${String(matches.length)} 条冲突的 candidate_diff 登记证据，无法确定唯一有效差异。`,
      evidence: null,
      diffText: null,
      disk: null,
    };
  }
  const diffEv = matches[0];
  if (diffEv === undefined) {
    return {
      valid: false,
      code: "candidate_diff_evidence_missing",
      reason: `候选 ${candidate.candidateId} 缺少已登记的 candidate_diff 证据记录。`,
      evidence: null,
      diffText: null,
      disk: null,
    };
  }
  if (diffEv.taskId !== task.taskId) {
    return {
      valid: false,
      code: "candidate_diff_evidence_mismatch",
      reason: "candidate_diff 登记证据归属任务与当前任务不一致。",
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  const req = reqByVersion?.get(candidate.requirementVersion);
  const supersededReq = candidate.requirementVersion < task.currentRequirementVersion && (req === undefined || req.status === "superseded");
  if (!diffEv.valid && !supersededReq) {
    return {
      valid: false,
      code: "candidate_diff_evidence_invalid",
      reason: `候选 ${candidate.candidateId} 的 candidate_diff 登记证据已被标记为无效。`,
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  if (diffEv.candidateDigest !== candidate.candidateDigest) {
    return {
      valid: false,
      code: "candidate_diff_evidence_mismatch",
      reason: `候选 ${candidate.candidateId} 的 candidate_diff 登记摘要与候选 candidateDigest 不一致。`,
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  if (diffEv.requirementVersion !== candidate.requirementVersion) {
    return {
      valid: false,
      code: "candidate_diff_evidence_mismatch",
      reason: `候选 ${candidate.candidateId} 的 candidate_diff 需求版本与候选不一致。`,
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  if (diffEv.nodeId !== candidate.nodeId || diffEv.attemptId !== candidate.attemptId) {
    return {
      valid: false,
      code: "candidate_diff_evidence_mismatch",
      reason: `候选 ${candidate.candidateId} 的 candidate_diff 节点或尝试绑定与开发尝试不一致。`,
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  if (diffEv.filePath !== candidate.diffPath) {
    return {
      valid: false,
      code: "candidate_diff_evidence_mismatch",
      reason: `候选 ${candidate.candidateId} 的 candidate_diff 文件路径与候选记录不一致。`,
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  if (diffEv.contentSha256 !== candidate.diffSha256) {
    return {
      valid: false,
      code: "candidate_diff_evidence_mismatch",
      reason: `候选 ${candidate.candidateId} 的 candidate_diff 内容 SHA-256 与候选记录不一致。`,
      evidence: diffEv,
      diffText: null,
      disk: null,
    };
  }
  const disk = cachedDiskRead(task.evidenceDir, diffEv.filePath, diffEv.contentSha256, diskCache);
  if (!disk.ok || disk.text === null || disk.actualSha256 !== candidate.diffSha256) {
    return {
      valid: false,
      code: disk.symlinkRejected ? "evidence_symlink_rejected" : "candidate_diff_disk_invalid",
      reason: redactText(disk.ok ? "候选 Diff 磁盘摘要与候选记录不一致。" : disk.reason),
      evidence: diffEv,
      diffText: null,
      disk,
    };
  }
  return {
    valid: true,
    code: null,
    reason: "ok",
    evidence: diffEv,
    diffText: disk.text,
    disk,
  };
}

export function getCachedCandidateDiffValidation(
  ctx: EvidenceValidationContext,
  candidate: CandidateRecord,
): CandidateDiffValidationResult {
  const hit = ctx.diffCache.get(candidate.candidateId);
  if (hit !== undefined) return hit;
  const result = validateCandidateDiffEvidence(
    ctx.task,
    candidate,
    ctx.detail.evidences,
    ctx.diskCache,
    ctx.reqByVersion,
  );
  ctx.diffCache.set(candidate.candidateId, result);
  return result;
}

function emptyFailure(
  code: string,
  reason: string,
  disk: SafeFileReadResult,
  supersededByRequirementUpgrade: boolean,
): ValidatedEvidenceResult {
  return {
    valid: false,
    code,
    reason: redactText(reason),
    disk,
    parsedJson: null,
    plan: null,
    verificationReport: null,
    developerSessionId: null,
    receivedReworkHandoff: null,
    reviewDeliveryEligible: null,
    collabReport: null,
    supersededByRequirementUpgrade,
  };
}

function okResult(
  disk: SafeFileReadResult,
  supersededByRequirementUpgrade: boolean,
  extras: Partial<{
    readonly parsedJson: Readonly<Record<string, unknown>> | null;
    readonly plan: V02BSealedTestPlan | null;
    readonly verificationReport: V02BVerificationReport | null;
    readonly developerSessionId: string | null;
    readonly receivedReworkHandoff: V02BMinimalFailureHandoff | null;
    readonly reviewDeliveryEligible: boolean | null;
    readonly collabReport: V02CFourRoleReport | null;
  }> = {},
): ValidatedEvidenceResult {
  return {
    valid: true,
    code: null,
    reason: "ok",
    disk,
    parsedJson: extras.parsedJson ?? null,
    plan: extras.plan ?? null,
    verificationReport: extras.verificationReport ?? null,
    developerSessionId: extras.developerSessionId ?? null,
    receivedReworkHandoff: extras.receivedReworkHandoff ?? null,
    reviewDeliveryEligible: extras.reviewDeliveryEligible ?? null,
    collabReport: extras.collabReport ?? null,
    supersededByRequirementUpgrade,
  };
}

export function validateRegisteredEvidence(
  ctx: EvidenceValidationContext,
  ev: EvidenceRecord,
): ValidatedEvidenceResult {
  const cached = ctx.resultCache.get(ev.evidenceId);
  if (cached !== undefined) return cached;

  const result = validateRegisteredEvidenceUncached(ctx, ev);
  ctx.resultCache.set(ev.evidenceId, result);
  return result;
}

function validateRegisteredEvidenceUncached(
  ctx: EvidenceValidationContext,
  ev: EvidenceRecord,
): ValidatedEvidenceResult {
  const { task, detail, orchestrator, reqByVersion, nodeById, attemptById, candidateById } = ctx;
  const disk = cachedDiskRead(task.evidenceDir, ev.filePath, ev.contentSha256, ctx.diskCache);
  const req = reqByVersion.get(ev.requirementVersion);
  const supersededByRequirementUpgrade =
    !ev.valid && ev.requirementVersion < task.currentRequirementVersion && req?.status === "superseded";

  if (ev.taskId !== task.taskId) {
    return emptyFailure("evidence_cross_task", "证据记录归属任务与当前任务不一致。", disk, supersededByRequirementUpgrade);
  }
  if (!ev.valid && !supersededByRequirementUpgrade) {
    return emptyFailure("evidence_invalid_record", "证据记录在数据库中已标记为无效。", disk, supersededByRequirementUpgrade);
  }
  if (ev.nodeId !== null) {
    const node = nodeById.get(ev.nodeId);
    if (node === undefined || node.taskId !== task.taskId || node.requirementVersion !== ev.requirementVersion) {
      return emptyFailure("evidence_node_mismatch", "证据绑定的执行节点缺失或与任务/需求版本不一致。", disk, supersededByRequirementUpgrade);
    }
  }
  if (ev.attemptId !== null) {
    const attempt = attemptById.get(ev.attemptId);
    if (
      attempt === undefined ||
      attempt.taskId !== task.taskId ||
      (ev.nodeId !== null && attempt.nodeId !== ev.nodeId)
    ) {
      return emptyFailure("evidence_attempt_mismatch", "证据绑定的执行尝试缺失或与执行节点不一致。", disk, supersededByRequirementUpgrade);
    }
  }
  if (ev.candidateId !== null) {
    const cand = candidateById.get(ev.candidateId);
    if (
      cand === undefined ||
      cand.taskId !== task.taskId ||
      cand.requirementVersion !== ev.requirementVersion ||
      ev.candidateDigest !== cand.candidateDigest
    ) {
      return emptyFailure("evidence_candidate_mismatch", "证据绑定的候选标识、候选摘要或需求版本与候选记录不一致。", disk, supersededByRequirementUpgrade);
    }
  }
  if (!disk.ok || disk.text === null) {
    return emptyFailure(
      disk.symlinkRejected ? "evidence_symlink_rejected" : "evidence_disk_invalid",
      disk.reason,
      disk,
      supersededByRequirementUpgrade,
    );
  }

  switch (ev.evidenceType) {
    case "candidate_diff": {
      if (ev.candidateId === null) {
        return emptyFailure("candidate_diff_evidence_mismatch", "candidate_diff 证据缺少 candidateId 绑定。", disk, supersededByRequirementUpgrade);
      }
      const candidate = candidateById.get(ev.candidateId);
      if (candidate === undefined) {
        return emptyFailure("candidate_diff_evidence_mismatch", "candidate_diff 证据绑定的候选不存在。", disk, supersededByRequirementUpgrade);
      }
      const diffCheck = getCachedCandidateDiffValidation(ctx, candidate);
      if (!diffCheck.valid || diffCheck.evidence?.evidenceId !== ev.evidenceId) {
        return emptyFailure(
          diffCheck.code ?? "candidate_diff_evidence_mismatch",
          diffCheck.valid ? "candidate_diff 证据与候选唯一登记记录不一致。" : diffCheck.reason,
          disk,
          supersededByRequirementUpgrade,
        );
      }
      return okResult(disk, supersededByRequirementUpgrade);
    }

    case "design_report": {
      const parsed = parseJsonObject(disk.text);
      if (parsed === null) {
        return emptyFailure("design_report_malformed", "设计报告 JSON 格式损坏。", disk, supersededByRequirementUpgrade);
      }
      if (ev.nodeId === null || ev.attemptId === null) {
        return emptyFailure("design_report_unbound", "设计报告缺少节点或执行尝试绑定。", disk, supersededByRequirementUpgrade);
      }
      const node = nodeById.get(ev.nodeId);
      if (node === undefined || node.nodeType !== "design") {
        return emptyFailure("design_report_node_mismatch", "设计报告绑定的节点类型不是 design。", disk, supersededByRequirementUpgrade);
      }
      if (req === undefined || req.sourceDesignId === null) {
        return emptyFailure("design_report_requirement_missing", "缺少冻结需求记录或 sourceDesignId，无法核验设计报告。", disk, supersededByRequirementUpgrade);
      }
      const pathPolicy = resolveTaskPathPolicy(task);
      const checked = validateV02BDesignReportContent(parsed, {
        sourceMode: task.configSnapshot["sourceMode"],
        taskId: task.taskId,
        requirementVersion: ev.requirementVersion,
        baselineRef: task.baselineRef,
        rawRequirement: req.rawRequirement,
        requirementSummary: req.frozenRequirementSummary ?? "",
        acceptanceCriteria: req.acceptanceCriteria,
        sourceDesignId: req.sourceDesignId,
        expectedAllowedPaths: pathPolicy.allowedPaths,
        expectedProtectedPaths: pathPolicy.protectedPaths,
      });
      if (!checked.ok) {
        return emptyFailure(checked.failureCode, `设计报告合同校验失败：${checked.reason}`, disk, supersededByRequirementUpgrade);
      }
      return okResult(disk, supersededByRequirementUpgrade, { parsedJson: parsed });
    }

    case "test_plan": {
      if (!hasNonEmptyId(ev.verificationPlanVersion)) {
        return emptyFailure("test_plan_version_missing", "测试方案证据缺少 verificationPlanVersion。", disk, supersededByRequirementUpgrade);
      }
      const planSiblings = detail.evidences.filter(
        (item) =>
          item.evidenceType === "test_plan" &&
          item.requirementVersion === ev.requirementVersion &&
          item.verificationPlanVersion === ev.verificationPlanVersion,
      );
      if (planSiblings.length !== 1) {
        return emptyFailure("test_plan_conflict", "当前需求版本与方案版本存在多条冲突的 test_plan 登记证据。", disk, supersededByRequirementUpgrade);
      }
      const casesMatches = detail.evidences.filter(
        (item) =>
          item.evidenceType === "independent_cases" &&
          item.requirementVersion === ev.requirementVersion &&
          item.verificationPlanVersion === ev.verificationPlanVersion,
      );
      if (casesMatches.length > 1) {
        return emptyFailure(
          "independent_cases_conflict",
          "测试方案存在多条冲突的 independent_cases 登记证据。",
          disk,
          supersededByRequirementUpgrade,
        );
      }
      const matchingRevisions = ctx.planRevisions.filter(
        (rev) =>
          rev.taskId === task.taskId &&
          rev.requirementVersion === ev.requirementVersion &&
          rev.verificationPlanVersion === ev.verificationPlanVersion,
      );
      const pair = validateTesterPlanPair({
        task,
        req: req ?? null,
        planEv: ev,
        casesEv: casesMatches[0] ?? null,
        node: ev.nodeId !== null ? (nodeById.get(ev.nodeId) ?? null) : null,
        attempt: ev.attemptId !== null ? (attemptById.get(ev.attemptId) ?? null) : null,
        matchingRevisions,
        allowSuperseded: supersededByRequirementUpgrade,
        diskCache: ctx.diskCache,
      });
      if (!pair.valid || pair.plan === null) {
        return emptyFailure(
          pair.code ?? "test_plan_invalid",
          pair.reason,
          disk,
          supersededByRequirementUpgrade,
        );
      }
      return okResult(disk, supersededByRequirementUpgrade, { parsedJson: pair.parsedJson, plan: pair.plan });
    }

    case "independent_cases": {
      if (!hasNonEmptyId(ev.verificationPlanVersion)) {
        return emptyFailure("independent_cases_version_missing", "独立用例脚本缺少 verificationPlanVersion 绑定。", disk, supersededByRequirementUpgrade);
      }
      if (!hasNonEmptyId(ev.nodeId) || !hasNonEmptyId(ev.attemptId)) {
        return emptyFailure("independent_cases_unbound", "独立用例脚本缺少有效的 Tester 节点或执行尝试绑定（禁止空 nodeId/attemptId）。", disk, supersededByRequirementUpgrade);
      }
      const node = nodeById.get(ev.nodeId);
      if (
        node === undefined ||
        node.taskId !== task.taskId ||
        node.nodeType !== "test_plan" ||
        node.role !== "tester" ||
        node.requirementVersion !== ev.requirementVersion ||
        node.activeAttemptId !== null ||
        (node.status !== "completed" && !(supersededByRequirementUpgrade && node.status === "superseded"))
      ) {
        return emptyFailure("independent_cases_node_mismatch", "独立用例脚本未绑定到已完成且有效的 Tester test_plan 节点。", disk, supersededByRequirementUpgrade);
      }
      const attempt = attemptById.get(ev.attemptId);
      if (
        attempt === undefined ||
        attempt.taskId !== task.taskId ||
        attempt.nodeId !== node.nodeId ||
        attempt.role !== "tester" ||
        attempt.requirementVersion !== ev.requirementVersion ||
        attempt.status !== "completed" ||
        !attempt.artifactSealed ||
        attempt.exitConfirmed !== true
      ) {
        return emptyFailure("independent_cases_attempt_mismatch", "独立用例脚本未绑定到已完成、已封存且确认退出的 Tester 执行尝试。", disk, supersededByRequirementUpgrade);
      }
      const casesSiblings = detail.evidences.filter(
        (item) =>
          item.evidenceType === "independent_cases" &&
          item.requirementVersion === ev.requirementVersion &&
          item.verificationPlanVersion === ev.verificationPlanVersion,
      );
      if (casesSiblings.length !== 1) {
        return emptyFailure("independent_cases_conflict", "当前方案版本存在多条冲突的 independent_cases 登记证据。", disk, supersededByRequirementUpgrade);
      }
      const planMatches = detail.evidences.filter(
        (item) =>
          item.evidenceType === "test_plan" &&
          item.requirementVersion === ev.requirementVersion &&
          item.verificationPlanVersion === ev.verificationPlanVersion,
      );
      if (planMatches.length !== 1 || planMatches[0] === undefined) {
        return emptyFailure("test_plan_missing", "独立用例脚本缺少唯一对应的 test_plan 登记证据。", disk, supersededByRequirementUpgrade);
      }
      const planEv = planMatches[0];
      if (planEv.nodeId !== ev.nodeId || planEv.attemptId !== ev.attemptId) {
        return emptyFailure("independent_cases_identity_mismatch", "独立用例脚本的 Tester 节点或执行尝试绑定与 test_plan 不一致。", disk, supersededByRequirementUpgrade);
      }
      const planCheck = validateRegisteredEvidence(ctx, planEv);
      if (!planCheck.valid || planCheck.plan === null) {
        return emptyFailure(planCheck.code ?? "test_plan_invalid", `关联测试方案校验失败：${planCheck.reason}`, disk, supersededByRequirementUpgrade);
      }
      if (planCheck.plan.casesScriptPath !== ev.filePath || planCheck.plan.casesSha256 !== ev.contentSha256 || disk.actualSha256 !== planCheck.plan.casesSha256) {
        return emptyFailure("independent_cases_mismatch", "独立用例脚本路径或摘要与封存测试方案不一致。", disk, supersededByRequirementUpgrade);
      }
      return okResult(disk, supersededByRequirementUpgrade);
    }

    case "developer_report": {
      const parsed = parseJsonObject(disk.text);
      if (parsed === null) {
        return emptyFailure("developer_report_malformed", "开发报告 JSON 格式损坏。", disk, supersededByRequirementUpgrade);
      }
      if (ev.candidateId === null) {
        return emptyFailure("developer_report_unbound", "开发报告缺少 candidateId 绑定。", disk, supersededByRequirementUpgrade);
      }
      const candidate = candidateById.get(ev.candidateId);
      if (candidate === undefined) {
        return emptyFailure("developer_report_candidate_missing", "开发报告绑定的候选不存在。", disk, supersededByRequirementUpgrade);
      }
      if (
        ev.nodeId !== candidate.nodeId ||
        ev.attemptId !== candidate.attemptId ||
        ev.filePath !== candidate.reportPath
      ) {
        return emptyFailure("developer_report_binding_mismatch", "开发报告的节点、尝试或文件路径与候选记录不一致。", disk, supersededByRequirementUpgrade);
      }
      if (req === undefined || req.sourceDesignId === null) {
        return emptyFailure("developer_report_design_missing", "需求冻结设计标识缺失，无法校验开发报告。", disk, supersededByRequirementUpgrade);
      }
      let expectedHandoff: V02BMinimalFailureHandoff | null;
      try {
        expectedHandoff = orchestrator.resolveReworkHandoff(task.taskId, candidate.requirementVersion, candidate.round);
      } catch {
        return emptyFailure("rework_handoff_invalid", "返工前置失败证据缺失或已损坏，无法核验开发交接单。", disk, supersededByRequirementUpgrade);
      }
      const checked = validateV02BDeveloperReportContent(parsed, {
        sourceMode: task.configSnapshot["sourceMode"],
        taskId: task.taskId,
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
      if (!checked.ok) {
        return emptyFailure(checked.failureCode, `开发报告合同校验失败：${checked.reason}`, disk, supersededByRequirementUpgrade);
      }
      return okResult(disk, supersededByRequirementUpgrade, {
        parsedJson: parsed,
        developerSessionId: checked.developerSessionId ?? null,
        receivedReworkHandoff: checked.receivedReworkHandoff ?? null,
      });
    }

    case "verification_report": {
      const parsed = parseJsonObject(disk.text);
      if (parsed === null) {
        return emptyFailure("verification_report_malformed", "程序验证报告 JSON 格式损坏。", disk, supersededByRequirementUpgrade);
      }
      if (ev.candidateId === null || ev.nodeId === null || ev.attemptId === null || ev.verificationPlanVersion === null) {
        return emptyFailure("verification_report_unbound", "程序验证报告缺少候选、节点、尝试或测试方案绑定。", disk, supersededByRequirementUpgrade);
      }
      const candidate = candidateById.get(ev.candidateId);
      const node = nodeById.get(ev.nodeId);
      if (
        candidate === undefined ||
        node === undefined ||
        node.nodeType !== "verify" ||
        node.candidateId !== candidate.candidateId ||
        node.candidateDigest !== candidate.candidateDigest
      ) {
        return emptyFailure("verification_report_node_mismatch", "程序验证报告绑定的 verify 节点与候选或摘要不一致。", disk, supersededByRequirementUpgrade);
      }
      const planMatches = detail.evidences.filter(
        (item) =>
          item.evidenceType === "test_plan" &&
          item.requirementVersion === ev.requirementVersion &&
          item.verificationPlanVersion === ev.verificationPlanVersion,
      );
      if (planMatches.length !== 1 || planMatches[0] === undefined) {
        return emptyFailure(
          "test_plan_missing",
          planMatches.length === 0
            ? "程序验证报告对应的封存测试方案不存在。"
            : "程序验证报告存在多条冲突的封存测试方案记录。",
          disk,
          supersededByRequirementUpgrade,
        );
      }
      const planEv = planMatches[0];
      const planCheck = validateRegisteredEvidence(ctx, planEv);
      if (!planCheck.valid || planCheck.plan === null) {
        return emptyFailure("test_plan_invalid", `对应测试方案校验失败：${planCheck.reason}`, disk, supersededByRequirementUpgrade);
      }
      const checked = validateV02BVerificationReportContent(parsed, {
        taskId: task.taskId,
        candidate,
        plan: planCheck.plan,
        expectedReqVersion: candidate.requirementVersion,
        expectedNodeId: ev.nodeId,
        expectedAttemptId: ev.attemptId,
        expectedReportPath: ev.filePath,
        expectedTestPlanPath: planEv.filePath,
        expectedTestPlanSha256: planEv.contentSha256,
      });
      if (!checked.ok || checked.report === undefined) {
        return emptyFailure(
          checked.ok ? "verification_report_invalid" : checked.failureCode,
          checked.ok ? "验证报告结构缺失。" : `程序验证报告身份与合同校验失败：${checked.reason}`,
          disk,
          supersededByRequirementUpgrade,
        );
      }
      return okResult(disk, supersededByRequirementUpgrade, {
        parsedJson: parsed,
        verificationReport: checked.report,
      });
    }

    case "review_report": {
      const parsed = parseJsonObject(disk.text);
      if (parsed === null) {
        return emptyFailure("review_report_malformed", "审阅报告 JSON 格式损坏。", disk, supersededByRequirementUpgrade);
      }
      if (ev.candidateId === null || ev.nodeId === null || ev.attemptId === null || ev.verificationPlanVersion === null) {
        return emptyFailure("review_report_unbound", "审阅报告缺少候选、节点、尝试或测试方案绑定。", disk, supersededByRequirementUpgrade);
      }
      const candidate = candidateById.get(ev.candidateId);
      const node = nodeById.get(ev.nodeId);
      const revAttempt = attemptById.get(ev.attemptId) ?? null;
      if (
        candidate === undefined ||
        req === undefined ||
        node === undefined ||
        node.nodeType !== "review" ||
        node.candidateId !== candidate.candidateId ||
        node.candidateDigest !== candidate.candidateDigest
      ) {
        return emptyFailure("review_report_node_mismatch", "审阅报告绑定的 review 节点与候选或需求版本不一致。", disk, supersededByRequirementUpgrade);
      }
      const planMatches = detail.evidences.filter(
        (item) =>
          item.evidenceType === "test_plan" &&
          item.requirementVersion === ev.requirementVersion &&
          item.verificationPlanVersion === ev.verificationPlanVersion,
      );
      if (planMatches.length !== 1 || planMatches[0] === undefined) {
        return emptyFailure(
          "test_plan_missing",
          planMatches.length === 0
            ? "审阅报告对应的封存测试方案不存在。"
            : "审阅报告存在多条冲突的封存测试方案记录。",
          disk,
          supersededByRequirementUpgrade,
        );
      }
      const planEv = planMatches[0];
      const planCheck = validateRegisteredEvidence(ctx, planEv);
      if (!planCheck.valid || planCheck.plan === null) {
        return emptyFailure("test_plan_invalid", `审阅报告关联测试方案校验失败：${planCheck.reason}`, disk, supersededByRequirementUpgrade);
      }
      const devEv = detail.evidences.find(
        (item) =>
          item.evidenceType === "developer_report" &&
          item.candidateId === candidate.candidateId &&
          item.candidateDigest === candidate.candidateDigest &&
          item.requirementVersion === candidate.requirementVersion,
      );
      if (devEv === undefined) {
        return emptyFailure("developer_report_missing", "审阅报告关联的开发报告证据缺失。", disk, supersededByRequirementUpgrade);
      }
      const devCheck = validateRegisteredEvidence(ctx, devEv);
      if (!devCheck.valid || devCheck.developerSessionId === null) {
        return emptyFailure("developer_report_invalid", `审阅报告关联的开发报告校验失败：${devCheck.reason}`, disk, supersededByRequirementUpgrade);
      }
      const matchingVerEv = detail.evidences
        .filter(
          (item) =>
            item.evidenceType === "verification_report" &&
            item.candidateId === candidate.candidateId &&
            item.candidateDigest === candidate.candidateDigest &&
            item.requirementVersion === candidate.requirementVersion &&
            item.verificationPlanVersion === ev.verificationPlanVersion,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceId.localeCompare(b.evidenceId))
        .at(-1);
      if (matchingVerEv === undefined) {
        return emptyFailure("verification_report_missing", "审阅报告关联的程序验证报告证据缺失。", disk, supersededByRequirementUpgrade);
      }
      const verCheck = validateRegisteredEvidence(ctx, matchingVerEv);
      if (!verCheck.valid) {
        return emptyFailure("verification_report_invalid", `审阅报告关联的程序验证报告校验失败：${verCheck.reason}`, disk, supersededByRequirementUpgrade);
      }
      const devAttempt = attemptById.get(candidate.attemptId) ?? null;
      const independenceCheck = derivePersistedIndependenceFacts(task, devAttempt, revAttempt);
      if (!independenceCheck.ok) {
        return emptyFailure("independence_facts_invalid", independenceCheck.reason, disk, supersededByRequirementUpgrade);
      }
      const checked = validateV02BReviewReportContent(parsed, {
        projectTestCommand: parseProjectProfileBinding(task.configSnapshot)?.commands.test,
        sourceMode: task.configSnapshot["sourceMode"],
        taskId: task.taskId,
        candidate,
        frozenReq: req,
        expectedPlanVersion: planCheck.plan.verificationPlanVersion,
        expectedNodeId: ev.nodeId,
        expectedAttemptId: ev.attemptId,
        expectedReportPath: ev.filePath,
        expectedVerificationReportPath: matchingVerEv.filePath,
        expectedDeveloperSessionId: devCheck.developerSessionId,
        expectedTesterSessionId: planCheck.plan.testerSessionId,
        expectedIndependencePolicy: independenceCheck.policy,
        actualIndependenceFacts: independenceCheck.facts,
        claimedDeliveryEligible: false,
      });
      if (!checked.ok) {
        return emptyFailure(checked.failureCode, `审阅报告身份与合同校验失败：${checked.reason}`, disk, supersededByRequirementUpgrade);
      }
      return okResult(disk, supersededByRequirementUpgrade, {
        parsedJson: parsed,
        reviewDeliveryEligible: checked.deliveryEligible ?? false,
      });
    }

    case "profile_verification_evidence": {
      const parsed = parseJsonObject(disk.text);
      if (parsed === null) {
        return emptyFailure("profile_verification_evidence_malformed", "项目画像验证证据 JSON 格式损坏。", disk, supersededByRequirementUpgrade);
      }
      if (ev.candidateId === null || ev.nodeId === null || ev.attemptId === null || ev.verificationPlanVersion === null) {
        return emptyFailure("profile_verification_evidence_unbound", "项目画像验证证据缺少候选、节点、尝试或测试方案绑定。", disk, supersededByRequirementUpgrade);
      }
      const candidate = candidateById.get(ev.candidateId);
      const node = nodeById.get(ev.nodeId);
      if (
        candidate === undefined ||
        node === undefined ||
        node.nodeType !== "verify" ||
        node.candidateId !== candidate.candidateId ||
        node.candidateDigest !== candidate.candidateDigest
      ) {
        return emptyFailure("profile_verification_evidence_node_mismatch", "项目画像验证证据绑定的 verify 节点与候选或摘要不一致。", disk, supersededByRequirementUpgrade);
      }
      const projectProfile = parseProjectProfileBinding(task.configSnapshot);
      if (projectProfile === null) {
        return emptyFailure("profile_verification_evidence_unbound", "项目档案不可用。", disk, supersededByRequirementUpgrade);
      }
      const matchingVerEv = detail.evidences
        .filter(
          (item) =>
            item.evidenceType === "verification_report" &&
            item.nodeId === ev.nodeId &&
            item.attemptId === ev.attemptId &&
            item.candidateId === candidate.candidateId &&
            item.candidateDigest === candidate.candidateDigest &&
            item.requirementVersion === candidate.requirementVersion &&
            item.verificationPlanVersion === ev.verificationPlanVersion,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceId.localeCompare(b.evidenceId))
        .at(-1);
      if (matchingVerEv === undefined) {
        return emptyFailure("verification_report_missing", "项目画像验证证据缺少同节点/尝试的 verification_report 绑定。", disk, supersededByRequirementUpgrade);
      }
      const verCheck = validateRegisteredEvidence(ctx, matchingVerEv);
      if (!verCheck.valid || verCheck.verificationReport === null) {
        return emptyFailure("verification_report_invalid", `项目画像验证证据关联的程序验证报告校验失败：${verCheck.reason}`, disk, supersededByRequirementUpgrade);
      }
      const checked = validateProfileVerificationEvidenceContent(parsed, {
        commands: projectProfile.commands,
        taskId: task.taskId,
        projectId: projectProfile.projectId,
        baselineSha: projectProfile.baselineSha,
        requirementVersion: candidate.requirementVersion,
        verificationPlanVersion: ev.verificationPlanVersion,
        verifyId: verCheck.verificationReport.verifyId,
        nodeId: ev.nodeId,
        attemptId: ev.attemptId,
        candidateId: candidate.candidateId,
        candidateDigest: candidate.candidateDigest,
        diffSha256: candidate.diffSha256,
        snapshotSha256: candidate.snapshotSha256,
        expectedPassed: verCheck.verificationReport.passed,
      });
      if (!checked.ok) {
        return emptyFailure(
          "profile_verification_evidence_invalid",
          `项目画像验证证据身份与树摘要校验失败：${checked.reason}`,
          disk,
          supersededByRequirementUpgrade,
        );
      }
      return okResult(disk, supersededByRequirementUpgrade, {
        parsedJson: parsed,
      });
    }

    case "collab_report": {
      const parsed = parseJsonObject(disk.text);
      const reportReqVersion = parsed !== null && typeof parsed["requirementVersion"] === "number" ? parsed["requirementVersion"] : null;
      const reportReq = reportReqVersion !== null ? reqByVersion.get(reportReqVersion) : undefined;
      const expectedCriteriaIds =
        reportReq !== undefined && reportReq.acceptanceCriteria.length > 0
          ? reportReq.acceptanceCriteria.map((item) => item.id.trim())
          : undefined;
      if (
        parsed === null ||
        !isV02CFourRoleReport(
          parsed,
          expectedCriteriaIds !== undefined ? { expectedCriteriaIds } : undefined,
        )
      ) {
        return emptyFailure("collab_report_invalid", "汇总报告结构或验收标准条目校验失败。", disk, supersededByRequirementUpgrade);
      }
      if (parsed.taskId !== task.taskId) {
        return emptyFailure("collab_report_task_mismatch", "汇总报告 taskId 与当前任务不一致。", disk, supersededByRequirementUpgrade);
      }
      const rawV02c = task.configSnapshot["v02c"];
      const persistedScenario = isRecord(rawV02c) && typeof rawV02c["scenario"] === "string" ? rawV02c["scenario"] : null;
      if (persistedScenario !== null && parsed.scenario !== persistedScenario) {
        return emptyFailure("collab_report_scenario_mismatch", "汇总报告场景与任务冻结快照不一致。", disk, supersededByRequirementUpgrade);
      }
      const expectedCollabId = ev.summary["collabId"];
      if (typeof expectedCollabId === "string" && parsed.collabId !== expectedCollabId) {
        return emptyFailure("collab_report_id_mismatch", "汇总报告 collabId 与登记摘要不一致。", disk, supersededByRequirementUpgrade);
      }
      if (parsed.finalCandidateId !== null && parsed.verificationPlanVersion !== null) {
        const matchingRevEv = detail.evidences
          .filter(
            (item) =>
              item.evidenceType === "review_report" &&
              item.candidateId === parsed.finalCandidateId &&
              item.requirementVersion === parsed.requirementVersion &&
              item.verificationPlanVersion === parsed.verificationPlanVersion,
          )
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceId.localeCompare(b.evidenceId))
          .at(-1);
        if (matchingRevEv !== undefined) {
          const revCheck = validateRegisteredEvidence(ctx, matchingRevEv);
          const revCriteria = revCheck.valid && isRecord(revCheck.parsedJson) && Array.isArray(revCheck.parsedJson["criteriaResults"])
            ? revCheck.parsedJson["criteriaResults"]
            : null;
          if (revCriteria !== null && (parsed.deliveryEligible || parsed.criteriaResults.length > 0)) {
            const matchesReview =
              parsed.criteriaResults.length === revCriteria.length &&
              parsed.criteriaResults.every((item, idx) => {
                const revItem = revCriteria[idx];
                return (
                  isRecord(revItem) &&
                  revItem["id"] === item.id &&
                  revItem["status"] === item.status
                );
              });
            if (!matchesReview) {
              return emptyFailure(
                "collab_report_criteria_mismatch",
                "汇总报告的验收标准逐条结果与独立审阅报告不一致。",
                disk,
                supersededByRequirementUpgrade,
              );
            }
          }
        }
      }
      return okResult(disk, supersededByRequirementUpgrade, { parsedJson: parsed, collabReport: parsed });
    }

    case "baseline_verifier":
    case "candidate_verifier":
    case "clean_replay_verifier": {
      if (ev.filePath.endsWith(".json")) {
        const parsed = parseJsonObject(disk.text);
        if (parsed === null) {
          return emptyFailure("verifier_report_malformed", "验证器报告 JSON 格式损坏。", disk, supersededByRequirementUpgrade);
        }
        if (typeof parsed["taskId"] === "string" && parsed["taskId"] !== task.taskId) {
          return emptyFailure("verifier_report_task_mismatch", "验证器报告 taskId 与当前任务不一致。", disk, supersededByRequirementUpgrade);
        }
        if (ev.candidateId !== null && typeof parsed["candidateId"] === "string" && parsed["candidateId"] !== ev.candidateId) {
          return emptyFailure("verifier_report_candidate_mismatch", "验证器报告 candidateId 与登记候选不一致。", disk, supersededByRequirementUpgrade);
        }
        if (ev.candidateDigest !== null && typeof parsed["candidateDigest"] === "string" && parsed["candidateDigest"] !== ev.candidateDigest) {
          return emptyFailure("verifier_report_digest_mismatch", "验证器报告 candidateDigest 与登记候选摘要不一致。", disk, supersededByRequirementUpgrade);
        }
        return okResult(disk, supersededByRequirementUpgrade, { parsedJson: parsed });
      }
      return okResult(disk, supersededByRequirementUpgrade);
    }
  }
}

export type EvidenceAuditScope = "final_candidate_critical" | "historical_non_critical";
export type EvidenceDiagnosticIssueKind = "missing" | "corrupted" | "historical_invalid";

export interface TaskEvidenceAuditDiagnostic {
  readonly evidenceId: string;
  readonly evidenceType: EvidenceType;
  readonly requirementVersion: number;
  readonly candidateId: string | null;
  readonly verificationPlanVersion: string | null;
  readonly filePath: string;
  readonly valid: false;
  readonly scope: EvidenceAuditScope;
  readonly issueKind: EvidenceDiagnosticIssueKind;
  readonly affectedScopeLabel: string;
  readonly code: string;
  readonly reason: string;
}

export interface TaskEvidenceAudit {
  readonly currentPlanVersion: string | null;
  readonly total: number;
  readonly valid: number;
  readonly invalid: number;
  readonly criticalInvalidCount: number;
  readonly missingCount: number;
  readonly corruptedCount: number;
  readonly historicalInvalidCount: number;
  readonly criticalEvidenceIds: ReadonlySet<string>;
  readonly missingRequiredTypes: ReadonlySet<EvidenceType>;
  readonly missingCollabReport: boolean;
  readonly missingCurrentDesignReport: boolean;
  readonly missingCurrentTestPlan: boolean;
  readonly missingCurrentIndependentCases: boolean;
  readonly missingFinalDeveloperReport: boolean;
  readonly missingFinalVerificationReport: boolean;
  readonly missingFinalReviewReport: boolean;
  readonly finalCandidateDiffCheck: CandidateDiffValidationResult | null;
  readonly criticalFailure: { readonly code: string; readonly message: string } | null;
  readonly diagnostics: readonly TaskEvidenceAuditDiagnostic[];
  readonly validationByEvidenceId: ReadonlyMap<string, ValidatedEvidenceResult>;
  readonly collabReport: V02CFourRoleReport | null;
  readonly collabReportError: string | null;
  readonly designReportError: string | null;
}

export function auditTaskEvidences(
  ctx: EvidenceValidationContext,
  params: {
    readonly finalCandidate: CandidateRecord | null;
    readonly failureObservations: readonly V02CFailureObservation[];
    readonly disagreements: readonly V02CDisagreementRecord[];
  },
): TaskEvidenceAudit {
  const { task, detail } = ctx;
  const { finalCandidate, failureObservations, disagreements } = params;
  const reqVer = task.currentRequirementVersion;
  const latest = resolveLatestTesterPlan(reqVer, detail.nodes, detail.evidences, ctx.planRevisions);
  const currentReqLatestPlanVersion = latest.version;
  const currentReq = ctx.reqByVersion.get(reqVer);
  const taskClaimsComplete = task.status === "ready_for_delivery" || task.status === "completed";
  const criticalEvidenceIds = new Set<string>();

  let collabEv: EvidenceRecord | undefined;
  if (task.collabId !== null) {
    collabEv = detail.evidences
      .filter((ev) => ev.evidenceType === "collab_report" && ev.summary["collabId"] === task.collabId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.evidenceId.localeCompare(a.evidenceId))[0];
    if (collabEv !== undefined) criticalEvidenceIds.add(collabEv.evidenceId);
  } else if (taskClaimsComplete) {
    collabEv = detail.evidences
      .filter((ev) => ev.evidenceType === "collab_report")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.evidenceId.localeCompare(a.evidenceId))[0];
    if (collabEv !== undefined) criticalEvidenceIds.add(collabEv.evidenceId);
  }

  const currentDesignEv = detail.evidences
    .filter((ev) => ev.evidenceType === "design_report" && ev.requirementVersion === reqVer)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.evidenceId.localeCompare(a.evidenceId))[0];
  if (currentDesignEv !== undefined) criticalEvidenceIds.add(currentDesignEv.evidenceId);

  const latestCurrentPlanRev = latest.revision ?? undefined;
  if (latestCurrentPlanRev !== undefined) {
    const revPlanEv = detail.evidences.find((ev) => ev.evidenceId === latestCurrentPlanRev.planEvidenceId);
    if (revPlanEv !== undefined) criticalEvidenceIds.add(revPlanEv.evidenceId);
  }

  for (const ev of detail.evidences) {
    if (
      (ev.evidenceType === "test_plan" || ev.evidenceType === "independent_cases") &&
      ev.requirementVersion === reqVer &&
      (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion)
    ) {
      criticalEvidenceIds.add(ev.evidenceId);
    }
  }

  let priorFailureObs: V02CFailureObservation | undefined;
  let priorRejectionDisagreement: V02CDisagreementRecord | undefined;
  let prevFailVerEv: EvidenceRecord | undefined;
  let prevRejectRevEv: EvidenceRecord | undefined;
  if (finalCandidate !== null) {
    for (const ev of detail.evidences) {
      if (ev.candidateId !== finalCandidate.candidateId) continue;
      if (ev.evidenceType === "candidate_diff" || ev.evidenceType === "developer_report") {
        criticalEvidenceIds.add(ev.evidenceId);
      }
      if (
        (ev.evidenceType === "verification_report" ||
          ev.evidenceType === "profile_verification_evidence" ||
          ev.evidenceType === "review_report") &&
        ev.requirementVersion === reqVer &&
        (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion)
      ) {
        criticalEvidenceIds.add(ev.evidenceId);
      }
    }
    if (finalCandidate.round > 1) {
      priorFailureObs = failureObservations
        .filter((item) => item.requirementVersion === reqVer && item.developerRound === finalCandidate.round - 1)
        .at(-1);
      if (priorFailureObs !== undefined) {
        prevFailVerEv = detail.evidences.find(
          (ev) =>
            ev.evidenceType === "verification_report" &&
            ev.nodeId === priorFailureObs?.verificationNodeId &&
            ev.attemptId === priorFailureObs?.verificationAttemptId,
        );
        if (prevFailVerEv !== undefined) criticalEvidenceIds.add(prevFailVerEv.evidenceId);
      } else {
        priorRejectionDisagreement = disagreements.find(
          (item) =>
            item.requirementVersion === reqVer &&
            item.round === finalCandidate.round - 1 &&
            item.category === "implementation_defect" &&
            item.nextAction === "rework_developer_if_quota_allows",
        );
        if (priorRejectionDisagreement !== undefined) {
          prevRejectRevEv = detail.evidences.find(
            (ev) =>
              ev.evidenceType === "review_report" &&
              ev.requirementVersion === reqVer &&
              ev.attemptId === priorRejectionDisagreement?.attemptId &&
              ev.nodeId === priorRejectionDisagreement?.nodeId &&
              ev.candidateId === priorRejectionDisagreement?.candidateId,
          );
          if (prevRejectRevEv !== undefined) criticalEvidenceIds.add(prevRejectRevEv.evidenceId);
        }
      }
    }
  }

  const validationByEvidenceId = new Map<string, ValidatedEvidenceResult>();
  const diagnostics: TaskEvidenceAuditDiagnostic[] = [];
  const missingRequiredTypes = new Set<EvidenceType>();
  let validCount = 0;
  let criticalInvalidCount = 0;
  let missingCount = 0;
  let corruptedCount = 0;
  let historicalInvalidCount = 0;
  let firstCriticalFailure: { readonly code: string; readonly message: string } | null = null;

  const addMissingDiagnostic = (item: {
    readonly evidenceId: string;
    readonly evidenceType: EvidenceType;
    readonly requirementVersion: number;
    readonly candidateId: string | null;
    readonly verificationPlanVersion: string | null;
    readonly filePath: string;
    readonly affectedScopeLabel: string;
    readonly code: string;
    readonly reason: string;
  }): void => {
    const cleanReason = redactText(item.reason);
    criticalInvalidCount += 1;
    missingCount += 1;
    missingRequiredTypes.add(item.evidenceType);
    if (firstCriticalFailure === null) {
      firstCriticalFailure = { code: item.code, message: cleanReason };
    }
    diagnostics.push({
      evidenceId: item.evidenceId,
      evidenceType: item.evidenceType,
      requirementVersion: item.requirementVersion,
      candidateId: item.candidateId,
      verificationPlanVersion: item.verificationPlanVersion,
      filePath: item.filePath,
      valid: false,
      scope: "final_candidate_critical",
      issueKind: "missing",
      affectedScopeLabel: item.affectedScopeLabel,
      code: item.code,
      reason: cleanReason,
    });
  };

  for (const ev of detail.evidences) {
    const checked = validateRegisteredEvidence(ctx, ev);
    validationByEvidenceId.set(ev.evidenceId, checked);
    const isCritical = criticalEvidenceIds.has(ev.evidenceId);
    if (checked.valid) {
      validCount += 1;
    } else {
      if (isCritical) {
        criticalInvalidCount += 1;
        corruptedCount += 1;
        if (firstCriticalFailure === null) {
          firstCriticalFailure = {
            code: checked.code ?? "critical_evidence_integrity_failed",
            message: checked.reason,
          };
        }
      } else {
        historicalInvalidCount += 1;
      }
      const affectedScopeLabel = isCritical
        ? `当前最终候选必要证据链（${ev.evidenceType}${ev.candidateId !== null ? ` · ${ev.candidateId}` : ""}）`
        : `历史非必要证据（R${String(ev.requirementVersion)}${ev.candidateId !== null ? ` · ${ev.candidateId}` : ""}${ev.verificationPlanVersion !== null ? ` · ${ev.verificationPlanVersion}` : ""}）`;
      diagnostics.push({
        evidenceId: ev.evidenceId,
        evidenceType: ev.evidenceType,
        requirementVersion: ev.requirementVersion,
        candidateId: ev.candidateId,
        verificationPlanVersion: ev.verificationPlanVersion,
        filePath: ev.filePath,
        valid: false,
        scope: isCritical ? "final_candidate_critical" : "historical_non_critical",
        issueKind: isCritical ? "corrupted" : "historical_invalid",
        affectedScopeLabel,
        code: checked.code ?? "evidence_integrity_failed",
        reason: checked.reason,
      });
    }
  }

  // Expected required evidence presence checks based on lifecycle, current requirement, plan & final candidate
  let missingCollabReport = false;
  let missingCurrentDesignReport = false;
  let missingCurrentTestPlan = false;
  let missingCurrentIndependentCases = false;
  let missingFinalDeveloperReport = false;
  let missingFinalVerificationReport = false;
  let missingFinalReviewReport = false;

  let collabReport: V02CFourRoleReport | null = null;
  let collabReportError: string | null = null;
  const collabRequired = task.collabId !== null || taskClaimsComplete;
  if (collabEv !== undefined) {
    const collabCheck = validationByEvidenceId.get(collabEv.evidenceId);
    if (collabCheck !== undefined && collabCheck.valid && collabCheck.collabReport !== null) {
      collabReport = collabCheck.collabReport;
    } else {
      collabReportError = collabCheck?.reason ?? "汇总报告结构校验失败或不可读取。";
    }
  } else if (collabRequired) {
    missingCollabReport = true;
    collabReportError = "任务已绑定汇总报告标识或声称可交付，但缺少已登记的 collab_report 必要证据记录。";
    addMissingDiagnostic({
      evidenceId: `missing:collab_report:${task.collabId ?? task.taskId}`,
      evidenceType: "collab_report",
      requirementVersion: reqVer,
      candidateId: finalCandidate?.candidateId ?? null,
      verificationPlanVersion: currentReqLatestPlanVersion,
      filePath: task.collabId !== null ? `${task.collabId}/report.json` : "(缺失 collab_report)",
      affectedScopeLabel: "当前任务必要证据链（collab_report 缺失）",
      code: "collab_report_missing",
      reason: collabReportError,
    });
  }

  let designReportError: string | null = null;
  const completedDesignNode = detail.nodes.find(
    (n) => n.nodeType === "design" && n.requirementVersion === reqVer && n.status === "completed",
  );
  const designRequired =
    completedDesignNode !== undefined ||
    (currentReq !== undefined && currentReq.sourceDesignId !== null) ||
    taskClaimsComplete;
  if (currentDesignEv !== undefined) {
    const designCheck = validationByEvidenceId.get(currentDesignEv.evidenceId);
    if (designCheck !== undefined && !designCheck.valid) {
      designReportError = designCheck.reason;
    }
  } else if (designRequired) {
    missingCurrentDesignReport = true;
    designReportError = `当前需求版本 R${String(reqVer)} 的 design 阶段已完成或已冻结设计，但缺少已登记的 design_report 必要证据记录。`;
    addMissingDiagnostic({
      evidenceId: `missing:design_report:r${String(reqVer)}`,
      evidenceType: "design_report",
      requirementVersion: reqVer,
      candidateId: null,
      verificationPlanVersion: null,
      filePath: `(缺失 R${String(reqVer)} design_report)`,
      affectedScopeLabel: `当前需求必要证据链（design_report · R${String(reqVer)} 缺失）`,
      code: "design_report_missing",
      reason: designReportError,
    });
  }

  const completedTestPlanNodes = detail.nodes.filter(
    (n) => n.nodeType === "test_plan" && n.requirementVersion === reqVer && n.status === "completed",
  );
  const testPlanRequired =
    completedTestPlanNodes.length > 0 ||
    latestCurrentPlanRev !== undefined ||
    taskClaimsComplete;
  if (testPlanRequired) {
    if (latest.round > 0 && latest.revision === null && task.workflowMode === "four_role_v02c") {
      addMissingDiagnostic({
        evidenceId: `missing:plan_revision:r${reqVer}:p${latest.round}`,
        evidenceType: "test_plan",
        requirementVersion: reqVer,
        candidateId: null,
        verificationPlanVersion: currentReqLatestPlanVersion,
        filePath: "(v02c_plan_revisions)",
        affectedScopeLabel: "当前测试方案修订记录缺失",
        code: "test_plan_revision_missing",
        reason: `需求 R${reqVer} 的第 ${latest.round} 轮方案缺少唯一修订记录，禁止回退旧方案。`,
      });
    }
    const currentPlanEvs = detail.evidences.filter(
      (ev) =>
        ev.evidenceType === "test_plan" &&
        ev.requirementVersion === reqVer &&
        (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion),
    );
    if (currentPlanEvs.length === 0) {
      missingCurrentTestPlan = true;
      addMissingDiagnostic({
        evidenceId: `missing:test_plan:r${String(reqVer)}:${currentReqLatestPlanVersion ?? "latest"}`,
        evidenceType: "test_plan",
        requirementVersion: reqVer,
        candidateId: null,
        verificationPlanVersion: currentReqLatestPlanVersion,
        filePath: `(缺失 R${String(reqVer)} test_plan)`,
        affectedScopeLabel: `当前测试方案必要证据链（test_plan · ${currentReqLatestPlanVersion ?? `R${String(reqVer)}`} 缺失）`,
        code: "test_plan_missing",
        reason: `当前需求版本 R${String(reqVer)} 的 Tester 测试方案已完成或声称可交付，但缺少已登记的 test_plan 必要证据记录${currentReqLatestPlanVersion !== null ? `（方案 ${currentReqLatestPlanVersion}）` : ""}。`,
      });
    }
    const currentCasesEvs = detail.evidences.filter(
      (ev) =>
        ev.evidenceType === "independent_cases" &&
        ev.requirementVersion === reqVer &&
        (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion),
    );
    if (currentCasesEvs.length === 0) {
      missingCurrentIndependentCases = true;
      addMissingDiagnostic({
        evidenceId: `missing:independent_cases:r${String(reqVer)}:${currentReqLatestPlanVersion ?? "latest"}`,
        evidenceType: "independent_cases",
        requirementVersion: reqVer,
        candidateId: null,
        verificationPlanVersion: currentReqLatestPlanVersion,
        filePath: `(缺失 R${String(reqVer)} independent_cases)`,
        affectedScopeLabel: `当前测试方案必要证据链（independent_cases · ${currentReqLatestPlanVersion ?? `R${String(reqVer)}`} 缺失）`,
        code: "independent_cases_missing",
        reason: `当前需求版本 R${String(reqVer)} 的 Tester 独立用例阶段已完成或声称可交付，但缺少已登记的 independent_cases 必要证据记录${currentReqLatestPlanVersion !== null ? `（方案 ${currentReqLatestPlanVersion}）` : ""}。`,
      });
    }
  }

  const finalCandidateDiffCheck =
    finalCandidate !== null && finalCandidate.status !== "sealing"
      ? getCachedCandidateDiffValidation(ctx, finalCandidate)
      : null;

  if (finalCandidate !== null && finalCandidate.status !== "sealing") {
    if (finalCandidateDiffCheck !== null && !finalCandidateDiffCheck.valid) {
      const alreadyReported =
        finalCandidateDiffCheck.evidence !== null &&
        diagnostics.some((d) => d.evidenceId === finalCandidateDiffCheck.evidence?.evidenceId);
      if (!alreadyReported) {
        if (finalCandidateDiffCheck.evidence === null) {
          addMissingDiagnostic({
            evidenceId: `missing:candidate_diff:${finalCandidate.candidateId}`,
            evidenceType: "candidate_diff",
            requirementVersion: finalCandidate.requirementVersion,
            candidateId: finalCandidate.candidateId,
            verificationPlanVersion: null,
            filePath: finalCandidate.diffPath,
            affectedScopeLabel: `当前最终候选必要证据链（candidate_diff · ${finalCandidate.candidateId} 缺失）`,
            code: finalCandidateDiffCheck.code ?? "candidate_diff_evidence_missing",
            reason: finalCandidateDiffCheck.reason,
          });
        } else {
          criticalInvalidCount += 1;
          corruptedCount += 1;
          diagnostics.push({
            evidenceId: finalCandidateDiffCheck.evidence.evidenceId,
            evidenceType: "candidate_diff",
            requirementVersion: finalCandidate.requirementVersion,
            candidateId: finalCandidate.candidateId,
            verificationPlanVersion: null,
            filePath: finalCandidate.diffPath,
            valid: false,
            scope: "final_candidate_critical",
            issueKind: "corrupted",
            affectedScopeLabel: `当前最终候选必要证据链（candidate_diff · ${finalCandidate.candidateId}）`,
            code: finalCandidateDiffCheck.code ?? "candidate_diff_evidence_mismatch",
            reason: finalCandidateDiffCheck.reason,
          });
        }
      }
      if (firstCriticalFailure === null) {
        firstCriticalFailure = {
          code: finalCandidateDiffCheck.code ?? "candidate_diff_evidence_missing",
          message: finalCandidateDiffCheck.reason,
        };
      }
    }

    const hasFinalDevReport = detail.evidences.some(
      (ev) =>
        ev.evidenceType === "developer_report" &&
        ev.candidateId === finalCandidate.candidateId &&
        ev.requirementVersion === reqVer,
    );
    if (!hasFinalDevReport) {
      missingFinalDeveloperReport = true;
      addMissingDiagnostic({
        evidenceId: `missing:developer_report:${finalCandidate.candidateId}`,
        evidenceType: "developer_report",
        requirementVersion: reqVer,
        candidateId: finalCandidate.candidateId,
        verificationPlanVersion: null,
        filePath: finalCandidate.reportPath,
        affectedScopeLabel: `当前最终候选必要证据链（developer_report · ${finalCandidate.candidateId} 缺失）`,
        code: "developer_report_missing",
        reason: `最终候选 ${finalCandidate.candidateId} 已封存，但缺少已登记的 developer_report 必要证据记录。`,
      });
    }

    if (finalCandidate.round > 1) {
      if (priorFailureObs !== undefined && prevFailVerEv === undefined) {
        addMissingDiagnostic({
          evidenceId: `missing:rework_verification_report:${priorFailureObs.candidateId}`,
          evidenceType: "verification_report",
          requirementVersion: reqVer,
          candidateId: priorFailureObs.candidateId,
          verificationPlanVersion: priorFailureObs.verificationPlanVersion,
          filePath: `(缺失返工前置 verification_report · ${priorFailureObs.candidateId})`,
          affectedScopeLabel: `当前最终候选返工交接必要证据链（前置失败 verification_report · ${priorFailureObs.candidateId} 缺失）`,
          code: "rework_handoff_evidence_missing",
          reason: `最终候选 ${finalCandidate.candidateId}（第 ${String(finalCandidate.round)} 轮返工）所依赖的上一轮失败 verification_report 登记证据缺失。`,
        });
      } else if (priorRejectionDisagreement !== undefined && prevRejectRevEv === undefined) {
        addMissingDiagnostic({
          evidenceId: `missing:rework_review_report:${priorRejectionDisagreement.candidateId ?? "prev"}`,
          evidenceType: "review_report",
          requirementVersion: reqVer,
          candidateId: priorRejectionDisagreement.candidateId,
          verificationPlanVersion: currentReqLatestPlanVersion,
          filePath: `(缺失返工前置 review_report · ${priorRejectionDisagreement.candidateId ?? "prev"})`,
          affectedScopeLabel: "当前最终候选返工交接必要证据链（前置退回 review_report 缺失）",
          code: "rework_handoff_evidence_missing",
          reason: `最终候选 ${finalCandidate.candidateId}（第 ${String(finalCandidate.round)} 轮返工）所依赖的上一轮 Reviewer 退回 review_report 登记证据缺失。`,
        });
      }
    }

    const completedCurrentVerifyNode = detail.nodes.find(
      (n) =>
        n.nodeType === "verify" &&
        n.status === "completed" &&
        n.requirementVersion === reqVer &&
        n.candidateId === finalCandidate.candidateId &&
        (currentReqLatestPlanVersion === null || n.verificationPlanVersion === currentReqLatestPlanVersion),
    );
    const verificationRequired =
      completedCurrentVerifyNode !== undefined ||
      finalCandidate.status === "verified" ||
      taskClaimsComplete;
    if (verificationRequired) {
      const hasCurrentVerReport = detail.evidences.some(
        (ev) =>
          ev.evidenceType === "verification_report" &&
          ev.candidateId === finalCandidate.candidateId &&
          ev.requirementVersion === reqVer &&
          (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion),
      );
      if (!hasCurrentVerReport) {
        missingFinalVerificationReport = true;
        addMissingDiagnostic({
          evidenceId: `missing:verification_report:${finalCandidate.candidateId}:${currentReqLatestPlanVersion ?? "latest"}`,
          evidenceType: "verification_report",
          requirementVersion: reqVer,
          candidateId: finalCandidate.candidateId,
          verificationPlanVersion: currentReqLatestPlanVersion,
          filePath: `(缺失 ${finalCandidate.candidateId} verification_report)`,
          affectedScopeLabel: `当前最终候选必要证据链（verification_report · ${finalCandidate.candidateId} 缺失）`,
          code: "verification_report_missing",
          reason: `最终候选 ${finalCandidate.candidateId} 在当前测试方案${currentReqLatestPlanVersion !== null ? ` ${currentReqLatestPlanVersion}` : ""}下已完成程序验证或声称可交付，但缺少已登记的 verification_report 必要证据记录。`,
        });
      }
      if (isProjectProfileTask(task)) {
        const hasCurrentProfileEvidence = detail.evidences.some(
          (ev) =>
            ev.evidenceType === "profile_verification_evidence" &&
            ev.candidateId === finalCandidate.candidateId &&
            ev.requirementVersion === reqVer &&
            (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion),
        );
        if (!hasCurrentProfileEvidence) {
          missingFinalVerificationReport = true;
          addMissingDiagnostic({
            evidenceId: `missing:profile_verification_evidence:${finalCandidate.candidateId}:${currentReqLatestPlanVersion ?? "latest"}`,
            evidenceType: "profile_verification_evidence",
            requirementVersion: reqVer,
            candidateId: finalCandidate.candidateId,
            verificationPlanVersion: currentReqLatestPlanVersion,
            filePath: `(缺失 ${finalCandidate.candidateId} profile_verification_evidence)`,
            affectedScopeLabel: `当前最终候选必要证据链（profile_verification_evidence · ${finalCandidate.candidateId} 缺失）`,
            code: "profile_verification_evidence_missing",
            reason: `项目画像任务最终候选 ${finalCandidate.candidateId} 缺少已登记的 profile_verification_evidence 证据记录（未绑定 verifiedCandidateTreeSha）。`,
          });
        }
      }
    }

    const completedCurrentReviewNode = detail.nodes.find(
      (n) =>
        n.nodeType === "review" &&
        n.status === "completed" &&
        n.requirementVersion === reqVer &&
        n.candidateId === finalCandidate.candidateId &&
        (currentReqLatestPlanVersion === null || n.verificationPlanVersion === currentReqLatestPlanVersion),
    );
    const reviewRequired =
      completedCurrentReviewNode !== undefined ||
      finalCandidate.status === "verified" ||
      taskClaimsComplete;
    if (reviewRequired) {
      const hasCurrentRevReport = detail.evidences.some(
        (ev) =>
          ev.evidenceType === "review_report" &&
          ev.candidateId === finalCandidate.candidateId &&
          ev.requirementVersion === reqVer &&
          (currentReqLatestPlanVersion === null || ev.verificationPlanVersion === currentReqLatestPlanVersion),
      );
      if (!hasCurrentRevReport) {
        missingFinalReviewReport = true;
        addMissingDiagnostic({
          evidenceId: `missing:review_report:${finalCandidate.candidateId}:${currentReqLatestPlanVersion ?? "latest"}`,
          evidenceType: "review_report",
          requirementVersion: reqVer,
          candidateId: finalCandidate.candidateId,
          verificationPlanVersion: currentReqLatestPlanVersion,
          filePath: `(缺失 ${finalCandidate.candidateId} review_report)`,
          affectedScopeLabel: `当前最终候选必要证据链（review_report · ${finalCandidate.candidateId} 缺失）`,
          code: "review_report_missing",
          reason: `最终候选 ${finalCandidate.candidateId} 在当前测试方案${currentReqLatestPlanVersion !== null ? ` ${currentReqLatestPlanVersion}` : ""}下已完成独立审阅或声称可交付，但缺少已登记的 review_report 必要证据记录。`,
        });
      }
    }
  }

  return {
    currentPlanVersion: currentReqLatestPlanVersion,
    total: detail.evidences.length,
    valid: validCount,
    invalid: diagnostics.length,
    criticalInvalidCount,
    missingCount,
    corruptedCount,
    historicalInvalidCount,
    criticalEvidenceIds,
    missingRequiredTypes,
    missingCollabReport,
    missingCurrentDesignReport,
    missingCurrentTestPlan,
    missingCurrentIndependentCases,
    missingFinalDeveloperReport,
    missingFinalVerificationReport,
    missingFinalReviewReport,
    finalCandidateDiffCheck,
    criticalFailure: firstCriticalFailure,
    diagnostics,
    validationByEvidenceId,
    collabReport,
    collabReportError,
    designReportError,
  };
}
