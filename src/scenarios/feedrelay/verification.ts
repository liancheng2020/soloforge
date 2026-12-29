import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "../../workspace/pathPolicy.js";
import { executeProcess } from "../../adapters/processExecutor.js";
import { redactText, resolveEvidencePath, toRelativeEvidencePath } from "../../security/redaction.js";
import type { CandidateRecord } from "../../storage/stateTypes.js";
import { isRecord, type FailureCode } from "../../types.js";
import {
  deriveV02BMinimalFailureHandoff,
  validateV02BCasesAgainstPlan,
  validateV02BSealedTestPlanContent,
} from "../../orchestration/sealedPlan/contracts.js";
import type {
  V02BMinimalFailureHandoff,
  V02BVerificationCaseResult,
  V02BVerificationReport,
} from "../../verification/planVerifier.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceSnapshotDigest,
} from "../../workspace/workspaceDiff.js";
import {
  sha256,
  resolveSoloforgePackageRoot,
  createIsolatedBaselineWorkspace,
  cleanupIsolatedWorkspace,
  ISOLATED_WORKSPACE_IGNORE_DIRS,
  type V03CIsolatedProjectConfig,
} from "../../workspace/isolatedWorkspace.js";

export async function runIsolatedPracticeVerification(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly verifyId: string;
  readonly taskId: string;
  readonly candidate: CandidateRecord;
  readonly evidenceBaseDir: string;
  readonly testPlanRelPath: string;
  readonly expectedPlanSha256: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly expectedPlanVersion: string;
  readonly expectedRequirementDigest: string;
  readonly expectedCriteriaIds: readonly string[];
  readonly tempWorkspaceParent: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onUnconfirmedExit?: (reason: string) => void;
}): Promise<{
  readonly report: V02BVerificationReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
}> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const verifyDirAbs = path.join(params.evidenceBaseDir, params.verifyId);
  await mkdir(verifyDirAbs, { recursive: true });
  const reportRelPath = toRelativeEvidencePath(params.verifyId, "report.json");
  const stdoutRelPath = toRelativeEvidencePath(params.verifyId, "verifier.stdout.log");
  const stderrRelPath = toRelativeEvidencePath(params.verifyId, "verifier.stderr.log");

  const writeAndReturn = async (input: {
    readonly status: V02BVerificationReport["status"];
    readonly passed: boolean;
    readonly failureCode: FailureCode | null;
    readonly cleanReplayVerified: boolean;
    readonly protectedPathsUntouched: boolean;
    readonly cases: readonly V02BVerificationCaseResult[];
    readonly totalTests: number;
    readonly passedTests: number;
    readonly failedTests: number;
    readonly minimalFailureHandoff: V02BMinimalFailureHandoff | null;
    readonly exitConfirmed: boolean;
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly summary: string;
    readonly sanitizedError: string | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly casesSha256: string;
  }) => {
    const finishedAtMs = Date.now();
    const report: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: true,
      verifyId: params.verifyId,
      taskId: params.taskId,
      requirementVersion: params.candidate.requirementVersion,
      round: params.candidate.round,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      developerRunId: params.candidate.sourceRunId,
      nodeId: params.nodeId,
      attemptId: params.attemptId,
      verificationPlanVersion: params.expectedPlanVersion,
      testPlanPath: params.testPlanRelPath,
      testPlanSha256: params.expectedPlanSha256,
      casesSha256: input.casesSha256,
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(1, finishedAtMs - startedAtMs),
      status: input.status,
      passed: input.passed,
      failureCode: input.failureCode,
      cleanReplayVerified: input.cleanReplayVerified,
      protectedPathsUntouched: input.protectedPathsUntouched,
      totalTests: input.totalTests,
      passedTests: input.passedTests,
      failedTests: input.failedTests,
      cases: input.cases,
      minimalFailureHandoff: input.minimalFailureHandoff,
      exitConfirmed: input.exitConfirmed,
      exitCode: input.exitCode,
      signal: input.signal,
      summary: redactText(input.summary),
      sanitizedError: input.sanitizedError === null ? null : redactText(input.sanitizedError),
      evidence: {
        reportPath: reportRelPath,
        stdoutPath: stdoutRelPath,
        stderrPath: stderrRelPath,
      },
    };
    await writeFile(path.join(verifyDirAbs, "verifier.stdout.log"), redactText(input.stdout), "utf8");
    await writeFile(path.join(verifyDirAbs, "verifier.stderr.log"), redactText(input.stderr), "utf8");
    const jsonText = `${JSON.stringify(report, null, 2)}\n`;
    await writeFile(path.join(verifyDirAbs, "report.json"), jsonText, "utf8");
    return { report, reportRelPath, reportSha256: sha256(jsonText) };
  };

  const planAbs = resolveEvidencePath(params.evidenceBaseDir, params.testPlanRelPath);
  const planRaw = await readFile(planAbs, "utf8");
  if (sha256(planRaw) !== params.expectedPlanSha256) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: "Sealed test plan SHA-256 mismatch before isolated browser verification.",
      sanitizedError: "test plan digest mismatch",
      stdout: "",
      stderr: "",
      casesSha256: "0".repeat(64),
    });
  }
  const parsedPlan = JSON.parse(planRaw) as Readonly<Record<string, unknown>>;
  const planValidation = validateV02BSealedTestPlanContent(parsedPlan, {
    taskId: params.taskId,
    requirementVersion: params.candidate.requirementVersion,
    requirementDigest: params.expectedRequirementDigest,
    baselineRef: params.config.headSha,
    expectedPlanVersion: params.expectedPlanVersion,
    expectedCriteriaIds: params.expectedCriteriaIds,
    expectedAllowedPaths: params.config.allowedPaths,
    expectedProtectedPaths: params.config.protectedPaths,
  });
  if (!planValidation.ok || planValidation.plan === undefined) {
    const reason = planValidation.ok ? "Sealed test plan missing." : planValidation.reason;
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "verifier_error",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: reason,
      sanitizedError: reason,
      stdout: "",
      stderr: "",
      casesSha256: "0".repeat(64),
    });
  }
  const plan = planValidation.plan;
  const casesAbs = resolveEvidencePath(params.evidenceBaseDir, plan.casesScriptPath);
  const casesRaw = await readFile(casesAbs, "utf8");
  if (sha256(casesRaw) !== plan.casesSha256) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: "Independent browser cases script SHA-256 mismatch.",
      sanitizedError: "independent cases digest mismatch",
      stdout: "",
      stderr: "",
      casesSha256: plan.casesSha256,
    });
  }
  const diffAbs = resolveEvidencePath(params.evidenceBaseDir, params.candidate.diffPath);
  const diffText = await readFile(diffAbs, "utf8");
  if (sha256(diffText) !== params.candidate.diffSha256) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: "Candidate diff SHA-256 mismatch before clean-copy replay.",
      sanitizedError: "candidate diff digest mismatch",
      stdout: "",
      stderr: "",
      casesSha256: plan.casesSha256,
    });
  }

  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "verifier_error",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: `Invalid task constraints before clean-copy verification: ${appliedPolicy.constraintError}`,
      sanitizedError: appliedPolicy.constraintError,
      stdout: "",
      stderr: appliedPolicy.constraintError,
      casesSha256: plan.casesSha256,
    });
  }
  const requiredAllowedPatterns = appliedPolicy.hasAllowlistConstraint
    ? appliedPolicy.effectiveAllowedPaths
    : undefined;

  const replayDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  try {
    const baselineSnapshot = await captureWorkspaceSnapshot(replayDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const replay = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: replayDir,
      patchText: diffText,
      trustedAllowedPaths: appliedPolicy.effectiveAllowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.config.protectedPaths,
      ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS,
      timeoutMs: Math.min(params.timeoutMs, 15_000),
      signal: params.signal,
    });
    if (!replay.ok) {
      if (!replay.exitConfirmed) {
        params.onUnconfirmedExit?.(replay.reason);
      }
      return writeAndReturn({
        status: replay.cancelled ? "cancelled" : "failed",
        passed: false,
        failureCode: replay.cancelled ? "cancelled" : "clean_replay_failed",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: replay.exitConfirmed,
        exitCode: null,
        signal: null,
        summary: `Clean-copy git apply failed: ${replay.reason}`,
        sanitizedError: replay.reason,
        stdout: "",
        stderr: replay.reason,
        casesSha256: plan.casesSha256,
      });
    }
    const replayedSnapshot = await captureWorkspaceSnapshot(replayDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const actualSnapshotSha = computeWorkspaceSnapshotDigest(replayedSnapshot);
    const snapshotMatches = actualSnapshotSha === params.candidate.snapshotSha256;
    let protectedPathsUntouched = true;
    for (const [relPath, baseContent] of baselineSnapshot.files.entries()) {
      const allowed = isPathAllowedByPolicy(relPath, {
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
      }).allowed;
      if (!allowed) {
        if (replayedSnapshot.files.get(relPath) !== baseContent) {
          protectedPathsUntouched = false;
          break;
        }
      }
    }
    if (protectedPathsUntouched) {
      for (const relPath of replayedSnapshot.files.keys()) {
        const allowed = isPathAllowedByPolicy(relPath, {
          allowedPaths: params.config.allowedPaths,
          forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
          protectedPaths: params.config.protectedPaths,
          ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
        }).allowed;
        if (!allowed && !baselineSnapshot.files.has(relPath)) {
          protectedPathsUntouched = false;
          break;
        }
      }
    }
    if (!snapshotMatches || !protectedPathsUntouched) {
      const reason = !snapshotMatches
        ? `Clean-copy replayed snapshot (${actualSnapshotSha.slice(0, 12)}) does not match candidate snapshotSha256 (${params.candidate.snapshotSha256.slice(0, 12)}).`
        : "Clean-copy replay modified a file outside effective allowedPaths / task constraints or inside protected/server paths.";
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: !snapshotMatches ? "clean_replay_failed" : "out_of_bounds_modification",
        cleanReplayVerified: snapshotMatches,
        protectedPathsUntouched,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: reason,
        sanitizedError: reason,
        stdout: "",
        stderr: reason,
        casesSha256: plan.casesSha256,
      });
    }

    const sfRoot = resolveSoloforgePackageRoot();
    const playwrightEnv: Record<string, string> = {};
    for (const envKey of ["PLAYWRIGHT_BROWSERS_PATH", "SOLOFORGE_BROWSER_PATH", "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"] as const) {
      const val = process.env[envKey];
      if (typeof val === "string" && val.length > 0) {
        playwrightEnv[envKey] = val;
      }
    }
    const execRes = await executeProcess({
      executable: process.execPath,
      args: [casesAbs, "--workspace", replayDir, "--soloforge-root", sfRoot],
      cwd: sfRoot,
      ...(Object.keys(playwrightEnv).length > 0 ? { env: playwrightEnv } : {}),
      timeoutMs: Math.min(Math.max(1_000, params.timeoutMs), 120_000),
      killGraceMs: 500,
      confirmExitTimeoutMs: 2000,
      maxOutputBytes: 512 * 1024,
      signal: params.signal,
    });
    if (!execRes.summary.exitConfirmed) {
      const reason = "Isolated browser verification process exit could not be confirmed.";
      params.onUnconfirmedExit?.(reason);
      return writeAndReturn({
        status: "blocked",
        passed: false,
        failureCode: "exit_unconfirmed",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: false,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (execRes.summary.cancelled || params.signal.aborted) {
      return writeAndReturn({
        status: "cancelled",
        passed: false,
        failureCode: "cancelled",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: "Isolated browser verification was cancelled with confirmed exit.",
        sanitizedError: "cancelled",
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (execRes.summary.timedOut) {
      return writeAndReturn({
        status: "timed_out",
        passed: false,
        failureCode: "timed_out",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: "Isolated browser verification timed out with confirmed exit.",
        sanitizedError: "timed_out",
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (execRes.stderr.includes("ISOLATION_INSUFFICIENT")) {
      const reason = `Isolated browser verification blocked due to insufficient runtime isolation: ${execRes.stderr.trim()}`;
      return writeAndReturn({
        status: "blocked",
        passed: false,
        failureCode: "permission_denied",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    let parsedOut: unknown;
    try {
      parsedOut = JSON.parse(execRes.stdout.trim());
    } catch {
      const reason = `Isolated browser verifier emitted malformed JSON output (exitCode=${String(execRes.summary.exitCode)}): ${execRes.stderr.trim() || execRes.stdout.trim()}`;
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: "verifier_error",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (!isRecord(parsedOut) || !Array.isArray(parsedOut["cases"])) {
      const reason = "Isolated browser verifier JSON lacks cases array.";
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: "verifier_error",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    const rawCases = parsedOut["cases"] as V02BVerificationCaseResult[];
    const totalTests = typeof parsedOut["totalTests"] === "number" ? parsedOut["totalTests"] : rawCases.length;
    const passedTests = typeof parsedOut["passedTests"] === "number" ? parsedOut["passedTests"] : rawCases.filter((c) => c.passed).length;
    const failedTests = typeof parsedOut["failedTests"] === "number" ? parsedOut["failedTests"] : totalTests - passedTests;
    const validated = validateV02BCasesAgainstPlan(plan, {
      totalTests,
      passedTests,
      failedTests,
      cases: rawCases,
      exitCode: execRes.summary.exitCode,
    });
    if (!validated.ok) {
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: totalTests === 0 ? "zero_tests" : "candidate_evidence_mismatch",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: rawCases,
        totalTests,
        passedTests,
        failedTests,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: validated.reason,
        sanitizedError: validated.reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    const allPassed = totalTests > 0 && failedTests === 0 && execRes.summary.exitCode === 0;
    const minimalFailureHandoff = allPassed
      ? null
      : deriveV02BMinimalFailureHandoff(
          rawCases,
          params.candidate,
          plan.verificationPlanVersion,
          reportRelPath,
        );
    return writeAndReturn({
      status: allPassed ? "passed" : "failed",
      passed: allPassed,
      failureCode: allPassed ? null : "assertion_failed",
      cleanReplayVerified: true,
      protectedPathsUntouched: true,
      cases: rawCases,
      totalTests,
      passedTests,
      failedTests,
      minimalFailureHandoff,
      exitConfirmed: true,
      exitCode: execRes.summary.exitCode,
      signal: execRes.summary.signal,
      summary: allPassed
        ? `Clean-copy browser verification passed all ${String(totalTests)} independent cases (AC-1..AC-4) against frozen baseline ${params.config.headSha.slice(0, 12)}.`
        : `Clean-copy browser verification failed ${String(failedTests)}/${String(totalTests)} case(s): ${rawCases.filter((c) => !c.passed).map((c) => c.criterionId).join(", ")}.`,
      sanitizedError: allPassed ? null : rawCases.filter((c) => !c.passed).map((c) => `${c.criterionId}: ${c.message ?? c.actual}`).join(" | "),
      stdout: execRes.stdout,
      stderr: execRes.stderr,
      casesSha256: plan.casesSha256,
    });
  } finally {
    await cleanupIsolatedWorkspace(replayDir, params.tempWorkspaceParent).catch(() => undefined);
  }
}
