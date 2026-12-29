import { MOCK_TELEMETRY, type V02CDesignCommitInput } from "./attemptContracts.js";
import { type ExecutionNodeRecord } from "../../storage/stateTypes.js";
import { computeRequirementDigest } from "../taskOrchestrator.js";
import { validateV02BDesignReportContent } from "../sealedPlan/contracts.js";
import { resolveTaskPathPolicy } from "../../workspace/pathPolicy.js";
import { matchesInitialProfileCriteria } from "../../verification/projectProfileVerifier.js";
import { readJsonRecordSync } from "../v02cEvidence.js";
import type { CommitContext } from "./commitContext.js";

export function commitDesignInTx(flow: CommitContext, input: V02CDesignCommitInput): ExecutionNodeRecord {
  const context = flow.assertCommitContext({
    taskId: input.node.taskId,
    nodeId: input.node.nodeId,
    attemptId: input.attempt.attemptId,
    leaseToken: input.attempt.leaseToken,
    expectedNodeType: "design",
  });
  if (input.evidence.evidenceType !== "design_report") {
    throw new Error("Completion rejected: design node requires design_report evidence.");
  }
  flow.verifyCompletionFileOrThrow(
    input.evidence.filePath,
    input.evidence.contentSha256,
    "design report",
  );
  if (!matchesInitialProfileCriteria(context.task.configSnapshot, context.node.requirementVersion, input.acceptanceCriteria)) {
    throw new Error("Completion rejected: initial acceptance criteria differ from the workbench binding.");
  }
  const parsedDesign = readJsonRecordSync(flow.evidenceBaseDir, input.evidence.filePath);
  if (!parsedDesign.ok) throw new Error(`Completion rejected: ${parsedDesign.reason}`);
  const pathPolicy = resolveTaskPathPolicy(context.task);
  const designCheck = validateV02BDesignReportContent(parsedDesign.record, {
    sourceMode: context.task.configSnapshot["sourceMode"],
    taskId: context.task.taskId,
    requirementVersion: context.node.requirementVersion,
    baselineRef: context.task.baselineRef,
    rawRequirement: context.task.currentRequirementVersion === context.node.requirementVersion
      ? (flow.store.getRequirementVersion(context.task.taskId, context.node.requirementVersion)?.rawRequirement ?? "")
      : "",
    requirementSummary: input.frozenRequirementSummary,
    acceptanceCriteria: input.acceptanceCriteria,
    sourceDesignId: input.sourceDesignId,
    expectedAllowedPaths: pathPolicy.allowedPaths,
    expectedProtectedPaths: pathPolicy.protectedPaths,
  });
  if (!designCheck.ok) {
    throw new Error(`Completion rejected: design report content is invalid: ${designCheck.reason}`);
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
    evidences: [input.evidence],
    telemetry: {
      ...(input.attempt.executionMode === "mock" ? MOCK_TELEMETRY : {}),
      ...(input.telemetry ?? {}),
      artifactRefs: { reportPath: input.evidence.filePath },
    },
  });
  const digest = computeRequirementDigest(input.frozenRequirementSummary, input.acceptanceCriteria);
  flow.store.updateRequirementVersion({
    taskId: input.node.taskId,
    version: input.node.requirementVersion,
    status: "frozen",
    frozenRequirementSummary: input.frozenRequirementSummary,
    acceptanceCriteria: input.acceptanceCriteria,
    requirementDigest: digest,
    sourceDesignId: input.sourceDesignId,
    sourceReportPath: input.evidence.filePath,
    frozenAt: flow.nowIso(),
  });
  flow.store.appendEvent({
    taskId: input.node.taskId,
    requirementVersion: input.node.requirementVersion,
    nodeId: input.node.nodeId,
    eventType: "requirement_frozen",
    processingResult: "applied",
    payload: {
      version: input.node.requirementVersion,
      requirementDigest: digest,
      criteriaCount: input.acceptanceCriteria.length,
      sourceDesignId: input.sourceDesignId,
    },
    createdAt: flow.nowIso(),
  });
  const next = flow.dispatchTestPlan({
    taskId: input.node.taskId,
    requirementVersion: input.node.requirementVersion,
    revision: 1,
    previousPlanVersion: null,
    reason: "initial_independent_test_plan",
  });
  flow.setTaskStatus(
    input.node.taskId,
    "running",
    `Requirement v${String(input.node.requirementVersion)} frozen; Tester dispatched to seal plan revision 1.`,
    null,
  );
  void finished;
  return next;
}
