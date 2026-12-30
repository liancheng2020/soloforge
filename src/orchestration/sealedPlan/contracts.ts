import { changedTestScope, readTestScopeReview } from "../../verification/testScope.js";
import path from "node:path";
import type { CandidateRecord, RequirementVersionRecord } from "../../storage/stateTypes.js";
import {
  isCrossModelIndependenceReport, isFailureCode, isRecord, isRunStatus, isSafeRelativePosixPath,
  type CandidateDigestVersion, type IndependenceEffectiveLevel, type IndependencePolicy,
  type NumberedAcceptanceCriterion,
} from "../../types.js";
import { DELIVERY_FIXTURE_ALLOWED_PATHS, DELIVERY_FIXTURE_PROTECTED_PATHS } from "./fixture.js";
import type {
  V02BMinimalFailureHandoff, V02BSealedTestPlan, V02BTestPlanExpectedCase,
  V02BVerificationCaseResult, V02BVerificationReport,
} from "../../verification/planVerifier.js";

export type V02BCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failureCode: string; readonly reason: string };

export interface V02BIndependenceFacts {
  readonly differentTools: boolean;
  readonly differentModels: boolean | null;
  readonly differentModelFamilies: boolean | null;
  readonly developerModelVerified: boolean;
  readonly reviewerModelVerified: boolean;
  readonly developerCanonicalFamily: string | null;
  readonly reviewerCanonicalFamily: string | null;
}

export interface V02BIndependenceOutcome {
  readonly passed: boolean;
  readonly effectiveLevel: IndependenceEffectiveLevel;
  readonly failureCode:
    | "same_model_not_independent"
    | "same_model_family_not_independent"
    | "cross_model_unverified"
    | null;
}

/**
 * Pure projection of the same decision table used by evaluateCrossModelIndependence,
 * given persisted role facts. It prevents a caller from asserting passed/effectiveLevel
 * independently of the recorded policy, verification flags, and session separation.
 */
export function deriveV02BIndependenceOutcome(
  policy: IndependencePolicy,
  facts: V02BIndependenceFacts,
  differentSessions: boolean,
): V02BIndependenceOutcome {
  if (!differentSessions) {
    return {
      passed: false,
      effectiveLevel: "unverified",
      failureCode: "cross_model_unverified",
    };
  }
  if (policy === "strict_cross_model") {
    if (facts.differentModels === false) {
      return {
        passed: false,
        effectiveLevel: "same_model_conflict",
        failureCode: "same_model_not_independent",
      };
    }
    if (facts.differentModelFamilies === false) {
      return {
        passed: false,
        effectiveLevel: "same_family_conflict",
        failureCode: "same_model_family_not_independent",
      };
    }
    if (
      !facts.developerModelVerified ||
      !facts.reviewerModelVerified ||
      facts.differentModels !== true ||
      facts.differentModelFamilies !== true
    ) {
      return {
        passed: false,
        effectiveLevel: "unverified",
        failureCode: "cross_model_unverified",
      };
    }
    return {
      passed: true,
      effectiveLevel: "strict_cross_model_verified",
      failureCode: null,
    };
  }
  if (
    facts.developerModelVerified &&
    facts.reviewerModelVerified &&
    facts.differentModels === true &&
    facts.differentModelFamilies === true
  ) {
    return {
      passed: true,
      effectiveLevel: "strict_cross_model_verified",
      failureCode: null,
    };
  }
  return {
    passed: true,
    effectiveLevel: "independent_session_only",
    failureCode: null,
  };
}

const HEX_64 = /^[a-f0-9]{64}$/;
const V02B_DIGEST_VERSION: CandidateDigestVersion = "v2-canonical-json";

