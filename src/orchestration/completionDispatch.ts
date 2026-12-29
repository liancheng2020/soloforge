import { SqliteStateStore } from "../storage/stateStore.js";
import {
  canTransitionCandidate, canTransitionNode, type CandidateRecord, type DependencyType,
  type ExecutionNodeRecord, type TaskStatus, type TaskRecord, type RequirementVersionRecord,
} from "../storage/stateTypes.js";
import { buildReworkHandoffSummary } from "./sealedPlan/contracts.js";
import type { V02BMinimalFailureHandoff } from "../verification/planVerifier.js";
import { DEFAULT_VERIFICATION_PLAN_VERSION } from "./taskPrimitives.js";
import type { SubmitCompletionInput } from "./taskContracts.js";
import { isFanInWorkflowMode, isFourRoleV02BWorkflow } from "./reportValidation.js";
import { invalidateCandidatesForCancellation } from "./cancellation.js";
import { createNodeInternal } from "./nodeDispatch.js";

export function dispatchAfterCompletion(store: SqliteStateStore, context: {
  task: TaskRecord;
  node: ExecutionNodeRecord;
  input: SubmitCompletionInput;
  nowIso: string;
  createdCandidate: CandidateRecord | null;
  effectivePlanVersion: string | null;
  frozenReqRecord: RequirementVersionRecord | null;
  handoff: V02BMinimalFailureHandoff | null;
}) {
  const { task, node, input, nowIso, createdCandidate, effectivePlanVersion, frozenReqRecord, handoff } = context;
  const createdNextNodeIds: string[] = [];
  let nextTaskStatus: TaskStatus = task.status;
  let nextTaskReason: string | null = task.statusReason;
  let nextTaskFailureCode: string | null = task.failureCode;

  if (input.outcome === "completed") {
    if (node.nodeType === "design" && frozenReqRecord !== null) {
      const reqInputVer = `req:v${String(node.requirementVersion)}:${frozenReqRecord.requirementDigest ?? "none"}`;
      if (isFanInWorkflowMode(task.workflowMode)) {
        const tpDedup = `test_plan:req-v${String(node.requirementVersion)}:r1`;
        const tpExisted = store.getNodeByDispatchDedupKey(task.taskId, tpDedup) !== null;
        const tpNode = createNodeInternal(store, {
          taskId: task.taskId,
          nodeKey: tpDedup,
          nodeType: "test_plan",
          role: "tester",
          requirementVersion: node.requirementVersion,
          round: 1,
          status: "ready",
          inputVersion: reqInputVer,
          dispatchDedupKey: tpDedup,
          dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "requirement" }],
          createdAt: nowIso,
        });
        if (!tpExisted) {
          createdNextNodeIds.push(tpNode.nodeId);
        }

        const devDedup = `develop:req-v${String(node.requirementVersion)}:r1`;
        const devExisted = store.getNodeByDispatchDedupKey(task.taskId, devDedup) !== null;
        const devNode = createNodeInternal(store, {
          taskId: task.taskId,
          nodeKey: devDedup,
          nodeType: "develop",
          role: "developer",
          requirementVersion: node.requirementVersion,
          round: 1,
          status: "ready",
          inputVersion: reqInputVer,
          dispatchDedupKey: devDedup,
          dependencies:
            task.workflowMode === "four_role_v02b"
              ? [
                  { dependsOnNodeId: node.nodeId, dependencyType: "requirement" },
                  { dependsOnNodeId: tpNode.nodeId, dependencyType: "test_plan" },
                ]
              : [{ dependsOnNodeId: node.nodeId, dependencyType: "requirement" }],
          createdAt: nowIso,
        });
        if (!devExisted) {
          createdNextNodeIds.push(devNode.nodeId);
        }
      } else {
        const devDedup = `develop:req-v${String(node.requirementVersion)}:r1`;
        const devExisted = store.getNodeByDispatchDedupKey(task.taskId, devDedup) !== null;
        const devNode = createNodeInternal(store, {
          taskId: task.taskId,
          nodeKey: devDedup,
          nodeType: "develop",
          role: "developer",
          requirementVersion: node.requirementVersion,
          round: 1,
          status: "ready",
          inputVersion: reqInputVer,
          dispatchDedupKey: devDedup,
          dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "requirement" }],
          createdAt: nowIso,
        });
        if (!devExisted) {
          createdNextNodeIds.push(devNode.nodeId);
        }
      }
      nextTaskStatus = "running";
      nextTaskReason = `Requirement v${String(node.requirementVersion)} frozen; downstream execution dispatched.`;
      nextTaskFailureCode = null;
    } else if (node.nodeType === "develop" && createdCandidate !== null) {
      if (task.workflowMode === "collab_v01") {
        const planVer = effectivePlanVersion ?? DEFAULT_VERIFICATION_PLAN_VERSION;
        const revDedup = `review:req-v${String(node.requirementVersion)}:cand-${createdCandidate.candidateDigest}:plan-${planVer}`;
        const revExisted = store.getNodeByDispatchDedupKey(task.taskId, revDedup) !== null;
        const revNode = createNodeInternal(store, {
          taskId: task.taskId,
          nodeKey: `review:req-v${String(node.requirementVersion)}:r${String(node.round)}:${createdCandidate.candidateDigest.slice(0, 12)}`,
          nodeType: "review",
          role: "reviewer",
          requirementVersion: node.requirementVersion,
          round: node.round,
          status: "ready",
          inputVersion: `req:v${String(node.requirementVersion)}|cand:${createdCandidate.candidateDigest}|plan:${planVer}`,
          candidateId: createdCandidate.candidateId,
          candidateDigest: createdCandidate.candidateDigest,
          verificationPlanVersion: planVer,
          dispatchDedupKey: revDedup,
          dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "candidate" }],
          createdAt: nowIso,
        });
        if (!revExisted) {
          createdNextNodeIds.push(revNode.nodeId);
        }
        nextTaskStatus = "running";
        nextTaskReason = `Candidate ${createdCandidate.candidateId} sealed; independent review dispatched.`;
        nextTaskFailureCode = null;
      } else if (isFanInWorkflowMode(task.workflowMode)) {
        const dispatchedVerify = tryDispatchFanInVerify(store,
          task.taskId,
          node.requirementVersion,
          createdCandidate,
          node,
          nowIso,
        );
        if (dispatchedVerify !== null) {
          createdNextNodeIds.push(dispatchedVerify.nodeId);
          nextTaskReason = `Both candidate ${createdCandidate.candidateId} and test plan ready; verification dispatched.`;
        } else {
          nextTaskReason = `Candidate ${createdCandidate.candidateId} sealed; waiting for test_plan prerequisite.`;
        }
        nextTaskStatus = "running";
        nextTaskFailureCode = null;
      }
    } else if (node.nodeType === "test_plan") {
      if (isFanInWorkflowMode(task.workflowMode)) {
        const candidatesForReq = store
          .listCandidates(task.taskId)
          .filter(
            (c) =>
              c.requirementVersion === node.requirementVersion &&
              c.status === "sealed",
          );
        for (const cand of candidatesForReq) {
          const devNode = store.getNode(cand.nodeId);
          if (devNode !== null && devNode.status === "completed") {
            const dispatchedVerify = tryDispatchFanInVerify(store,
              task.taskId,
              node.requirementVersion,
              cand,
              devNode,
              nowIso,
            );
            if (dispatchedVerify !== null) {
              createdNextNodeIds.push(dispatchedVerify.nodeId);
            }
          }
        }
        nextTaskStatus = "running";
        nextTaskReason =
          createdNextNodeIds.length > 0
            ? `Test plan (${String(effectivePlanVersion)}) ready and candidate sealed; verification dispatched.`
            : `Test plan (${String(effectivePlanVersion)}) ready; waiting for sealed candidate.`;
        nextTaskFailureCode = null;
      }
    } else if (node.nodeType === "verify" && input.verificationOutcome !== undefined) {
      const vo = input.verificationOutcome;
      if (vo.passed) {
        const revDedup = `review:req-v${String(node.requirementVersion)}:cand-${vo.candidateDigest}:plan-${vo.verificationPlanVersion}`;
        const revExisted = store.getNodeByDispatchDedupKey(task.taskId, revDedup) !== null;
        const revNode = createNodeInternal(store, {
          taskId: task.taskId,
          nodeKey: `review:req-v${String(node.requirementVersion)}:r${String(node.round)}:${vo.candidateDigest.slice(0, 12)}`,
          nodeType: "review",
          role: "reviewer",
          requirementVersion: node.requirementVersion,
          round: node.round,
          status: "ready",
          inputVersion: `req:v${String(node.requirementVersion)}|cand:${vo.candidateDigest}|plan:${vo.verificationPlanVersion}`,
          candidateId: vo.candidateId,
          candidateDigest: vo.candidateDigest,
          verificationPlanVersion: vo.verificationPlanVersion,
          dispatchDedupKey: revDedup,
          dependencies: [{ dependsOnNodeId: node.nodeId, dependencyType: "verification" }],
          createdAt: nowIso,
        });
        if (!revExisted) {
          createdNextNodeIds.push(revNode.nodeId);
        }
        nextTaskStatus = "running";
        nextTaskReason = `Verification passed for candidate ${vo.candidateId}; review dispatched.`;
        nextTaskFailureCode = null;
      } else {
        const cand = store.getCandidate(vo.candidateId);
        if (cand !== null && canTransitionCandidate(cand.status, "rejected")) {
          store.updateCandidateStatus(cand.candidateId, "rejected");
          store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            candidateId: cand.candidateId,
            eventType: "candidate_status_changed",
            processingResult: "applied",
            payload: {
              from: cand.status,
              to: "rejected",
              reason: vo.summary ?? `Verification failed for candidate ${cand.candidateId}.`,
            },
            createdAt: nowIso,
          });
        }
        const v02bHandoff = handoff;
        const maxReworkRounds = isFourRoleV02BWorkflow(task.workflowMode)
          ? Math.min(vo.maxReworkRounds ?? 1, 1)
          : (vo.maxReworkRounds ?? 1);
        const isAssertionDefect = isFourRoleV02BWorkflow(task.workflowMode)
          ? input.failureCode === "assertion_failed" && v02bHandoff !== null
          : input.failureCode === undefined ||
            input.failureCode === null ||
            input.failureCode === "assertion_failed";
        const canDispatchControlledRework =
          task.workflowMode === "four_role_v02b" &&
          vo.allowRework !== false &&
          isAssertionDefect &&
          maxReworkRounds >= 1 &&
          node.round <= maxReworkRounds;
        if (canDispatchControlledRework) {
          const nextRound = node.round + 1;
          const reworkDedup = `develop:req-v${String(node.requirementVersion)}:r${String(nextRound)}`;
          const reworkExisted =
            store.getNodeByDispatchDedupKey(task.taskId, reworkDedup) !== null;
          const reqRec = store.getRequirementVersion(task.taskId, node.requirementVersion);
          const designNode = store
            .listNodes(task.taskId)
            .find(
              (n) =>
                n.nodeType === "design" &&
                n.requirementVersion === node.requirementVersion &&
                n.status === "completed",
            );
          const reworkDeps: {
            readonly dependsOnNodeId: string;
            readonly dependencyType: DependencyType;
          }[] = [{ dependsOnNodeId: node.nodeId, dependencyType: "verification" }];
          if (designNode !== undefined) {
            reworkDeps.push({ dependsOnNodeId: designNode.nodeId, dependencyType: "requirement" });
          }
          const reworkNode = createNodeInternal(store, {
            taskId: task.taskId,
            nodeKey: reworkDedup,
            nodeType: "develop",
            role: "developer",
            requirementVersion: node.requirementVersion,
            round: nextRound,
            status: "ready",
            inputVersion: `req:v${String(node.requirementVersion)}:${reqRec?.requirementDigest ?? "none"}:rework-from-${vo.candidateId}:r${String(nextRound)}`,
            verificationPlanVersion: vo.verificationPlanVersion,
            dispatchDedupKey: reworkDedup,
            dependencies: reworkDeps,
            createdAt: nowIso,
          });
          if (!reworkExisted) {
            createdNextNodeIds.push(reworkNode.nodeId);
          }
          nextTaskStatus = "running";
          nextTaskReason = v02bHandoff !== null
            ? buildReworkHandoffSummary(v02bHandoff, nextRound)
            : `Verification failed for candidate ${vo.candidateId} (round ${String(node.round)}); dispatched controlled rework round ${String(nextRound)}.`;
          nextTaskFailureCode = null;
        } else {
          nextTaskStatus = "failed";
          nextTaskReason = vo.summary ?? `Verification failed for candidate ${vo.candidateId}.`;
          nextTaskFailureCode = input.failureCode ?? "assertion_failed";
        }
      }
    } else if (node.nodeType === "review" && input.reviewOutcome !== undefined) {
      const ro = input.reviewOutcome;
      const cand = store.getCandidate(ro.candidateId);
      if (ro.deliveryEligible) {
        if (cand !== null && canTransitionCandidate(cand.status, "verified")) {
          store.updateCandidateStatus(cand.candidateId, "verified");
          store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            candidateId: cand.candidateId,
            eventType: "candidate_status_changed",
            processingResult: "applied",
            payload: { from: cand.status, to: "verified" },
            createdAt: nowIso,
          });
        }
        nextTaskStatus = "ready_for_delivery";
        nextTaskReason =
          ro.summary ??
          `Candidate ${ro.candidateId} passed independent review and local delivery gates (local only; no remote push).`;
        nextTaskFailureCode = null;
      } else {
        if (cand !== null && canTransitionCandidate(cand.status, "rejected")) {
          store.updateCandidateStatus(cand.candidateId, "rejected");
        }
        nextTaskStatus = "failed";
        nextTaskReason = ro.summary ?? `Review did not approve candidate ${ro.candidateId}.`;
        nextTaskFailureCode = input.failureCode ?? "review_changes_requested";
      }
    }
  } else {
    if (
      node.nodeType === "develop" &&
      input.outcome === "blocked" &&
      input.allowDiagnosticDispatchOnBlocked === true &&
      createdCandidate !== null
    ) {
      const planVer = effectivePlanVersion ?? DEFAULT_VERIFICATION_PLAN_VERSION;
      const revDedup = `review:req-v${String(node.requirementVersion)}:cand-${createdCandidate.candidateDigest}:plan-${planVer}`;
      const revExisted = store.getNodeByDispatchDedupKey(task.taskId, revDedup) !== null;
      const revNode = createNodeInternal(store, {
        taskId: task.taskId,
        nodeKey: `review:req-v${String(node.requirementVersion)}:r${String(node.round)}:${createdCandidate.candidateDigest.slice(0, 12)}`,
        nodeType: "review",
        role: "reviewer",
        requirementVersion: node.requirementVersion,
        round: node.round,
        status: "ready",
        inputVersion: `req:v${String(node.requirementVersion)}|cand:${createdCandidate.candidateDigest}|plan:${planVer}`,
        candidateId: createdCandidate.candidateId,
        candidateDigest: createdCandidate.candidateDigest,
        verificationPlanVersion: planVer,
        dispatchDedupKey: revDedup,
        dependencies: [
          {
            dependsOnNodeId: node.nodeId,
            dependencyType: "candidate",
            requiredStatus: "blocked",
          },
        ],
        createdAt: nowIso,
      });
      if (!revExisted) {
        createdNextNodeIds.push(revNode.nodeId);
      }
      nextTaskStatus = "running";
      nextTaskReason = `Developer blocked (${String(input.failureCode)}); diagnostic review dispatched (deliveryEligible remains false).`;
      nextTaskFailureCode = input.failureCode ?? null;
    } else if (input.outcome === "unconfirmed_exit" || input.outcome === "unknown_outcome") {
      nextTaskStatus = "needs_inspection";
      nextTaskReason =
        input.errorSummary ??
        "Subprocess exit could not be confirmed or outcome is unknown; manual inspection required.";
      nextTaskFailureCode =
        input.failureCode ??
        (input.outcome === "unconfirmed_exit" ? "exit_unconfirmed" : "unknown_process_state");
    } else if (input.outcome === "blocked") {
      nextTaskStatus =
        input.failureCode === "design_needs_clarification" ? "waiting_decision" : "blocked";
      nextTaskReason = input.errorSummary ?? input.resultSummary ?? `Node ${node.nodeKey} blocked.`;
      nextTaskFailureCode = input.failureCode ?? null;
    } else if (input.outcome === "cancelled") {
      for (const otherNode of store.listNodes(task.taskId)) {
        if (otherNode.nodeId !== node.nodeId && canTransitionNode(otherNode.status, "cancelled")) {
          store.updateNode({
            nodeId: otherNode.nodeId,
            status: "cancelled",
            activeAttemptId: null,
            failureCode: "cancelled",
            resultSummary: input.errorSummary ?? "Execution cancelled.",
            updatedAt: nowIso,
          });
        }
      }
      invalidateCandidatesForCancellation(
        store,
        task.taskId,
        node.requirementVersion,
        input.errorSummary ?? "Execution cancelled.",
        nowIso,
      );
      nextTaskStatus = "cancelled";
      nextTaskReason = input.errorSummary ?? "Execution cancelled.";
      nextTaskFailureCode = "cancelled";
    } else {
      nextTaskStatus = "failed";
      nextTaskReason = input.errorSummary ?? input.resultSummary ?? `Node ${node.nodeKey} failed.`;
      nextTaskFailureCode = input.failureCode ?? null;
    }
  }

  return { createdNextNodeIds, nextTaskStatus, nextTaskReason, nextTaskFailureCode };
}

