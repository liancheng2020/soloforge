import { SqliteStateStore } from "../storage/stateStore.js";
import type { DependencyType, ExecutionNodeRecord, NodeRole, NodeStatus, NodeType } from "../storage/stateTypes.js";
import { makeId } from "./taskPrimitives.js";

export function createNodeInternal(
  store: SqliteStateStore,
  input: {
  readonly taskId: string;
  readonly nodeKey: string;
  readonly nodeType: NodeType;
  readonly role: NodeRole;
  readonly requirementVersion: number;
  readonly round: number;
  readonly status: NodeStatus;
  readonly inputVersion: string;
  readonly candidateId?: string | null;
  readonly candidateDigest?: string | null;
  readonly verificationPlanVersion?: string | null;
  readonly dispatchDedupKey: string;
  readonly dependencies?: readonly {
    readonly dependsOnNodeId: string;
    readonly dependencyType: DependencyType;
    readonly requiredStatus?: NodeStatus;
  }[];
  readonly createdAt?: string;
}): ExecutionNodeRecord {
  const existing = store.getNodeByDispatchDedupKey(input.taskId, input.dispatchDedupKey);
  if (existing !== null) {
    return existing;
  }
  const now = input.createdAt ?? new Date().toISOString();
  const nodeId = makeId("node");
  const node = store.insertNode({
    nodeId,
    taskId: input.taskId,
    nodeKey: input.nodeKey,
    nodeType: input.nodeType,
    role: input.role,
    requirementVersion: input.requirementVersion,
    round: input.round,
    status: input.status,
    inputVersion: input.inputVersion,
    candidateId: input.candidateId ?? null,
    candidateDigest: input.candidateDigest ?? null,
    verificationPlanVersion: input.verificationPlanVersion ?? null,
    dispatchDedupKey: input.dispatchDedupKey,
    createdAt: now,
  });
  if (input.dependencies !== undefined) {
    for (const dep of input.dependencies) {
      store.insertNodeDependency({
        taskId: input.taskId,
        nodeId: node.nodeId,
        dependsOnNodeId: dep.dependsOnNodeId,
        dependencyType: dep.dependencyType,
        requiredStatus: dep.requiredStatus ?? "completed",
      });
    }
  }
  store.appendEvent({
    taskId: input.taskId,
    requirementVersion: input.requirementVersion,
    nodeId: node.nodeId,
    round: input.round,
    candidateId: input.candidateId ?? null,
    eventType: input.dependencies && input.dependencies.length > 0 ? "node_dispatched" : "node_created",
    processingResult: "applied",
    payload: {
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      role: node.role,
      status: node.status,
      inputVersion: node.inputVersion,
      dispatchDedupKey: node.dispatchDedupKey,
      candidateDigest: node.candidateDigest,
      verificationPlanVersion: node.verificationPlanVersion,
    },
    createdAt: now,
  });
  return node;
}