function fail(failureCode: string, reason: string): V02BCheckResult {
  return { ok: false, failureCode, reason };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function stringArrayEqual(actual: unknown, expected: readonly string[]): actual is readonly string[] {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((item, index) => item === expected[index])
  );
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseExpectedCase(value: unknown): V02BTestPlanExpectedCase | null {
  if (!isRecord(value)) return null;
  const caseId = value["caseId"];
  const criterionId = value["criterionId"];
  const title = value["title"];
  const expectedBehavior = value["expectedBehavior"];
  if (
    !nonEmptyString(caseId) ||
    !nonEmptyString(criterionId) ||
    !nonEmptyString(title) ||
    !nonEmptyString(expectedBehavior)
  ) {
    return null;
  }
  return { caseId, criterionId, title, expectedBehavior };
}

function matchesRoleSource(record: Readonly<Record<string, unknown>>, mode: unknown = "mock"): boolean {
  return (mode === "mock" || mode === "fake_cli" || mode === "real_cli") &&
    record["executionMode"] === mode && record["simulated"] === (mode !== "real_cli");
}

export function validateV02BSealedTestPlanContent(
  parsed: Readonly<Record<string, unknown>>,
  expected: {
    readonly sourceMode?: unknown;
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly requirementDigest?: string | null;
    readonly baselineRef?: string | null;
    readonly expectedPlanVersion?: string | null;
    readonly expectedCriteriaIds?: readonly string[];
    readonly expectedAllowedPaths?: readonly string[];
    readonly expectedProtectedPaths?: readonly string[];
  },
): V02BCheckResult & { readonly plan?: V02BSealedTestPlan } {
  if (parsed["schemaVersion"] !== "v02b-test-plan.1") {
    return fail("candidate_evidence_mismatch", "Sealed test plan schemaVersion must be v02b-test-plan.1.");
  }
  if (!matchesRoleSource(parsed, expected.sourceMode) || parsed["role"] !== "tester") {
    return fail("candidate_evidence_mismatch", "Sealed test plan source markers are invalid.");
  }
  if (
    !nonEmptyString(parsed["testerSessionId"]) ||
    !isIsoTimestamp(parsed["createdAt"]) ||
    parsed["taskId"] !== expected.taskId ||
    parsed["requirementVersion"] !== expected.requirementVersion ||
    !nonEmptyString(parsed["requirementDigest"]) ||
    !nonEmptyString(parsed["baselineRef"]) ||
    (expected.requirementDigest !== undefined &&
      expected.requirementDigest !== null &&
      parsed["requirementDigest"] !== expected.requirementDigest) ||
    (expected.baselineRef !== undefined &&
      expected.baselineRef !== null &&
      parsed["baselineRef"] !== expected.baselineRef) ||
    !nonEmptyString(parsed["verificationPlanVersion"])
  ) {
    return fail("evidence_version_mismatch", "Sealed test plan identity does not match the current task requirement.");
  }
  if (
    expected.expectedPlanVersion !== undefined &&
    expected.expectedPlanVersion !== null &&
    parsed["verificationPlanVersion"] !== expected.expectedPlanVersion
  ) {
    return fail("evidence_version_mismatch", "Sealed test plan verificationPlanVersion does not match the submitted plan version.");
  }
  const allowedPaths = expected.expectedAllowedPaths ?? DELIVERY_FIXTURE_ALLOWED_PATHS;
  const protectedPaths = expected.expectedProtectedPaths ?? DELIVERY_FIXTURE_PROTECTED_PATHS;
  if (!stringArrayEqual(parsed["allowedPaths"], allowedPaths)) {
    return fail("candidate_evidence_mismatch", "Sealed test plan allowedPaths do not match the frozen task allowlist.");
  }
  if (!stringArrayEqual(parsed["protectedPaths"], protectedPaths)) {
    return fail("candidate_evidence_mismatch", "Sealed test plan protectedPaths do not match the frozen task protected set.");
  }
  const casesScriptPath = parsed["casesScriptPath"];
  if (
    !nonEmptyString(casesScriptPath) ||
    !isSafeRelativePosixPath(casesScriptPath) ||
    path.posix.basename(casesScriptPath) !== "independent-cases.mjs" ||
    typeof parsed["casesSha256"] !== "string" ||
    !HEX_64.test(parsed["casesSha256"])
  ) {
    return fail("candidate_evidence_mismatch", "Sealed test plan must bind independent-cases.mjs with a valid SHA-256.");
  }
  const rawExpectedCases = parsed["expectedCases"];
  if (!Array.isArray(rawExpectedCases) || rawExpectedCases.length === 0) {
    return fail("candidate_evidence_mismatch", "Sealed test plan expectedCases must be a non-empty array.");
  }
  const expectedCases: V02BTestPlanExpectedCase[] = [];
  const seenCaseIds = new Set<string>();
  const coveredCriteria = new Set<string>();
  for (const raw of rawExpectedCases) {
    const item = parseExpectedCase(raw);
    if (item === null || seenCaseIds.has(item.caseId)) {
      return fail("candidate_evidence_mismatch", "Sealed test plan contains a malformed or duplicate expected caseId.");
    }
    seenCaseIds.add(item.caseId);
    coveredCriteria.add(item.criterionId);
    expectedCases.push(item);
  }
  if (expected.expectedCriteriaIds !== undefined) {
    const expectedSet = new Set(expected.expectedCriteriaIds.map((id) => id.trim()));
    if (
      coveredCriteria.size !== expectedSet.size ||
      [...expectedSet].some((id) => !coveredCriteria.has(id))
    ) {
      return fail("candidate_evidence_mismatch", "Sealed test plan expectedCases do not cover each frozen acceptance criterion.");
    }
  }
  const proof = parsed["isolationProof"];
  const declaredRevision = parsed["planRevision"];
  const inputSourceOk =
    isRecord(proof) &&
    (proof["inputSource"] === "frozen_requirement_and_baseline_only" ||
      (typeof declaredRevision === "number" &&
        declaredRevision > 1 &&
        proof["inputSource"] === "review_evidence_and_frozen_requirement"));
  if (
    !isRecord(proof) ||
    proof["readBusinessImplementation"] !== false ||
    proof["modifiedBusinessCode"] !== false ||
    proof["sharedDeveloperSession"] !== false ||
    !inputSourceOk
  ) {
    return fail("candidate_evidence_mismatch", "Sealed test plan isolationProof is missing or invalid.");
  }
  const plan = parsed as unknown as V02BSealedTestPlan;
  return { ok: true, plan };
}

export function parseVerificationCaseResult(value: unknown): V02BVerificationCaseResult | null {
  if (!isRecord(value)) return null;
  const caseId = value["caseId"];
  const criterionId = value["criterionId"];
  const name = value["name"];
  const passed = value["passed"];
  const minimalRepro = value["minimalRepro"];
  const expected = value["expected"];
  const actual = value["actual"];
  const message = value["message"];
  if (
    !nonEmptyString(caseId) ||
    !nonEmptyString(criterionId) ||
    typeof name !== "string" ||
    typeof passed !== "boolean" ||
    typeof minimalRepro !== "string" ||
    typeof expected !== "string" ||
    typeof actual !== "string" ||
    !isNullableString(message)
  ) {
    return null;
  }
  return { caseId, criterionId, name, passed, minimalRepro, expected, actual, message };
}

export function validateV02BCasesAgainstPlan(
  plan: Pick<V02BSealedTestPlan, "expectedCases">,
  execution: {
    readonly totalTests: number;
    readonly passedTests: number;
    readonly failedTests: number;
    readonly cases: readonly V02BVerificationCaseResult[];
    readonly exitCode?: number | null;
  },
): V02BCheckResult {
  const { totalTests, passedTests, failedTests, cases } = execution;
  if (
    !isNonNegativeInteger(totalTests) ||
    !isNonNegativeInteger(passedTests) ||
    !isNonNegativeInteger(failedTests)
  ) {
    return fail("candidate_evidence_mismatch", "Verification statistics must be non-negative integers.");
  }
  if (totalTests !== plan.expectedCases.length) {
    return fail(
      "candidate_evidence_mismatch",
      `Verification executed ${String(totalTests)} case(s); sealed plan requires exactly ${String(plan.expectedCases.length)}.`,
    );
  }
  if (cases.length !== totalTests || passedTests + failedTests !== totalTests) {
    return fail("candidate_evidence_mismatch", "Verification totals contradict the number of case details.");
  }
  const expectedById = new Map(plan.expectedCases.map((item) => [item.caseId, item]));
  const seen = new Set<string>();
  for (const item of cases) {
    if (seen.has(item.caseId)) {
      return fail("candidate_evidence_mismatch", `Verification caseId ${item.caseId} is duplicated.`);
    }
    const expected = expectedById.get(item.caseId);
    if (expected === undefined) {
      return fail("candidate_evidence_mismatch", `Verification returned extra or unexpected caseId ${item.caseId}.`);
    }
    if (item.criterionId !== expected.criterionId) {
      return fail(
        "candidate_evidence_mismatch",
        `Verification case ${item.caseId} criterionId ${item.criterionId} does not match sealed ${expected.criterionId}.`,
      );
    }
    seen.add(item.caseId);
  }
  if (seen.size !== expectedById.size) {
    const missing = [...expectedById.keys()].filter((id) => !seen.has(id));
    return fail("candidate_evidence_mismatch", `Verification is missing sealed case(s): ${missing.join(", ")}.`);
  }
  const actualPassed = cases.filter((item) => item.passed).length;
  const actualFailed = cases.length - actualPassed;
  if (passedTests !== actualPassed || failedTests !== actualFailed) {
    return fail(
      "candidate_evidence_mismatch",
      `Verification summary says ${String(passedTests)} passed/${String(failedTests)} failed, but case details show ${String(actualPassed)}/${String(actualFailed)}.`,
    );
  }
  if (execution.exitCode !== undefined && execution.exitCode !== null) {
    if (actualFailed === 0 && execution.exitCode !== 0) {
      return fail("candidate_evidence_mismatch", "Verification claims all cases passed but exited non-zero.");
    }
    if (actualFailed > 0 && execution.exitCode === 0) {
      return fail("candidate_evidence_mismatch", "Verification has failed cases but exited zero.");
    }
  }
  return { ok: true };
}

export function deriveV02BMinimalFailureHandoff(
  cases: readonly V02BVerificationCaseResult[],
  candidate: Pick<CandidateRecord, "candidateId" | "candidateDigest" | "round">,
  verificationPlanVersion: string,
  reportPath: string,
): V02BMinimalFailureHandoff | null {
  const failedCases = cases.filter((item) => !item.passed);
  const first = failedCases[0];
  if (first === undefined) return null;
  return {
    previousCandidateId: candidate.candidateId,
    previousCandidateDigest: candidate.candidateDigest,
    previousRound: candidate.round,
    verificationPlanVersion,
    failedCriteria: [...new Set(failedCases.map((item) => item.criterionId))],
    minimalRepro: first.minimalRepro,
    expected: first.expected,
    actual: first.actual,
    evidenceRefs: [reportPath],
    includesTestSourceCode: false,
  };
}

export function validateV02BMinimalFailureHandoff(
  value: unknown,
  candidate: Pick<CandidateRecord, "candidateId" | "candidateDigest" | "round">,
  expectedPlanVersion: string,
  expectedReportPath: string,
): V02BCheckResult & { readonly handoff?: V02BMinimalFailureHandoff } {
  if (!isRecord(value)) {
    return fail("candidate_evidence_mismatch", "minimalFailureHandoff must be an object for a failed assertion report.");
  }
  const failedCriteria = value["failedCriteria"];
  const evidenceRefs = value["evidenceRefs"];
  if (
    value["previousCandidateId"] !== candidate.candidateId ||
    value["previousCandidateDigest"] !== candidate.candidateDigest ||
    value["previousRound"] !== candidate.round ||
    value["verificationPlanVersion"] !== expectedPlanVersion ||
    !isStringArray(failedCriteria) ||
    failedCriteria.length === 0 ||
    !nonEmptyString(value["minimalRepro"]) ||
    !nonEmptyString(value["expected"]) ||
    !nonEmptyString(value["actual"]) ||
    !isStringArray(evidenceRefs) ||
    evidenceRefs.length !== 1 ||
    evidenceRefs[0] !== expectedReportPath ||
    value["includesTestSourceCode"] !== false
  ) {
    return fail("candidate_evidence_mismatch", "minimalFailureHandoff does not match the failing candidate, plan, and report path.");
  }
  return { ok: true, handoff: value as unknown as V02BMinimalFailureHandoff };
}

export function handoffsEqual(a: unknown, b: V02BMinimalFailureHandoff | null): boolean {
  if (a === null || b === null) return a === b;
  if (!isRecord(a)) return false;
  if (
    a["previousCandidateId"] !== b.previousCandidateId ||
    a["previousCandidateDigest"] !== b.previousCandidateDigest ||
    a["previousRound"] !== b.previousRound ||
    a["verificationPlanVersion"] !== b.verificationPlanVersion ||
    a["minimalRepro"] !== b.minimalRepro ||
    a["expected"] !== b.expected ||
    a["actual"] !== b.actual ||
    a["includesTestSourceCode"] !== b.includesTestSourceCode ||
    !Array.isArray(a["failedCriteria"]) ||
    !Array.isArray(a["evidenceRefs"])
  ) {
    return false;
  }
  const fc = a["failedCriteria"];
  const er = a["evidenceRefs"];
  return (
    fc.length === b.failedCriteria.length &&
    fc.every((item, index) => item === b.failedCriteria[index]) &&
    er.length === b.evidenceRefs.length &&
    er.every((item, index) => item === b.evidenceRefs[index])
  );
}

export function buildReworkHandoffSummary(
  handoff: V02BMinimalFailureHandoff,
  nextRound: number,
): string {
  return `Candidate ${handoff.previousCandidateId} (round ${String(handoff.previousRound)}) failed [${handoff.failedCriteria.join(", ")}]; minimal repro: ${handoff.minimalRepro}; expected: ${handoff.expected}; actual: ${handoff.actual}; evidenceRefs: [${handoff.evidenceRefs.join(", ")}]; dispatched controlled rework round ${String(nextRound)} with the same minimal failure handoff.`;
}

export function validateV02BVerificationReportContent(
  parsed: Readonly<Record<string, unknown>>,
  params: {
    readonly taskId: string;
    readonly candidate: CandidateRecord;
    readonly plan: V02BSealedTestPlan;
    readonly expectedReqVersion: number;
    readonly expectedNodeId: string;
    readonly expectedAttemptId: string;
    readonly expectedReportPath: string;
    readonly expectedTestPlanPath: string;
    readonly expectedTestPlanSha256: string;
    readonly expectedPassed?: boolean;
  },
): V02BCheckResult & { readonly passed?: boolean; readonly report?: V02BVerificationReport; readonly handoff?: V02BMinimalFailureHandoff | null } {
  const { candidate, plan } = params;
  if (parsed["schemaVersion"] !== "v02b-verification-report.1") {
    return fail("candidate_evidence_mismatch", "V02-B verification report must use strict schemaVersion v02b-verification-report.1.");
  }
  if (
    parsed["executionMode"] !== "programmatic" ||
    parsed["verifierIsAgent"] !== false ||
    parsed["simulatedSubject"] !== plan.simulated
  ) {
    return fail("candidate_evidence_mismatch", "V02-B verification report source markers are invalid.");
  }
  if (
    !nonEmptyString(parsed["verifyId"]) ||
    parsed["taskId"] !== params.taskId ||
    parsed["requirementVersion"] !== params.expectedReqVersion ||
    parsed["round"] !== candidate.round ||
    parsed["candidateId"] !== candidate.candidateId ||
    parsed["candidateDigest"] !== candidate.candidateDigest ||
    parsed["diffSha256"] !== candidate.diffSha256 ||
    parsed["snapshotSha256"] !== candidate.snapshotSha256 ||
    parsed["developerRunId"] !== candidate.sourceRunId
  ) {
    return fail("candidate_evidence_mismatch", "V02-B verification report identity does not match the sealed candidate and task.");
  }
  if (
    parsed["nodeId"] !== params.expectedNodeId ||
    parsed["attemptId"] !== params.expectedAttemptId
  ) {
    return fail("candidate_evidence_mismatch", "V02-B verification report nodeId/attemptId do not match the executed verify attempt.");
  }
  if (
    parsed["verificationPlanVersion"] !== plan.verificationPlanVersion ||
    parsed["testPlanPath"] !== params.expectedTestPlanPath ||
    parsed["testPlanSha256"] !== params.expectedTestPlanSha256 ||
    parsed["casesSha256"] !== plan.casesSha256
  ) {
    return fail("evidence_version_mismatch", "V02-B verification report is not bound to the sealed plan and independent-cases.mjs.");
  }
  if (
    !isIsoTimestamp(parsed["startedAt"]) ||
    !isIsoTimestamp(parsed["finishedAt"]) ||
    Date.parse(parsed["finishedAt"]) < Date.parse(parsed["startedAt"]) ||
    !isNonNegativeInteger(parsed["durationMs"]) ||
    !isRunStatus(parsed["status"]) ||
    typeof parsed["passed"] !== "boolean" ||
    (parsed["failureCode"] !== null && !isFailureCode(parsed["failureCode"])) ||
    typeof parsed["cleanReplayVerified"] !== "boolean" ||
    typeof parsed["protectedPathsUntouched"] !== "boolean" ||
    !isNonNegativeInteger(parsed["totalTests"]) ||
    !isNonNegativeInteger(parsed["passedTests"]) ||
    !isNonNegativeInteger(parsed["failedTests"]) ||
    !Array.isArray(parsed["cases"]) ||
    (parsed["exitConfirmed"] !== true && parsed["exitConfirmed"] !== false) ||
    !(parsed["exitCode"] === null || Number.isInteger(parsed["exitCode"])) ||
    !isNullableString(parsed["signal"]) ||
    !nonEmptyString(parsed["summary"]) ||
    !isNullableString(parsed["sanitizedError"])
  ) {
    return fail("candidate_evidence_mismatch", "V02-B verification report has missing or invalid execution fields.");
  }
  const parsedCases: V02BVerificationCaseResult[] = [];
  for (const raw of parsed["cases"]) {
    const item = parseVerificationCaseResult(raw);
    if (item === null) {
      return fail("candidate_evidence_mismatch", "V02-B verification report contains a malformed case detail.");
    }
    parsedCases.push(item);
  }
  const evidencePaths = parsed["evidence"];
  if (!isRecord(evidencePaths)) {
    return fail("candidate_evidence_mismatch", "V02-B verification report evidence paths are missing.");
  }
  const reportPath = evidencePaths["reportPath"];
  const stdoutPath = evidencePaths["stdoutPath"];
  const stderrPath = evidencePaths["stderrPath"];
  if (
    reportPath !== params.expectedReportPath ||
    !nonEmptyString(stdoutPath) ||
    !isSafeRelativePosixPath(stdoutPath) ||
    !nonEmptyString(stderrPath) ||
    !isSafeRelativePosixPath(stderrPath)
  ) {
    return fail("candidate_evidence_mismatch", "V02-B verification report evidence paths are invalid or do not match the recorded report.");
  }
  const passed = parsed["passed"];
  if (passed !== true && passed !== false) {
    return fail("candidate_evidence_mismatch", "V02-B verification report passed must be boolean.");
  }
  if (params.expectedPassed !== undefined && passed !== params.expectedPassed) {
    return fail("candidate_evidence_mismatch", "Verification outcome passed flag contradicts the report on disk.");
  }

  const totalTests = parsed["totalTests"];
  const passedTests = parsed["passedTests"];
  const failedTests = parsed["failedTests"];
  const status = parsed["status"];
  const failureCode = parsed["failureCode"];
  if (
    typeof totalTests !== "number" ||
    typeof passedTests !== "number" ||
    typeof failedTests !== "number"
  ) {
    return fail("candidate_evidence_mismatch", "Verification statistics are not numeric.");
  }
  if (totalTests !== parsedCases.length || passedTests + failedTests !== totalTests) {
    return fail("candidate_evidence_mismatch", "Verification statistics contradict case detail length.");
  }
  const detailsPassed = parsedCases.filter((item) => item.passed).length;
  if (detailsPassed !== passedTests || parsedCases.length - detailsPassed !== failedTests) {
    return fail("candidate_evidence_mismatch", "Verification passed/failed totals contradict case details.");
  }
  const requiresExactPlan =
    passed === true || failureCode === "assertion_failed" || status === "passed";
  if (requiresExactPlan) {
    const casesCheck = validateV02BCasesAgainstPlan(plan, {
      totalTests,
      passedTests,
      failedTests,
      cases: parsedCases,
      exitCode: typeof parsed["exitCode"] === "number" ? parsed["exitCode"] : null,
    });
    if (!casesCheck.ok) return casesCheck;
  }
  if (passed === true) {
    if (
      status !== "passed" ||
      failureCode !== null ||
      parsed["cleanReplayVerified"] !== true ||
      parsed["protectedPathsUntouched"] !== true ||
      parsed["exitConfirmed"] !== true ||
      parsed["exitCode"] !== 0 ||
      failedTests !== 0 ||
      totalTests === 0
    ) {
      return fail("candidate_evidence_mismatch", "Passing V02-B verification report has non-passing execution markers.");
    }
  }

  const rawHandoff = parsed["minimalFailureHandoff"];
  let handoff: V02BMinimalFailureHandoff | null = null;
  if (requiresExactPlan) {
    const derived = deriveV02BMinimalFailureHandoff(
      parsedCases,
      candidate,
      plan.verificationPlanVersion,
      params.expectedReportPath,
    );
    if (derived !== null) {
      const handoffCheck = validateV02BMinimalFailureHandoff(
        rawHandoff,
        candidate,
        plan.verificationPlanVersion,
        params.expectedReportPath,
      );
      if (!handoffCheck.ok || handoffCheck.handoff === undefined) {
        return fail(handoffCheck.ok ? "candidate_evidence_mismatch" : handoffCheck.failureCode, handoffCheck.ok ? "Minimal failure handoff missing." : handoffCheck.reason);
      }
      if (!handoffsEqual(handoffCheck.handoff, derived)) {
        return fail("candidate_evidence_mismatch", "minimalFailureHandoff contradicts the actual failing case details.");
      }
      handoff = derived;
    } else if (rawHandoff !== null) {
      return fail("candidate_evidence_mismatch", "Passing verification report must have minimalFailureHandoff=null.");
    }
  } else if (rawHandoff !== null) {
    return fail("candidate_evidence_mismatch", "Non-assertion failure report must not carry a fabricated failure handoff.");
  }

  return {
    ok: true,
    passed,
    handoff,
    report: parsed as unknown as V02BVerificationReport,
  };
}

export function validateV02BReviewReportContent(
  parsed: Readonly<Record<string, unknown>>,
  params: {
    readonly sourceMode?: unknown;
    readonly taskId: string;
    readonly candidate: CandidateRecord;
    readonly frozenReq: RequirementVersionRecord;
    readonly expectedPlanVersion: string;
    readonly expectedNodeId: string;
    readonly expectedAttemptId: string;
    readonly expectedReportPath: string;
    readonly expectedVerificationReportPath: string;
    readonly expectedDeveloperSessionId: string;
    readonly expectedTesterSessionId: string;
    readonly expectedIndependencePolicy: IndependencePolicy;
    readonly actualIndependenceFacts: V02BIndependenceFacts;
    readonly claimedDeliveryEligible: boolean;
    readonly projectTestCommand?: string | null | undefined;
  },
): V02BCheckResult & { readonly deliveryEligible?: boolean } {
  const { candidate, frozenReq } = params;
  if (parsed["schemaVersion"] !== "v02b-review-report.1") {
    return fail("candidate_evidence_mismatch", "V02-B review report must use strict schemaVersion v02b-review-report.1.");
  }
  if (!matchesRoleSource(parsed, params.sourceMode) || parsed["role"] !== "reviewer") {
    return fail("candidate_evidence_mismatch", "V02-B review report source markers are invalid.");
  }
  if (
    !nonEmptyString(parsed["reviewId"]) ||
    !nonEmptyString(parsed["reviewerSessionId"]) ||
    !nonEmptyString(parsed["developerSessionId"]) ||
    !nonEmptyString(parsed["testerSessionId"]) ||
    !isIsoTimestamp(parsed["createdAt"]) ||
    parsed["taskId"] !== params.taskId ||
    parsed["requirementVersion"] !== frozenReq.version ||
    parsed["round"] !== candidate.round ||
    parsed["candidateId"] !== candidate.candidateId ||
    parsed["candidateDigest"] !== candidate.candidateDigest ||
    parsed["candidateDigestVersion"] !== V02B_DIGEST_VERSION ||
    parsed["diffSha256"] !== candidate.diffSha256 ||
    parsed["snapshotSha256"] !== candidate.snapshotSha256 ||
    parsed["developerRunId"] !== candidate.sourceRunId ||
    parsed["frozenDesignId"] !== frozenReq.sourceDesignId ||
    parsed["frozenRequirementSummary"] !== frozenReq.frozenRequirementSummary ||
    parsed["verificationPlanVersion"] !== params.expectedPlanVersion ||
    parsed["verificationReportPath"] !== params.expectedVerificationReportPath
  ) {
    return fail("candidate_evidence_mismatch", "V02-B review report identity does not match the candidate, verification evidence, or frozen requirement.");
  }
  if (parsed["nodeId"] !== params.expectedNodeId || parsed["attemptId"] !== params.expectedAttemptId) {
    return fail("candidate_evidence_mismatch", "V02-B review report nodeId/attemptId do not match the executed review attempt.");
  }
  if (
    parsed["developerSessionId"] !== params.expectedDeveloperSessionId ||
    parsed["testerSessionId"] !== params.expectedTesterSessionId
  ) {
    return fail("candidate_evidence_mismatch", "Reviewer/Developer/Tester session identities do not match the sealed run.");
  }
  const reviewerSessionId = parsed["reviewerSessionId"];
  if (
    typeof reviewerSessionId !== "string" ||
    reviewerSessionId === params.expectedDeveloperSessionId ||
    reviewerSessionId === params.expectedTesterSessionId
  ) {
    return fail("candidate_evidence_mismatch", "Reviewer must use a fresh session distinct from Developer and Tester.");
  }
  const status = parsed["status"];
  const verdict = parsed["verdict"];
  const deliveryEligible = parsed["deliveryEligible"];
  const failureCode = parsed["failureCode"];
  if (
    (status !== "passed" && status !== "failed" && status !== "blocked") ||
    (verdict !== "approve" && verdict !== "request_changes" && verdict !== "blocked") ||
    typeof deliveryEligible !== "boolean" ||
    (failureCode !== null && !isFailureCode(failureCode)) ||
    typeof parsed["protectedPathsVerifiedUntouched"] !== "boolean" ||
    !nonEmptyString(parsed["summary"])
  ) {
    return fail("candidate_evidence_mismatch", "V02-B review report has missing or invalid verdict fields.");
  }
  const rawIndependence = parsed["independence"];
  if (!isRecord(rawIndependence) || !isCrossModelIndependenceReport(rawIndependence)) {
    return fail("candidate_evidence_mismatch", "V02-B review report independence ledger is missing or invalid.");
  }
  const independence = rawIndependence;
  const actualDifferentSessions = reviewerSessionId !== params.expectedDeveloperSessionId;
  const expectedOutcome = deriveV02BIndependenceOutcome(
    params.expectedIndependencePolicy,
    params.actualIndependenceFacts,
    actualDifferentSessions,
  );
  if (
    independence.policy !== params.expectedIndependencePolicy ||
    independence.autoDowngraded !== false ||
    independence.differentTools !== params.actualIndependenceFacts.differentTools ||
    independence.differentSessions !== actualDifferentSessions ||
    independence.differentModels !== params.actualIndependenceFacts.differentModels ||
    independence.differentModelFamilies !== params.actualIndependenceFacts.differentModelFamilies ||
    independence.developerModelVerified !== params.actualIndependenceFacts.developerModelVerified ||
    independence.reviewerModelVerified !== params.actualIndependenceFacts.reviewerModelVerified ||
    independence.developerCanonicalFamily !== params.actualIndependenceFacts.developerCanonicalFamily ||
    independence.reviewerCanonicalFamily !== params.actualIndependenceFacts.reviewerCanonicalFamily
  ) {
    return fail(
      "candidate_evidence_mismatch",
      "V02-B review report independence facts do not match the persisted task policy, sessions, tools, and model-verification evidence.",
    );
  }
  if (
    independence.passed !== expectedOutcome.passed ||
    independence.effectiveLevel !== expectedOutcome.effectiveLevel ||
    independence.failureCode !== expectedOutcome.failureCode
  ) {
    return fail(
      "candidate_evidence_mismatch",
      `V02-B review report independence outcome is inconsistent with persisted facts (policy=${params.expectedIndependencePolicy}, expected passed=${String(expectedOutcome.passed)}, level=${expectedOutcome.effectiveLevel}).`,
    );
  }
  const independencePassed = independence.passed;
  const rawCriteria = parsed["criteriaResults"];
  if (!Array.isArray(rawCriteria) || rawCriteria.length !== frozenReq.acceptanceCriteria.length) {
    return fail("candidate_evidence_mismatch", "V02-B review report criteriaResults must cover every frozen criterion exactly once.");
  }
  const expectedCriteria = frozenReq.acceptanceCriteria.map((item) => item.id.trim());
  const seen = new Set<string>();
  let allCriteriaPass = true;
  for (const raw of rawCriteria) {
    if (!isRecord(raw)) {
      return fail("candidate_evidence_mismatch", "V02-B review report contains a malformed criterion result.");
    }
    const id = raw["id"];
    const cStatus = raw["status"];
    const evidence = raw["evidence"];
    if (
      !nonEmptyString(id) ||
      !expectedCriteria.includes(id) ||
      seen.has(id) ||
      (cStatus !== "pass" && cStatus !== "fail" && cStatus !== "insufficient_evidence") ||
      !nonEmptyString(evidence)
    ) {
      return fail("candidate_evidence_mismatch", "V02-B review report criterion result is invalid, duplicated, or outside the frozen criteria.");
    }
    seen.add(id);
    if (cStatus !== "pass") allCriteriaPass = false;
  }
  if (seen.size !== expectedCriteria.length || expectedCriteria.some((id) => !seen.has(id))) {
    return fail("candidate_evidence_mismatch", "V02-B review report criteriaResults do not cover the frozen criteria 1-to-1.");
  }
  const proof = parsed["isolationProof"];
  if (
    !isRecord(proof) ||
    proof["freshSession"] !== true ||
    proof["readOnly"] !== true ||
    proof["modifiedBusinessCode"] !== false ||
    proof["reliedOnlyOnVerifiedArtifacts"] !== true
  ) {
    return fail("candidate_evidence_mismatch", "V02-B review report isolationProof is missing or invalid.");
  }
  if (deliveryEligible) {
    if (
      status !== "passed" ||
      verdict !== "approve" ||
      failureCode !== null ||
      independencePassed !== true ||
      (params.expectedIndependencePolicy === "strict_cross_model" &&
        expectedOutcome.effectiveLevel !== "strict_cross_model_verified") ||
      parsed["protectedPathsVerifiedUntouched"] !== true ||
      !allCriteriaPass
    ) {
      return fail("candidate_evidence_mismatch", "Review report claims deliveryEligible=true without passing independence, protection, and every criterion.");
    }
  } else if (status === "passed" || verdict === "approve") {
    return fail("candidate_evidence_mismatch", "Review report status passed/verdict approve contradicts deliveryEligible=false.");
  }
  if (deliveryEligible && params.projectTestCommand !== undefined) {
    const scope = changedTestScope(candidate, params.expectedPlanVersion, params.projectTestCommand);
    if (scope && !readTestScopeReview(parsed["testScopeReview"], scope)) {
      return fail("candidate_evidence_mismatch", "Missing or stale approval of test scope for this candidate and plan.");
    }
  }
  if (params.claimedDeliveryEligible && !deliveryEligible) {
    return fail("candidate_evidence_mismatch", "Review outcome claims delivery but the report on disk is not delivery eligible.");
  }
  return { ok: true, deliveryEligible };
}

export function validateV02BDesignReportContent(
  parsed: Readonly<Record<string, unknown>>,
  expected: {
    readonly sourceMode?: unknown;
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly baselineRef: string;
    readonly rawRequirement: string;
    readonly requirementSummary: string;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    readonly sourceDesignId: string;
    readonly expectedAllowedPaths?: readonly string[];
    readonly expectedProtectedPaths?: readonly string[];
  },
): V02BCheckResult {
  if (parsed["schemaVersion"] !== "v02b-design-report.1") {
    return fail("candidate_evidence_mismatch", "V02-B design report must use strict schemaVersion v02b-design-report.1.");
  }
  if (!matchesRoleSource(parsed, expected.sourceMode) || parsed["role"] !== "designer") {
    return fail("candidate_evidence_mismatch", "V02-B design report source markers are invalid.");
  }
  const allowedPaths = expected.expectedAllowedPaths ?? DELIVERY_FIXTURE_ALLOWED_PATHS;
  const protectedPaths = expected.expectedProtectedPaths ?? DELIVERY_FIXTURE_PROTECTED_PATHS;
  if (
    !nonEmptyString(parsed["designerSessionId"]) ||
    parsed["designId"] !== expected.sourceDesignId ||
    parsed["taskId"] !== expected.taskId ||
    parsed["requirementVersion"] !== expected.requirementVersion ||
    parsed["status"] !== "passed" ||
    parsed["designReadiness"] !== "ready" ||
    parsed["baselineRef"] !== expected.baselineRef ||
    parsed["rawRequirement"] !== expected.rawRequirement ||
    parsed["requirementSummary"] !== expected.requirementSummary ||
    !stringArrayEqual(parsed["allowedPaths"], allowedPaths) ||
    !stringArrayEqual(parsed["protectedPaths"], protectedPaths) ||
    !isIsoTimestamp(parsed["createdAt"])
  ) {
    return fail("candidate_evidence_mismatch", "V02-B design report does not match the frozen task requirement.");
  }
  const rawCriteria = parsed["acceptanceCriteria"];
  if (!Array.isArray(rawCriteria) || rawCriteria.length !== expected.acceptanceCriteria.length) {
    return fail("candidate_evidence_mismatch", "V02-B design report acceptanceCriteria count does not match frozen design.");
  }
  for (let i = 0; i < expected.acceptanceCriteria.length; i += 1) {
    const raw = rawCriteria[i];
    const exp = expected.acceptanceCriteria[i]!;
    if (!isRecord(raw) || raw["id"] !== exp.id || raw["description"] !== exp.description || raw["verificationMethod"] !== exp.verificationMethod) {
      return fail("candidate_evidence_mismatch", "V02-B design report acceptanceCriteria do not match frozen design.");
    }
  }
  const proof = parsed["isolationProof"];
  if (!isRecord(proof) || proof["readOnly"] !== true || proof["modifiedBusinessCode"] !== false) {
    return fail("candidate_evidence_mismatch", "V02-B design report isolationProof is missing or invalid.");
  }
  return { ok: true };
}

export function validateV02BDeveloperReportContent(
  parsed: Readonly<Record<string, unknown>>,
  expected: {
    readonly sourceMode?: unknown;
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round: number;
    readonly baselineRef: string;
    readonly frozenDesignId: string;
    readonly sourceRunId: string;
    readonly diffPath: string;
    readonly diffSha256: string;
    readonly snapshotSha256: string;
    readonly changedFiles: readonly string[];
    readonly expectedReworkHandoff: V02BMinimalFailureHandoff | null;
  },
): V02BCheckResult & { readonly receivedReworkHandoff?: V02BMinimalFailureHandoff | null; readonly developerSessionId?: string } {
  if (parsed["schemaVersion"] !== "v02b-developer-report.1") {
    return fail("candidate_evidence_mismatch", "V02-B developer report must use strict schemaVersion v02b-developer-report.1.");
  }
  if (!matchesRoleSource(parsed, expected.sourceMode) || parsed["role"] !== "developer") {
    return fail("candidate_evidence_mismatch", "V02-B developer report source markers are invalid.");
  }
  if (
    !nonEmptyString(parsed["developerSessionId"]) ||
    parsed["runId"] !== expected.sourceRunId ||
    parsed["taskId"] !== expected.taskId ||
    parsed["requirementVersion"] !== expected.requirementVersion ||
    parsed["round"] !== expected.round ||
    parsed["frozenDesignId"] !== expected.frozenDesignId ||
    parsed["baselineRef"] !== expected.baselineRef ||
    !isIsoTimestamp(parsed["createdAt"]) ||
    parsed["status"] !== "passed" ||
    parsed["exitConfirmed"] !== true ||
    parsed["diffPath"] !== expected.diffPath ||
    parsed["diffSha256"] !== expected.diffSha256 ||
    parsed["snapshotSha256"] !== expected.snapshotSha256 ||
    !stringArrayEqual(parsed["changedFiles"], expected.changedFiles) ||
    !Array.isArray(parsed["unauthorizedPaths"]) ||
    parsed["unauthorizedPaths"].length !== 0 ||
    !Array.isArray(parsed["symlinkViolations"]) ||
    parsed["symlinkViolations"].length !== 0
  ) {
    return fail("candidate_evidence_mismatch", "V02-B developer report does not match the sealed candidate or fixed fixture constraints.");
  }
  const proof = parsed["isolationProof"];
  if (
    !isRecord(proof) ||
    proof["readTestSourceCode"] !== false ||
    proof["readTesterSession"] !== false ||
    proof["modifiedTestPlanOrEvidence"] !== false ||
    proof["modifiedProtectedPaths"] !== false
  ) {
    return fail("candidate_evidence_mismatch", "V02-B developer report isolationProof is missing or invalid.");
  }
  const rawHandoff = parsed["receivedReworkHandoff"];
  if (expected.expectedReworkHandoff === null) {
    if (rawHandoff !== null) {
      return fail("candidate_evidence_mismatch", "Round-1 developer report must have receivedReworkHandoff=null.");
    }
  } else {
    if (!handoffsEqual(rawHandoff, expected.expectedReworkHandoff)) {
      return fail("candidate_evidence_mismatch", "Developer report receivedReworkHandoff does not match the dependency-bound failed verification handoff.");
    }
  }
  return {
    ok: true,
    receivedReworkHandoff: expected.expectedReworkHandoff,
    developerSessionId: parsed["developerSessionId"],
  };
}
