import { type V02CFinishAttemptInput, type V02CFinishAttemptResult } from "./attemptContracts.js";
import {
  type CandidateRecord, type EvidenceRecord, type ExecutionAttemptRecord, type ExecutionNodeRecord,
  type NodeType, type TaskRecord, type TaskStatus,
} from "../../storage/stateTypes.js";
import type { V02COrchestrator } from "./orchestrator.js";

// Only the orchestrator creates this view, inside the existing SQLite transaction.
export interface CommitContext extends Pick<V02COrchestrator,
  "evidenceBaseDir" | "getUsage" | "latestPlanArtifacts" | "nowIso" | "recordDisagreement" |
  "requestDecision" | "resolveReworkHandoff" | "store" | "verifyCandidateAuthorization"
> {
  assertCommitContext(input: {
    readonly taskId: string;
    readonly nodeId: string;
    readonly attemptId: string;
    readonly leaseToken: string;
    readonly expectedNodeType: NodeType;
    readonly allowCancellingForUnconfirmed?: boolean;
  }): {
    readonly task: TaskRecord;
    readonly node: ExecutionNodeRecord;
    readonly attempt: ExecutionAttemptRecord;
  };
  dispatchDevelop(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round: number;
    readonly previousVerifyNode?: ExecutionNodeRecord | null;
  }): ExecutionNodeRecord;
  dispatchReview(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly candidate: CandidateRecord;
    readonly planVersion: string;
  }): ExecutionNodeRecord;
  dispatchTestPlan(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly revision: number;
    readonly previousPlanVersion: string | null;
    readonly reason: string;
    readonly requestedByReviewNodeId?: string | null;
  }): ExecutionNodeRecord;
  dispatchVerify(input: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly candidate: CandidateRecord;
    readonly planVersion: string;
    readonly planEvidence: EvidenceRecord;
  }): ExecutionNodeRecord;
  finishAttemptInternal(input: V02CFinishAttemptInput): V02CFinishAttemptResult;
  setTaskStatus(
    taskId: string,
    target: TaskStatus,
    reason: string,
    failureCode: string | null,
  ): TaskRecord;
  verifyCompletionFileOrThrow(relPath: string, expectedSha256: string, label: string): void;
}