function tryDispatchFanInVerify(
  store: SqliteStateStore,
  taskId: string,
  requirementVersion: number,
  candidate: CandidateRecord,
  developNode: ExecutionNodeRecord,
  nowIso: string,
): ExecutionNodeRecord | null {
  const testPlanNode = store
    .listNodes(taskId)
    .find(
      (n) =>
        n.nodeType === "test_plan" &&
        n.requirementVersion === requirementVersion &&
        n.status === "completed" &&
        n.verificationPlanVersion !== null,
    );
  if (testPlanNode === null || testPlanNode === undefined || testPlanNode.verificationPlanVersion === null) {
    return null;
  }
  const testPlanEvidence = store
    .listEvidences(taskId)
    .find(
      (ev) =>
        ev.valid &&
        ev.nodeId === testPlanNode.nodeId &&
        ev.evidenceType === "test_plan" &&
        ev.requirementVersion === requirementVersion &&
        ev.verificationPlanVersion === testPlanNode.verificationPlanVersion,
    );
  if (testPlanEvidence === undefined) {
    return null;
  }
  const planVer = testPlanNode.verificationPlanVersion;
  const verifyDedupKey = `verify:req-v${String(requirementVersion)}:cand-${candidate.candidateDigest}:plan-${planVer}`;
  const existing = store.getNodeByDispatchDedupKey(taskId, verifyDedupKey);
  if (existing !== null) {
    return null;
  }
  return createNodeInternal(store, {
    taskId,
    nodeKey: `verify:req-v${String(requirementVersion)}:r${String(candidate.round)}:${candidate.candidateDigest.slice(0, 12)}:${planVer}`,
    nodeType: "verify",
    role: "verifier",
    requirementVersion,
    round: candidate.round,
    status: "ready",
    inputVersion: `req:v${String(requirementVersion)}|cand:${candidate.candidateDigest}|plan:${planVer}`,
    candidateId: candidate.candidateId,
    candidateDigest: candidate.candidateDigest,
    verificationPlanVersion: planVer,
    dispatchDedupKey: verifyDedupKey,
    dependencies: [
      { dependsOnNodeId: developNode.nodeId, dependencyType: "candidate" },
      { dependsOnNodeId: testPlanNode.nodeId, dependencyType: "test_plan" },
    ],
    createdAt: nowIso,
  });
}
