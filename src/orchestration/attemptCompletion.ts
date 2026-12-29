import { createHash } from "node:crypto";
import { CURRENT_CANDIDATE_DIGEST_VERSION, computeCandidateDigest } from "../roles/reviewRunner.js";
import { SqliteStateStore } from "../storage/stateStore.js";
import {
  canTransitionAttempt, canTransitionNode, canTransitionTask, type CandidateRecord,
  type EventProcessingResult, type NodeStatus,
} from "../storage/stateTypes.js";
import { computeRequirementDigest, makeId, ownsAttemptLease, validLeaseTime } from "./taskPrimitives.js";
import type { SubmitCompletionInput, SubmitCompletionResult } from "./taskContracts.js";
import { TaskEvidenceAudit } from "./evidenceAudit.js";
import { validateCompletion } from "./completionValidation.js";
import { dispatchAfterCompletion } from "./completionDispatch.js";

export class AttemptCompletion {
  constructor(private readonly store: SqliteStateStore, private readonly audit: TaskEvidenceAudit) {}

  submitAttemptCompletion(input: SubmitCompletionInput): SubmitCompletionResult {
    return this.store.runInTransaction<SubmitCompletionResult>(
      () => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const existingByEventId = this.store.getEventByEventId(input.eventId);
        if (existingByEventId !== null) {
          return {
            accepted: false,
            processingResult: "deduplicated",
            failureCode: "duplicate_event_id",
            reason: `Event ID "${input.eventId}" was already processed (seq=${String(existingByEventId.seq)}, result=${existingByEventId.processingResult}); ignoring duplicate submission.`,
            event: existingByEventId,
            task: this.store.getTask(input.taskId),
            node: this.store.getNode(input.nodeId),
            attempt: this.store.getAttempt(input.attemptId),
            candidate: null,
            createdNextNodeIds: [],
          };
        }

        const task = this.store.getTask(input.taskId);
        if (task === null) {
          return {
            accepted: false,
            processingResult: "rejected_invalid_transition",
            failureCode: "invalid_state_transition",
            reason: `Task not found: ${input.taskId}`,
            event: null,
            task: null,
            node: null,
            attempt: null,
            candidate: null,
            createdNextNodeIds: [],
          };
        }

        const node = this.store.getNode(input.nodeId);
        const attempt = this.store.getAttempt(input.attemptId);

        const rejectAndLog = (
          processingResult: EventProcessingResult,
          failureCode: string,
          reason: string,
          eventType: "event_rejected" | "event_deduplicated" = "event_rejected",
        ): SubmitCompletionResult => {
          const ev = this.store.appendEvent({
            eventId: input.eventId,
            taskId: task.taskId,
            requirementVersion: input.requirementVersion,
            nodeId: input.nodeId,
            round: input.round,
            attemptId: input.attemptId,
            attemptNo: input.attemptNo,
            leaseToken: input.leaseToken,
            eventType,
            processingResult,
            rejectionReason: reason,
            payload: {
              outcome: input.outcome,
              failureCode,
            },
            createdAt: nowIso,
          });
          return {
            accepted: false,
            processingResult,
            failureCode,
            reason,
            event: ev,
            task,
            node,
            attempt,
            candidate: null,
            createdNextNodeIds: [],
          };
        };

        if (task.status === "cancelled" || node?.status === "cancelled") {
          return rejectAndLog(
            "rejected_cancelled",
            "task_cancelled",
            `Task ${task.taskId} (or node ${input.nodeId}) is cancelled; late completion event cannot revive or advance state.`,
          );
        }
        if (
          task.status === "cancelling" &&
          input.outcome !== "cancelled" &&
          input.outcome !== "unconfirmed_exit" &&
          input.outcome !== "unknown_outcome"
        ) {
          return rejectAndLog(
            "rejected_cancelled",
            "task_cancelled",
            `Task ${task.taskId} is cancelling; only confirmed cancellation or unconfirmed_exit outcomes are accepted.`,
          );
        }

        if (node === null || node.taskId !== task.taskId) {
          return rejectAndLog(
            "rejected_invalid_transition",
            "invalid_state_transition",
            `Execution node ${input.nodeId} does not exist on task ${task.taskId}.`,
          );
        }
        if (attempt === null || attempt.taskId !== task.taskId || attempt.nodeId !== node.nodeId) {
          return rejectAndLog(
            "rejected_invalid_transition",
            "invalid_state_transition",
            `Execution attempt ${input.attemptId} does not belong to node ${node.nodeId}.`,
          );
        }

        const businessDedupKey =
          input.businessCompletionKey ?? this.computeBusinessCompletionKey(input);

        const existingAppliedByBusiness = this.store.getAppliedEventByBusinessKey(
          task.taskId,
          businessDedupKey,
        );
        if (
          existingAppliedByBusiness !== null ||
          (attempt.completionFingerprint !== null &&
            attempt.completionFingerprint === businessDedupKey)
        ) {
          return rejectAndLog(
            "deduplicated",
            "duplicate_business_completion",
            `Business completion result (${businessDedupKey}) was already applied under event "${existingAppliedByBusiness?.eventId ?? "prior"}"; refusing duplicate downstream dispatch.`,
            "event_deduplicated",
          );
        }

        if (
          input.requirementVersion !== task.currentRequirementVersion ||
          node.requirementVersion !== task.currentRequirementVersion ||
          attempt.requirementVersion !== task.currentRequirementVersion
        ) {
          return rejectAndLog(
            "rejected_stale",
            "stale_requirement_version",
            `Stale requirement version: event=${String(input.requirementVersion)}, node=${String(node.requirementVersion)}, current=${String(task.currentRequirementVersion)}.`,
          );
        }
        const maxRoundForType = this.store
          .listNodes(task.taskId)
          .filter(
            (n) =>
              n.requirementVersion === task.currentRequirementVersion &&
              n.nodeType === node.nodeType,
          )
          .reduce((max, n) => Math.max(max, n.round), node.round);
        if (
          input.round !== node.round ||
          input.round !== attempt.round ||
          node.round < maxRoundForType
        ) {
          return rejectAndLog(
            "rejected_stale",
            "stale_round",
            `Stale round: event=${String(input.round)}, node=${String(node.round)}, latestRound=${String(maxRoundForType)}.`,
          );
        }
        if (
          input.attemptNo !== attempt.attemptNo ||
          input.attemptNo !== node.latestAttemptNo
        ) {
          return rejectAndLog(
            "rejected_stale",
            "stale_attempt",
            `Stale attempt: event attemptNo=${String(input.attemptNo)}/id=${input.attemptId}, latestAttemptNo=${String(node.latestAttemptNo)}.`,
          );
        }
        if (
          input.leaseToken !== attempt.leaseToken ||
          attempt.leaseStatus !== "active" ||
          !validLeaseTime(attempt.leaseExpiresAt, nowMs)
        ) {
          return rejectAndLog(
            "rejected_lease_invalid",
            "invalid_or_expired_lease",
            `Execution lease invalid, revoked, or expired (leaseStatus=${attempt.leaseStatus}, expiresAt=${attempt.leaseExpiresAt}).`,
          );
        }
        if (node.activeAttemptId !== attempt.attemptId) {
          return rejectAndLog(
            "rejected_stale",
            "stale_attempt",
            `Attempt ${attempt.attemptId} is no longer the active attempt on node ${node.nodeId} (activeAttemptId=${String(node.activeAttemptId)}).`,
          );
        }

        const workspaceLease = this.store.getWorkspaceLease(task.workspaceKey);
        if (
          task.workflowMode === "four_role_v02c" ||
          input.workspaceLeaseToken != null ||
          (workspaceLease?.taskId === task.taskId && workspaceLease.attemptId === attempt.attemptId)
        ) {
          if (
            workspaceLease === null ||
            workspaceLease.status !== "active" ||
            !validLeaseTime(workspaceLease.expiresAt, nowMs) ||
            (task.workflowMode === "four_role_v02c" && !ownsAttemptLease(this.store, workspaceLease, attempt)) ||
            workspaceLease.holderPid !== process.pid ||
            workspaceLease.taskId !== task.taskId ||
            workspaceLease.attemptId !== attempt.attemptId ||
            workspaceLease.leaseToken !== input.workspaceLeaseToken
          ) {
            return rejectAndLog(
              "rejected_lease_invalid",
              "writer_lease_busy",
              "Attempt completion requires the current workspace lease holder.",
            );
          }
        }

        const targetNodeStatus: NodeStatus =
          input.outcome === "completed"
            ? "completed"
            : input.outcome === "unconfirmed_exit" || input.outcome === "unknown_outcome"
              ? "needs_inspection"
              : input.outcome === "blocked"
                ? "blocked"
                : input.outcome === "cancelled"
                  ? "cancelled"
                  : "failed";
        if (
          !canTransitionAttempt(attempt.status, input.outcome) ||
          !canTransitionNode(node.status, targetNodeStatus)
        ) {
          return rejectAndLog(
            "rejected_invalid_transition",
            "invalid_state_transition",
            `Illegal state transition: attempt ${attempt.status}->${input.outcome}, node ${node.status}->${targetNodeStatus}.`,
          );
        }

        const validated = validateCompletion(this.audit, input, task, node, attempt, rejectAndLog);
        if ("accepted" in validated) return validated;
        const { evidenceInputs, isDiagnosticBlockedDispatch, isExternalAttempt, handoff } = validated;

        const isUnconfirmedOutcome =
          input.outcome === "unconfirmed_exit" || input.outcome === "unknown_outcome";
        const nextLeaseStatus = isUnconfirmedOutcome ? "unconfirmed_exit" : "released";
        const artifactSealed =
          input.outcome === "completed"
            ? true
            : (input.artifactSealed ?? false);

        const updatedAttempt = this.store.updateAttempt({
          attemptId: attempt.attemptId,
          status: input.outcome,
          leaseStatus: nextLeaseStatus,
          completionFingerprint: businessDedupKey,
          ...(input.telemetry?.cliVersion !== undefined
            ? { cliVersion: input.telemetry.cliVersion }
            : {}),
          ...(input.telemetry?.requestedModel !== undefined
            ? { requestedModel: input.telemetry.requestedModel }
            : {}),
          ...(input.telemetry?.returnedModel !== undefined
            ? { returnedModel: input.telemetry.returnedModel }
            : {}),
          ...(input.telemetry?.verifiedUpstreamModel !== undefined
            ? { verifiedUpstreamModel: input.telemetry.verifiedUpstreamModel }
            : {}),
          ...(input.telemetry?.modelVerificationStatus !== undefined
            ? { modelVerificationStatus: input.telemetry.modelVerificationStatus }
            : {}),
          ...(input.telemetry?.usageSource !== undefined
            ? { usageSource: input.telemetry.usageSource }
            : {}),
          ...(input.telemetry?.billingMode !== undefined
            ? { billingMode: input.telemetry.billingMode }
            : {}),
          ...(input.telemetry?.cliLaunchCount !== undefined
            ? { cliLaunchCount: input.telemetry.cliLaunchCount }
            : {}),
          ...(input.telemetry?.totalTokens !== undefined
            ? { totalTokens: input.telemetry.totalTokens }
            : {}),
          ...(input.telemetry?.costUsd !== undefined ? { costUsd: input.telemetry.costUsd } : {}),
          ...(input.telemetry?.exitConfirmed !== undefined
            ? { exitConfirmed: input.telemetry.exitConfirmed }
            : {}),
          ...(input.telemetry?.artifactRefs !== undefined
            ? { artifactRefs: input.telemetry.artifactRefs }
            : {}),
          artifactSealed,
          failureCode: input.failureCode ?? null,
          errorSummary: input.errorSummary ?? null,
          finishedAt: nowIso,
        });

        if (isUnconfirmedOutcome) {
          this.store.forceMarkWorkspaceLeaseBlocked(
            task.workspaceKey,
            input.errorSummary ??
              `Attempt ${attempt.attemptId} ended with ${input.outcome}; workspace lease blocked until manual inspection.`,
          );
        }

        let frozenReqRecord = this.store.getRequirementVersion(task.taskId, node.requirementVersion);
        if (node.nodeType === "design" && input.outcome === "completed" && input.frozenDesign !== undefined) {
          const reqDigest = computeRequirementDigest(
            input.frozenDesign.requirementSummary,
            input.frozenDesign.acceptanceCriteria,
          );
          frozenReqRecord = this.store.updateRequirementVersion({
            taskId: task.taskId,
            version: node.requirementVersion,
            status: "frozen",
            frozenRequirementSummary: input.frozenDesign.requirementSummary,
            acceptanceCriteria: input.frozenDesign.acceptanceCriteria,
            requirementDigest: reqDigest,
            sourceDesignId: input.frozenDesign.sourceDesignId,
            sourceReportPath: input.frozenDesign.sourceReportPath,
            frozenAt: nowIso,
          });
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            attemptId: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            eventType: "requirement_frozen",
            processingResult: "applied",
            payload: {
              version: node.requirementVersion,
              requirementDigest: reqDigest,
              criterionCount: input.frozenDesign.acceptanceCriteria.length,
              sourceDesignId: input.frozenDesign.sourceDesignId,
            },
            createdAt: nowIso,
          });
        } else if (
          node.nodeType === "design" &&
          input.failureCode === "design_needs_clarification"
        ) {
          this.store.updateRequirementVersion({
            taskId: task.taskId,
            version: node.requirementVersion,
            status: "needs_clarification",
          });
        }

