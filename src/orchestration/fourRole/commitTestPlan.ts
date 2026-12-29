import { MOCK_TELEMETRY, type V02CTestPlanCommitInput } from "./attemptContracts.js";
import { type ExecutionNodeRecord } from "../../storage/stateTypes.js";
import { validateV02BSealedTestPlanContent } from "../sealedPlan/contracts.js";
import { resolveTaskPathPolicy } from "../../workspace/pathPolicy.js";
import { readJsonRecordSync, evidenceDiskOk } from "../v02cEvidence.js";
import type { CommitContext } from "./commitContext.js";

export function commitTestPlanInTx(flow: CommitContext, input: V02CTestPlanCommitInput): ExecutionNodeRecord {
  const context = flow.assertCommitContext({
    taskId: input.node.taskId,
    nodeId: input.node.nodeId,
    attemptId: input.attempt.attemptId,
    leaseToken: input.attempt.leaseToken,
    expectedNodeType: "test_plan",
  });
  const task = context.task;
  const requirement = flow.store.getRequirementVersion(task.taskId, context.node.requirementVersion);
  if (requirement === null || requirement.status !== "frozen" || requirement.requirementDigest === null) {
    throw new Error("Completion rejected: frozen current requirement is missing for Tester.");
  }
  flow.verifyCompletionFileOrThrow(input.planRelPath, input.planSha256, "test plan");
  flow.verifyCompletionFileOrThrow(input.casesRelPath, input.casesSha256, "independent cases");
  const parsedPlan = readJsonRecordSync(flow.evidenceBaseDir, input.planRelPath);
  if (!parsedPlan.ok) throw new Error(`Completion rejected: ${parsedPlan.reason}`);
  const pathPolicy = resolveTaskPathPolicy(task);
  const planCheck = validateV02BSealedTestPlanContent(parsedPlan.record, {
    sourceMode: task.configSnapshot["sourceMode"],
    taskId: task.taskId,
    requirementVersion: context.node.requirementVersion,
    requirementDigest: requirement.requirementDigest,
    baselineRef: task.baselineRef,
    expectedPlanVersion: input.plan.verificationPlanVersion,
    expectedCriteriaIds: requirement.acceptanceCriteria.map((item) => item.id.trim()),
    expectedAllowedPaths: pathPolicy.allowedPaths,
    expectedProtectedPaths: pathPolicy.protectedPaths,
  });
  if (!planCheck.ok || planCheck.plan === undefined) {
    throw new Error(`Completion rejected: ${planCheck.ok ? "sealed test plan is missing after validation" : planCheck.reason}`);
  }
  const plan = planCheck.plan;
  if (
    JSON.stringify(plan) !== JSON.stringify(input.plan) ||
    plan.casesScriptPath !== input.casesRelPath ||
    plan.casesSha256 !== input.casesSha256 ||
    plan.testerSessionId.length === 0
  ) {
    throw new Error("Completion rejected: in-memory test plan contradicts the sealed files on disk.");
  }
  const revisions = flow.store
    .listV02CPlanRevisions(task.taskId)
    .filter((item) => item.requirementVersion === input.node.requirementVersion);
  const previous = revisions.at(-1);
  if (input.revision === 1) {
    if (previous !== undefined) {
      throw new Error(`Plan revision 1 already exists for ${task.taskId}; refusing duplicate seal.`);
    }
    if (input.previousPlanVersion !== null) {
      throw new Error("Initial test plan must not declare a previous plan version.");
    }
  } else {
    if (previous === undefined || previous.revision !== input.revision - 1) {
      throw new Error(`Plan revision ${String(input.revision)} requires revision ${String(input.revision - 1)} as its predecessor.`);
    }
    if (input.previousPlanVersion !== previous.verificationPlanVersion) {
      throw new Error("Supplemental plan previousPlanVersion does not match persisted predecessor.");
    }
    if (input.changeReason.trim().length === 0) {
      throw new Error("Supplemental plan must preserve a non-empty change reason.");
    }
    const oldEvidence = flow.store.getEvidence(previous.planEvidenceId);
    if (oldEvidence === null || !evidenceDiskOk(flow.evidenceBaseDir, oldEvidence)) {
      throw new Error("Completion rejected: previous plan evidence is missing or failed disk integrity validation.");
    }
    const oldParsed = readJsonRecordSync(flow.evidenceBaseDir, oldEvidence.filePath);
    if (!oldParsed.ok) throw new Error(oldParsed.reason);
    const oldPlanValidation = validateV02BSealedTestPlanContent(oldParsed.record, {
      sourceMode: task.configSnapshot["sourceMode"],
      taskId: task.taskId,
      requirementVersion: input.node.requirementVersion,
      expectedPlanVersion: previous.verificationPlanVersion,
      expectedAllowedPaths: pathPolicy.allowedPaths,
      expectedProtectedPaths: pathPolicy.protectedPaths,
    });
    if (!oldPlanValidation.ok || oldPlanValidation.plan === undefined) {
      throw new Error(`Previous sealed plan is invalid: ${oldPlanValidation.ok ? "missing plan" : oldPlanValidation.reason}`);
    }
    const nextCases = new Map(plan.expectedCases.map((item) => [item.caseId, item]));
    const declaredCorrections = new Set(plan.correctedCaseIds ?? []);
    for (const oldCase of oldPlanValidation.plan.expectedCases) {
      const retained = nextCases.get(oldCase.caseId);
      if (retained === undefined) {
        throw new Error(`Supplemental plan deleted prior sealed case ${oldCase.caseId}; deleting failing cases is prohibited.`);
      }
      if (
        retained.criterionId !== oldCase.criterionId
      ) {
        throw new Error(`Plan revision moved prior sealed case ${oldCase.caseId} to a different acceptance criterion.`);
      }
      if (retained.title !== oldCase.title || retained.expectedBehavior !== oldCase.expectedBehavior) {
        if (!declaredCorrections.has(oldCase.caseId)) {
          throw new Error(`Plan revision rewrote prior sealed case ${oldCase.caseId} without declaring it in correctedCaseIds.`);
        }
        if (retained.expectedBehavior.trim().length === 0) {
          throw new Error(`Corrected case ${oldCase.caseId} must retain a non-empty assertion expectation.`);
        }
      }
    }
    for (const correctedId of declaredCorrections) {
      if (!oldPlanValidation.plan.expectedCases.some((item) => item.caseId === correctedId)) {
        throw new Error(`correctedCaseIds references unknown prior sealed case ${correctedId}.`);
      }
    }
  }
  const planRevision = plan.planRevision ?? 1;
  const declaredPreviousPlanVersion = plan.previousPlanVersion ?? null;
  const declaredChangeReason = plan.changeReason ?? (planRevision === 1 ? input.changeReason : undefined);
  if (
    plan.verificationPlanVersion.length === 0 ||
    plan.casesSha256 !== input.casesSha256 ||
    planRevision !== input.revision ||
    declaredPreviousPlanVersion !== input.previousPlanVersion ||
    declaredChangeReason !== input.changeReason
  ) {
    throw new Error("Supplemental plan identity fields do not match the committed plan revision.");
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
    telemetry: {
      ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
      ...(input.telemetry ?? {}),
      artifactRefs: { planPath: input.planRelPath, casesScriptPath: input.casesRelPath },
    },
    evidences: [
      {
        evidenceType: "test_plan",
        filePath: input.planRelPath,
        contentSha256: input.planSha256,
        requirementVersion: input.node.requirementVersion,
        verificationPlanVersion: plan.verificationPlanVersion,
        summary: {
          verificationPlanVersion: plan.verificationPlanVersion,
          planRevision: input.revision,
          previousPlanVersion: input.previousPlanVersion,
          changeReason: input.changeReason,
          testerSessionId: plan.testerSessionId,
          caseCount: plan.expectedCases.length,
        },
      },
      {
        evidenceType: "independent_cases",
        filePath: input.casesRelPath,
        contentSha256: input.casesSha256,
        requirementVersion: input.node.requirementVersion,
        verificationPlanVersion: input.plan.verificationPlanVersion,
        summary: {
          verificationPlanVersion: plan.verificationPlanVersion,
          casesSha256: input.casesSha256,
          testerSessionId: plan.testerSessionId,
        },
      },
    ],
  });
  const planEvidence = finished.evidences[0];
  if (planEvidence === undefined) throw new Error("Sealed test plan evidence was not persisted.");
  const oldCaseIds = previous?.caseIds ?? [];
  const nextCaseIds = plan.expectedCases.map((item) => item.caseId);
  flow.store.insertV02CPlanRevision({
    taskId: task.taskId,
    requirementVersion: input.node.requirementVersion,
    revision: input.revision,
    verificationPlanVersion: plan.verificationPlanVersion,
    previousPlanVersion: input.previousPlanVersion,
    planEvidenceId: planEvidence.evidenceId,
    testerSessionId: plan.testerSessionId,
    caseIds: nextCaseIds,
    addedCaseIds: nextCaseIds.filter((id) => !oldCaseIds.includes(id)),
    correctedCaseIds: [...new Set(plan.correctedCaseIds ?? [])],
    changeReason: input.changeReason,
    requestedByDecisionId: null,
    createdAt: flow.nowIso(),
  });
  let nextNode: ExecutionNodeRecord;
  if (input.revision === 1) {
    nextNode = flow.dispatchDevelop({
      taskId: task.taskId,
      requirementVersion: input.node.requirementVersion,
      round: 1,
    });
  } else {
    const requestedCandidateId = input.supplementalCandidateId ?? null;
    const candidate =
      (requestedCandidateId !== null ? flow.store.getCandidate(requestedCandidateId) : null) ??
      flow.store
        .listCandidates(task.taskId)
        .filter(
          (item) =>
            item.requirementVersion === input.node.requirementVersion &&
            item.status === "sealed",
        )
        .at(-1) ??
      null;
    if (candidate === null) {
      throw new Error("Supplemental plan requires an unchanged sealed candidate to reuse.");
    }
    nextNode = flow.dispatchVerify({
      taskId: task.taskId,
      requirementVersion: input.node.requirementVersion,
      candidate,
      planVersion: plan.verificationPlanVersion,
      planEvidence,
    });
    flow.setTaskStatus(
      task.taskId,
      "running",
      `Tester sealed supplemental plan ${plan.verificationPlanVersion}; reusing candidate ${candidate.candidateId} and re-running every required case.`,
      null,
    );
  }
  return nextNode;
}
