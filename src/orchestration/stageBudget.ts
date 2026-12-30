import type { ExecutionAttemptRecord, ExecutionNodeRecord } from "../storage/stateTypes.js";
import type { V02COrchestrator } from "./fourRole/orchestrator.js";
import type { V02CClock, V02CRunResult, V02CRunStatus } from "./fourRole/types.js";

export interface FinalReportInput {
  readonly status: V02CRunStatus;
  readonly deliveryEligible: boolean;
  readonly failureCode: string | null;
  readonly stopReason: string;
  readonly orchestratorDecision: string;
  readonly sanitizedError?: string | null;
  readonly writeReport: boolean;
  readonly preserveTaskReportPointer?: boolean;
}

interface StageWindow {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly startedClockMs: number;
  readonly plannedMs: number | null;
  readonly availableMs: number;
  readonly allowWallTimeout?: boolean;
  readonly boundaryCountsAsTimeout?: boolean;
  readonly confirmedNotStarted?: boolean;
  readonly authenticationFailed?: boolean;
}

export function createStageBudget({
  orchestrator, activeTaskId, clock, unconfirmedTimeout, onUnconfirmedExit, finalizeReport,
}: {
  orchestrator: V02COrchestrator;
  activeTaskId: string;
  clock: V02CClock;
  unconfirmedTimeout: boolean;
  onUnconfirmedExit: () => void;
  finalizeReport: (input: FinalReportInput) => Promise<V02CRunResult>;
}) {
  async function settleStage(params: StageWindow): Promise<
    | { readonly timedOut: true; readonly result: V02CRunResult }
    | { readonly timedOut: false; readonly elapsedMs: number }
  > {
    // Simulated work stops at the deadline. Real work is billed at observed duration.
    const duration = params.plannedMs ?? Math.max(0, clock.now() - params.startedClockMs);
    const exceeded = params.allowWallTimeout !== false && (
      duration > params.availableMs || (params.boundaryCountsAsTimeout && duration === params.availableMs)
    );
    const elapsedMs = exceeded && params.plannedMs !== null ? params.availableMs : duration;
    if (params.plannedMs !== null) clock.advance?.(elapsedMs);
    if (!exceeded) return { timedOut: false, elapsedMs };
    const policy = orchestrator.getPolicy(activeTaskId);
    const code = params.availableMs === policy.maxStageMs ? "stage_timeout" : "task_time_limit";
    const unconfirmed = unconfirmedTimeout;
    const timeoutReason = unconfirmed
      ? `Simulated ${params.node.nodeType} timeout could not confirm child-process exit; writer lease stays blocked for inspection.`
      : code === "stage_timeout"
        ? `Node ${params.node.nodeKey} exceeded the single-stage execution limit of ${String(policy.maxStageMs)}ms and was terminated with confirmed exit.`
        : `Task cumulative execution limit of ${String(policy.maxTaskMs)}ms was exhausted while executing ${params.node.nodeKey}; stage was terminated with confirmed exit.`;
    const reason = params.authenticationFailed && !unconfirmed
      ? timeoutReason + " The role reported HTTP 401 before timeout."
      : timeoutReason;
    orchestrator.abortAttempt({
      taskId: activeTaskId,
      nodeId: params.node.nodeId,
      attemptId: params.attempt.attemptId,
      leaseToken: params.attempt.leaseToken,
      outcome: unconfirmed ? "unconfirmed_exit" : "timed_out",
      failureCode: unconfirmed ? "exit_unconfirmed" : code,
      errorSummary: reason,
      resultSummary: reason,
      exitConfirmed: !unconfirmed,
      confirmedNotStarted: !unconfirmed && params.confirmedNotStarted === true,
      artifactSealed: false,
      elapsedMs,
    });
    if (unconfirmed) {
      onUnconfirmedExit();
      const result = await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "exit_unconfirmed",
        stopReason: reason,
        orchestratorDecision: "Timeout termination was not confirmed; task moved to needs_inspection and the workspace lease remains blocked.",
        writeReport: true,
      });
      return { timedOut: true, result };
    }
    orchestrator.markStopped(activeTaskId, "failed", reason, code);
    const result = await finalizeReport({
      status: "timed_out",
      deliveryEligible: false,
      failureCode: code,
      stopReason: code === "stage_timeout" ? "stage_execution_limit_exceeded" : "task_execution_time_exhausted",
      orchestratorDecision: reason,
      writeReport: true,
    });
    return { timedOut: true, result };
  }

  async function timeoutIfPlannedExceeds(params: StageWindow): Promise<V02CRunResult | null> {
    if (params.plannedMs === null || params.plannedMs <= params.availableMs) return null;
    const timeout = await settleStage(params);
    return timeout.timedOut ? timeout.result : null;
  }

  return { timeoutIfPlannedExceeds, settleStage };
}
