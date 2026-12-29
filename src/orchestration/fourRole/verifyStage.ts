import { computeBufferSha256, makeId } from "../taskPrimitives.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toRelativeEvidencePath } from "../../security/redaction.js";
import type { CandidateRecord, ExecutionAttemptRecord, ExecutionNodeRecord } from "../../storage/stateTypes.js";
import type { V02BSealedTestPlan, V02BVerificationReport } from "../../verification/planVerifier.js";
import {
    runV02BProgrammaticVerification
} from "../../verification/planVerifier.js";
import type { SupervisedRepositoryRunInput, V02CFaults, V02CRunResult } from "./types.js";
import { type V03CIsolatedProjectConfig } from "../../workspace/isolatedWorkspace.js";
import {
  parseProjectProfileBinding, runProjectProfileVerification, type ProjectProfileRunInput,
  type ProjectProfileTaskBinding,
} from "../../verification/projectProfileVerifier.js";
import { isolatedScenario } from "../../scenarios/isolated.js";

import { assertSupervisedAuthorization, type StageContext } from "./stageContext.js";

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
    return { report, reportRelPath, reportSha256: computeBufferSha256(text) };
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
  return { report: rewritten, reportRelPath: result.reportRelPath, reportSha256: computeBufferSha256(text) };
}

export async function verifyStage({
  node, store, orchestrator, activeTaskId, effectiveFaults, availableMs, timeoutIfPlannedExceeds,
  attempt, startedClockMs, clock, effectiveTimeoutMs, taskBefore, projectProfileBinding,
  reportEvidenceBaseDir, executionAbort, effectiveTempWorkspaceParent, isolatedProjectConfig,
  options, supervisedRun, settleStage, plannedMs, detectUnconfirmedVerifierEvidenceAnomaly,
  finalizeUnconfirmedVerifierExit, assertNotCancelled, finalizeReport, markExitUnconfirmed,
  recordVerifierExit,
}: StageContext): Promise<V02CRunResult | undefined> {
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
      recordVerifierExit(reason);
      markExitUnconfirmed();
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
  return undefined;
}