        let createdCandidate: CandidateRecord | null = null;
        const canSealCandidate =
          node.nodeType === "develop" &&
          input.sealedCandidate !== undefined &&
          artifactSealed === true &&
          input.telemetry?.exitConfirmed !== false &&
          (!isExternalAttempt || input.telemetry?.exitConfirmed === true) &&
          (input.outcome === "completed" || isDiagnosticBlockedDispatch);

        if (canSealCandidate && input.sealedCandidate !== undefined) {
          const sc = input.sealedCandidate;
          const candidateId = sc.candidateId ?? makeId("cand");
          const computedDigest =
            sc.candidateDigest ??
            computeCandidateDigest({
              developerRunId: sc.sourceRunId,
              allowedPaths: sc.allowedPaths ?? ["src/tags.mjs"],
              diffText: sc.diffText ?? sc.diffSha256,
              ...(frozenReqRecord?.frozenRequirementSummary !== null &&
              frozenReqRecord?.frozenRequirementSummary !== undefined
                ? { requirementSummary: frozenReqRecord.frozenRequirementSummary }
                : {}),
              ...(frozenReqRecord !== null && frozenReqRecord.acceptanceCriteria.length > 0
                ? { acceptanceCriteria: frozenReqRecord.acceptanceCriteria }
                : {}),
            });
          createdCandidate = this.store.insertCandidate({
            candidateId,
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            round: node.round,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            sourceRunId: sc.sourceRunId,
            candidateDigest: computedDigest,
            candidateDigestVersion: sc.candidateDigestVersion ?? CURRENT_CANDIDATE_DIGEST_VERSION,
            diffSha256: sc.diffSha256,
            snapshotSha256: sc.snapshotSha256,
            changedFiles: sc.changedFiles,
            diffPath: sc.diffPath,
            reportPath: sc.reportPath,
            status: "sealed",
            createdAt: nowIso,
            sealedAt: nowIso,
          });
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            attemptId: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            candidateId: createdCandidate.candidateId,
            eventType: "candidate_sealed",
            processingResult: "applied",
            payload: {
              candidateId: createdCandidate.candidateId,
              candidateDigest: createdCandidate.candidateDigest,
              candidateDigestVersion: createdCandidate.candidateDigestVersion,
              diffSha256: createdCandidate.diffSha256,
              snapshotSha256: createdCandidate.snapshotSha256,
              sourceRunId: createdCandidate.sourceRunId,
            },
            createdAt: nowIso,
          });
        }

        const effectiveCandidateId =
          createdCandidate?.candidateId ??
          input.verificationOutcome?.candidateId ??
          input.reviewOutcome?.candidateId ??
          node.candidateId;
        const effectiveCandidateDigest =
          createdCandidate?.candidateDigest ??
          input.verificationOutcome?.candidateDigest ??
          input.reviewOutcome?.candidateDigest ??
          node.candidateDigest;
        const effectivePlanVersion =
          input.testPlan?.verificationPlanVersion ??
          input.verificationOutcome?.verificationPlanVersion ??
          input.reviewOutcome?.verificationPlanVersion ??
          input.verificationPlanVersion ??
          node.verificationPlanVersion;

        for (const evInput of evidenceInputs) {
          const evidenceId = makeId("ev");
          this.store.insertEvidence({
            evidenceId,
            taskId: task.taskId,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            candidateId: evInput.candidateId !== undefined ? evInput.candidateId : effectiveCandidateId,
            candidateDigest:
              evInput.candidateDigest !== undefined
                ? evInput.candidateDigest
                : effectiveCandidateDigest,
            requirementVersion: evInput.requirementVersion ?? node.requirementVersion,
            verificationPlanVersion:
              evInput.verificationPlanVersion !== undefined
                ? evInput.verificationPlanVersion
                : effectivePlanVersion,
            evidenceType: evInput.evidenceType,
            contentSha256: evInput.contentSha256,
            filePath: evInput.filePath,
            summary: evInput.summary ?? {},
            valid: true,
            createdAt: nowIso,
          });
          this.store.appendEvent({
            taskId: task.taskId,
            requirementVersion: node.requirementVersion,
            nodeId: node.nodeId,
            round: node.round,
            attemptId: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            candidateId: effectiveCandidateId,
            eventType: "evidence_recorded",
            processingResult: "applied",
            payload: {
              evidenceId,
              evidenceType: evInput.evidenceType,
              filePath: evInput.filePath,
              contentSha256: evInput.contentSha256,
              candidateDigest: effectiveCandidateDigest,
              verificationPlanVersion: effectivePlanVersion,
            },
            createdAt: nowIso,
          });
        }

        const updatedNode = this.store.updateNode({
          nodeId: node.nodeId,
          status: targetNodeStatus,
          activeAttemptId: null,
          candidateId: effectiveCandidateId,
          candidateDigest: effectiveCandidateDigest,
          verificationPlanVersion: effectivePlanVersion,
          resultSummary: input.resultSummary ?? null,
          failureCode: input.failureCode ?? null,
          updatedAt: nowIso,
        });

        const completionEvent = this.store.appendEvent({
          eventId: input.eventId,
          taskId: task.taskId,
          requirementVersion: node.requirementVersion,
          nodeId: node.nodeId,
          round: node.round,
          attemptId: attempt.attemptId,
          attemptNo: attempt.attemptNo,
          leaseToken: attempt.leaseToken,
          candidateId: effectiveCandidateId,
          eventType: input.outcome === "completed" ? "attempt_completed" : "attempt_failed",
          businessDedupKey,
          processingResult: "applied",
          payload: {
            nodeKey: node.nodeKey,
            nodeType: node.nodeType,
            outcome: input.outcome,
            failureCode: input.failureCode ?? null,
            artifactSealed,
            candidateId: effectiveCandidateId,
            candidateDigest: effectiveCandidateDigest,
            verificationPlanVersion: effectivePlanVersion,
          },
          createdAt: nowIso,
        });

        const { createdNextNodeIds, nextTaskStatus, nextTaskReason, nextTaskFailureCode } =
          dispatchAfterCompletion(this.store, {
            task, node, input, nowIso, createdCandidate, effectivePlanVersion, frozenReqRecord, handoff,
          });

        let updatedTask = task;
        if (
          nextTaskStatus !== task.status ||
          nextTaskReason !== task.statusReason ||
          nextTaskFailureCode !== task.failureCode
        ) {
          if (nextTaskStatus !== task.status && !canTransitionTask(task.status, nextTaskStatus)) {
            throw new Error(
              `Internal state machine error: cannot transition task ${task.taskId} from ${task.status} to ${nextTaskStatus}.`,
            );
          }
          updatedTask = this.store.updateTask({
            taskId: task.taskId,
            expectedStateVersion: task.stateVersion,
            status: nextTaskStatus,
            statusReason: nextTaskReason,
            failureCode: nextTaskFailureCode,
            updatedAt: nowIso,
          });
          if (nextTaskStatus !== task.status) {
            this.store.appendEvent({
              taskId: task.taskId,
              requirementVersion: node.requirementVersion,
              nodeId: node.nodeId,
              round: node.round,
              attemptId: attempt.attemptId,
              attemptNo: attempt.attemptNo,
              candidateId: effectiveCandidateId,
              eventType: nextTaskStatus === "cancelled" ? "task_cancelled" : "task_status_changed",
              processingResult: "applied",
              payload: {
                from: task.status,
                to: nextTaskStatus,
                failureCode: nextTaskFailureCode,
                reason: nextTaskReason,
                preservedEvidenceCount: this.store.listEvidences(task.taskId).length,
              },
              createdAt: nowIso,
            });
          }
        }

        return {
          accepted: true,
          processingResult: "applied",
          failureCode: null,
          reason: "Completion event accepted and committed atomically.",
          event: completionEvent,
          task: updatedTask,
          node: updatedNode,
          attempt: updatedAttempt,
          candidate: createdCandidate,
          createdNextNodeIds,
        };
      },
      input.faultInjectBeforeCommit !== undefined
        ? { faultInjectBeforeCommit: input.faultInjectBeforeCommit }
        : undefined,
    );
  }


  private computeBusinessCompletionKey(input: SubmitCompletionInput): string {
    const canonical = JSON.stringify({
      taskId: input.taskId,
      requirementVersion: input.requirementVersion,
      nodeId: input.nodeId,
      round: input.round,
      attemptId: input.outcome === "completed" ? null : input.attemptId,
      outcome: input.outcome,
      candidateDigest:
        input.sealedCandidate?.candidateDigest ??
        input.sealedCandidate?.diffSha256 ??
        input.verificationOutcome?.candidateDigest ??
        input.reviewOutcome?.candidateDigest ??
        null,
      verificationPlanVersion:
        input.testPlan?.verificationPlanVersion ??
        input.verificationOutcome?.verificationPlanVersion ??
        input.reviewOutcome?.verificationPlanVersion ??
        input.verificationPlanVersion ??
        null,
      sourceDesignId: input.frozenDesign?.sourceDesignId ?? null,
      failureCode: input.failureCode ?? null,
    });
    return `bkey:${createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32)}`;
  }
}
