import { MOCK_TELEMETRY, type V02CDevelopCommitInput } from "./attemptContracts.js";
import { type ExecutionNodeRecord } from "../../storage/stateTypes.js";
import { validateV02BDeveloperReportContent } from "../sealedPlan/contracts.js";
import { readJsonRecordSync } from "../v02cEvidence.js";
import type { CommitContext } from "./commitContext.js";

export function commitDevelopInTx(flow: CommitContext, input: V02CDevelopCommitInput): ExecutionNodeRecord {
  const context = flow.assertCommitContext({
    taskId: input.node.taskId,
    nodeId: input.node.nodeId,
    attemptId: input.attempt.attemptId,
    leaseToken: input.attempt.leaseToken,
    expectedNodeType: "develop",
  });
  const requirement = flow.store.getRequirementVersion(
    context.task.taskId,
    context.node.requirementVersion,
  );
  if (requirement === null || requirement.status !== "frozen" || requirement.sourceDesignId === null) {
    throw new Error("Completion rejected: frozen requirement/design is missing for Developer completion.");
  }
  if (
    input.candidate.changedFiles.length !== input.changedFiles.length ||
    input.candidate.changedFiles.some((item, index) => item !== input.changedFiles[index])
  ) {
    throw new Error("Completion rejected: candidate changedFiles contradict the submitted Developer result.");
  }
  flow.verifyCompletionFileOrThrow(
    input.developerReportPath,
    input.developerReportSha256,
    "developer report",
  );
  flow.verifyCompletionFileOrThrow(
    input.candidate.diffPath,
    input.candidate.diffSha256,
    "candidate diff",
  );
  const parsedDeveloper = readJsonRecordSync(flow.evidenceBaseDir, input.developerReportPath);
  if (!parsedDeveloper.ok) throw new Error(`Completion rejected: ${parsedDeveloper.reason}`);
  const expectedHandoff = flow.resolveReworkHandoff(
    context.task.taskId,
    context.node.requirementVersion,
    context.node.round,
  );
  if (input.diffSha256 !== input.candidate.diffSha256) {
    throw new Error("Completion rejected: developer evidence diff digest contradicts the candidate payload.");
  }
  const developerCheck = validateV02BDeveloperReportContent(parsedDeveloper.record, {
    sourceMode: context.task.configSnapshot["sourceMode"],
    taskId: context.task.taskId,
    requirementVersion: context.node.requirementVersion,
    round: context.node.round,
    baselineRef: context.task.baselineRef,
    frozenDesignId: requirement.sourceDesignId,
    sourceRunId: input.candidate.sourceRunId,
    diffPath: input.candidate.diffPath,
    diffSha256: input.candidate.diffSha256,
    snapshotSha256: input.candidate.snapshotSha256,
    changedFiles: input.changedFiles,
    expectedReworkHandoff: expectedHandoff,
  });
  if (!developerCheck.ok || developerCheck.developerSessionId === undefined) {
    throw new Error(`Completion rejected: developer report content is invalid: ${developerCheck.ok ? "developer session missing" : developerCheck.reason}`);
  }
  const finished = flow.finishAttemptInternal({
    taskId: input.node.taskId,
    nodeId: input.node.nodeId,
    attemptId: input.attempt.attemptId,
    leaseToken: input.attempt.leaseToken,
    outcome: "completed",
    exitConfirmed: true,
    artifactSealed: true,
    elapsedMs: input.elapsedMs,
    resultSummary: input.resultSummary,
    candidate: input.candidate,
    telemetry: {
      ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
      ...(input.telemetry ?? {}),
      artifactRefs: {
        reportPath: input.developerReportPath,
        diffPath: input.candidate.diffPath,
      },
    },
    evidences: [
      {
        evidenceType: "developer_report",
        filePath: input.developerReportPath,
        contentSha256: input.developerReportSha256,
        candidateId: input.candidate.candidateId,
        candidateDigest: input.candidate.candidateDigest,
        requirementVersion: input.node.requirementVersion,
        summary: { round: input.node.round, runId: input.candidate.sourceRunId },
      },
      {
        evidenceType: "candidate_diff",
        filePath: input.candidate.diffPath,
        contentSha256: input.diffSha256,
        candidateId: input.candidate.candidateId,
        candidateDigest: input.candidate.candidateDigest,
        requirementVersion: input.node.requirementVersion,
        summary: { changedFiles: input.changedFiles },
      },
    ],
  });
  if (finished.candidate === null) throw new Error("Candidate was not sealed.");
  const plan = flow.latestPlanArtifacts(input.node.taskId, input.node.requirementVersion);
  if (plan === null) throw new Error("No sealed current-version test plan exists for verification.");
  const next = flow.dispatchVerify({
    taskId: input.node.taskId,
    requirementVersion: input.node.requirementVersion,
    candidate: finished.candidate,
    planVersion: plan.plan.verificationPlanVersion,
    planEvidence: plan.planEvidence,
  });
  flow.setTaskStatus(
    input.node.taskId,
    "running",
    `Candidate ${finished.candidate.candidateId} sealed; programmatic verification dispatched under current plan ${plan.plan.verificationPlanVersion}.`,
    null,
  );
  return next;
}
