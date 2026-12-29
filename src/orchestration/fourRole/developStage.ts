import { computeBufferSha256, makeId } from "../taskPrimitives.js";
import { RoleFailure } from "../../roles/executor.js";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactText, toRelativeEvidencePath } from "../../security/redaction.js";
import { CURRENT_CANDIDATE_DIGEST_VERSION, computeCandidateDigest } from "../../roles/reviewRunner.js";
import {
  CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS, CANDIDATE_AUTHORITY_VIOLATION_DELIVERY_FILTER_MJS,
  CANDIDATE_B_AC2_URL_PERSISTENCE_DEFECT_MJS, CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS,
  CANDIDATE_SUBTLE_SET_FILTER_CLEAR_DEFECT_MJS, cleanupDeliveryRecordsFixture,
  createDeliveryRecordsFixture, DELIVERY_FIXTURE_ALLOWED_FILE, DELIVERY_FIXTURE_ALLOWED_PATHS,
} from "../sealedPlan/fixture.js";
import { type V02BDeveloperReport } from "../sealedPlan/runner.js";
import { buildV02CDeveloperDecisionOptions, forbiddenCandidateMarkers } from "./policies.js";
import type { V02CRunResult, V02CScenario } from "./types.js";
import {
  applyDeliveredPatchToCleanWorkspace, captureWorkspaceSnapshot, computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest,
} from "../../workspace/workspaceDiff.js";
import { runSafeGit } from "../../delivery/gitPrimitives.js";
import { PROFILE_VERIFIER_IGNORE_DIRS } from "../../verification/projectProfileVerifier.js";
import { isolatedScenario } from "../../scenarios/isolated.js";

import { V02CRunCancelled, assertSupervisedAuthorization, type StageContext } from "./stageContext.js";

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

export async function developStage({
  node, timeoutIfPlannedExceeds, attempt, startedClockMs, plannedMs, availableMs, store,
  activeTaskId, effectiveScenario, effectiveFaults, hasResolvedDecisionForIssue,
  assertNotCancelled, settleStage, latestDesignEvidence, resolveIsolatedStageMeta,
  isolatedProjectConfig, orchestrator, options, stageHookInfo, finalizeDecisionPause, clock,
  runtime, supervisedRoleProvider, stageCommitTelemetry, reportEvidenceBaseDir,
  projectProfileBinding, activeProfileRoleProvider, effectiveTimeoutMs,
  effectiveTempWorkspaceParent, supervisedRun, recordSupervisedFakeCliParticipant, runRole,
  finalizeReport, executionAbort, source, taskBefore, markExitUnconfirmed, isExitUnconfirmed,
}: StageContext): Promise<V02CRunResult | undefined> {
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
      diffSha256 = computeBufferSha256(diffText);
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
        markExitUnconfirmed();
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
        if (err instanceof RoleFailure && err.unconfirmed) markExitUnconfirmed();
        throw err;
      }
    } else await writeFile(path.join(fixture.rootDir, DELIVERY_FIXTURE_ALLOWED_FILE), candidateSourceFor(effectiveScenario, node.round), "utf8");
    const afterSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
    const computed = computeWorkspaceDiff(beforeSnapshot, afterSnapshot, DELIVERY_FIXTURE_ALLOWED_PATHS);
    diffText = computed.diffText; diffSha256 = computeBufferSha256(diffText); changedFiles = computed.summary.changedFiles; unauthorizedPaths = computed.summary.unauthorizedPaths; symlinkViolations = computed.summary.symlinkViolations;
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
          markExitUnconfirmed();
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
    if (!isExitUnconfirmed()) await cleanupDeliveryRecordsFixture(fixture.rootDir).catch(() => {});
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
    node, attempt, elapsedMs: settled.elapsedMs, candidate: { candidateId, sourceRunId: devRunId, candidateDigest, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION, diffSha256, snapshotSha256, changedFiles, diffPath: diffRelPath, reportPath: reportRelPath }, developerReportPath: reportRelPath, developerReportSha256: computeBufferSha256(devReportJson), diffSha256, changedFiles, resultSummary: `Developer delivered round ${String(node.round)} candidate ${candidateId} (${devRunId}).`,
    ...(developTelemetry !== undefined ? { telemetry: developTelemetry } : {}),
  });
  return undefined;
}
