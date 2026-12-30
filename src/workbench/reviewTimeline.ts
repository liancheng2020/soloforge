import { type ReviewTimelineAttempt, type ReviewTimelineNode, type ReviewEventHighlight } from "./reviewTypes.js";
import { redactText } from "../security/redaction.js";
import { type SqliteStateStore } from "../storage/stateStore.js";
import type { ExecutionAttemptRecord, NodeDependencyRecord, OrchestrationEventRecord } from "../storage/stateTypes.js";
import type { V02CPlanRevisionRecord } from "../orchestration/fourRole/types.js";
import type { EvidenceValidationContext } from "./evidenceValidator.js";

function provenanceForAttempt(attempt: ExecutionAttemptRecord): {
  readonly category: ReviewTimelineAttempt["provenanceCategory"];
  readonly label: string;
} {
  if (attempt.executionMode === "programmatic" || attempt.role === "verifier") {
    return { category: "programmatic_verifier", label: "程序实测验证器（非 Agent）" };
  }
  if (attempt.executionMode === "real_cli") {
    return { category: "real_cli_role", label: "真实外部 CLI 角色" };
  }
  if (attempt.executionMode === "fake_cli") {
    return { category: "fake_cli_role", label: "离线替身 CLI 角色" };
  }
  return { category: "mock_role", label: "离线 Mock 角色" };
}

function summarizeEvent(event: OrchestrationEventRecord): string {
  const payload = event.payload;
  if (event.eventType === "notification_delivery_confirmed") {
    const verifiedBy = typeof payload["verifiedBy"] === "string" ? redactText(payload["verifiedBy"]) : null;
    const parts: string[] = [event.eventType, "真实送达已人工确认（不构成远程审批）"];
    if (verifiedBy !== null) parts.push(`确认人=${verifiedBy}`);
    return parts.join(" · ");
  }
  const reason = typeof payload["reason"] === "string" ? redactText(payload["reason"]) : null;
  const status = typeof payload["to"] === "string" ? payload["to"] : typeof payload["status"] === "string" ? payload["status"] : null;
  const parts: string[] = [event.eventType];
  if (status !== null) parts.push(`状态=${status}`);
  if (event.candidateId !== null) parts.push(`候选=${event.candidateId}`);
  if (reason !== null) parts.push(reason.slice(0, 180));
  return parts.join(" · ");
}

export function buildReviewTimeline(
  { detail, nodeById }: EvidenceValidationContext,
  usageEntries: ReturnType<SqliteStateStore["listV02CUsage"]>,
  planRevByKey: ReadonlyMap<string, V02CPlanRevisionRecord>,
) {
  const usageMsByAttemptId = new Map<string, number>();
  const usageEntryByAttemptId = new Map<string, (typeof usageEntries)[number]>();
  for (const entry of usageEntries) {
    if (entry.attemptId !== null) {
      usageMsByAttemptId.set(entry.attemptId, (usageMsByAttemptId.get(entry.attemptId) ?? 0) + entry.elapsedMs);
      usageEntryByAttemptId.set(entry.attemptId, entry);
    }
  }

  // Execution timeline
  const depsByNodeId = new Map<string, NodeDependencyRecord[]>();
  for (const dep of detail.dependencies) {
    const list = depsByNodeId.get(dep.nodeId) ?? [];
    list.push(dep);
    depsByNodeId.set(dep.nodeId, list);
  }
  const attemptsByNodeId = new Map<string, ExecutionAttemptRecord[]>();
  for (const att of detail.attempts) {
    const list = attemptsByNodeId.get(att.nodeId) ?? [];
    list.push(att);
    attemptsByNodeId.set(att.nodeId, list);
  }
  const evidenceIdsByAttemptId = new Map<string, string[]>();
  for (const ev of detail.evidences) {
    if (ev.attemptId !== null) {
      const list = evidenceIdsByAttemptId.get(ev.attemptId) ?? [];
      list.push(ev.evidenceId);
      evidenceIdsByAttemptId.set(ev.attemptId, list);
    }
  }
  const orderedNodes = [...detail.nodes].sort(
    (a, b) =>
      a.requirementVersion - b.requirementVersion ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.round - b.round ||
      a.nodeId.localeCompare(b.nodeId),
  );
  const timelineNodes: ReviewTimelineNode[] = orderedNodes.map((node) => {
    const nodeDeps = (depsByNodeId.get(node.nodeId) ?? []).map((dep) => {
      const upstream = nodeById.get(dep.dependsOnNodeId);
      return {
        dependsOnNodeId: dep.dependsOnNodeId,
        dependsOnNodeKey: upstream?.nodeKey ?? null,
        dependsOnNodeType: upstream?.nodeType ?? null,
        dependencyType: dep.dependencyType,
        requiredStatus: dep.requiredStatus,
        satisfied: upstream?.status === dep.requiredStatus,
      };
    });
    const nodeAttempts = [...(attemptsByNodeId.get(node.nodeId) ?? [])]
      .sort((a, b) => a.attemptNo - b.attemptNo || a.startedAt.localeCompare(b.startedAt))
      .map((att) => {
        const prov = provenanceForAttempt(att);
        // Older four-role runs copied the node result into the attempt error.
        // A completed review may still carry a failure code and require action.
        const duplicateSuccess = att.status === "completed" && att.failureCode === null &&
          att.errorSummary === node.resultSummary;
        const ledgerMs = usageMsByAttemptId.get(att.attemptId);
        const ledgerEntry = usageEntryByAttemptId.get(att.attemptId);
        const computedMs = att.finishedAt !== null
          ? Math.max(0, Date.parse(att.finishedAt) - Date.parse(att.startedAt))
          : null;
        return {
          attemptId: att.attemptId,
          attemptNo: att.attemptNo,
          status: att.status,
          executorKind: att.executorKind,
          executionMode: att.executionMode,
          provenanceCategory: prov.category,
          provenanceLabel: prov.label,
          startedAt: att.startedAt,
          finishedAt: att.finishedAt,
          durationMs: ledgerMs ?? computedMs,
          requestedModel: ledgerEntry?.requestedModel ?? att.requestedModel,
          returnedModel: ledgerEntry?.returnedModel ?? att.returnedModel,
          verifiedUpstreamModel: ledgerEntry?.verifiedUpstreamModel ?? att.verifiedUpstreamModel,
          modelVerificationStatus: ledgerEntry?.modelVerificationStatus ?? att.modelVerificationStatus,
          usageSource: ledgerEntry?.usageSource ?? att.usageSource,
          billingMode: ledgerEntry?.billingMode ?? att.billingMode,
          cliLaunches: ledgerEntry !== undefined ? ledgerEntry.cliLaunches : att.cliLaunchCount,
          modelApiRequests: ledgerEntry !== undefined ? ledgerEntry.modelApiRequests : null,
          totalTokens: ledgerEntry !== undefined ? ledgerEntry.totalTokens : att.totalTokens,
          costUsd: ledgerEntry !== undefined ? ledgerEntry.settledCostUsd : att.costUsd,
          costSource: ledgerEntry?.costSource ?? null,
          reservedCostUsd: ledgerEntry?.reservedCostUsd ?? null,
          settlementStatus: ledgerEntry?.settlementStatus ?? null,
          exitConfirmed: att.exitConfirmed,
          artifactSealed: att.artifactSealed,
          failureCode: att.failureCode,
          errorSummary: att.errorSummary !== null && !duplicateSuccess ? redactText(att.errorSummary) : null,
          evidenceIds: evidenceIdsByAttemptId.get(att.attemptId) ?? [],
        };
      });
    const planRev = node.verificationPlanVersion !== null
      ? planRevByKey.get(`${String(node.requirementVersion)}::${node.verificationPlanVersion}`)?.revision ?? null
      : null;
    return {
      nodeId: node.nodeId,
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      role: node.role,
      actorCategory: node.role === "verifier" || node.nodeType === "verify" ? "programmatic_verifier" : "role_agent",
      requirementVersion: node.requirementVersion,
      round: node.round,
      status: node.status,
      candidateId: node.candidateId,
      candidateDigest: node.candidateDigest,
      verificationPlanVersion: node.verificationPlanVersion,
      isRework: node.nodeType === "develop" && node.round > 1,
      isSupplemental: (node.nodeType === "test_plan" && node.round > 1) || (planRev !== null && planRev > 1),
      resultSummary: node.resultSummary !== null ? redactText(node.resultSummary) : null,
      failureCode: node.failureCode,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      dependencies: nodeDeps,
      attempts: nodeAttempts,
    };
  });

  const interestingEventTypes = new Set<OrchestrationEventRecord["eventType"]>([
    "task_created",
    "requirement_frozen",
    "requirement_superseded",
    "candidate_sealed",
    "candidate_status_changed",
    "disagreement_classified",
    "supplement_requested",
    "decision_requested",
    "decision_resolved",
    "decision_expired",
    "notification_delivery_confirmed",
    "execution_limit_reached",
    "safe_retry_scheduled",
    "task_status_changed",
    "task_cancel_requested",
    "task_cancelled",
  ]);
  const events: ReviewEventHighlight[] = detail.events
    .filter((ev) => interestingEventTypes.has(ev.eventType) && ev.processingResult === "applied")
    .slice(-60)
    .map((ev) => ({
      seq: ev.seq,
      eventId: ev.eventId,
      eventType: ev.eventType,
      requirementVersion: ev.requirementVersion,
      round: ev.round,
      nodeId: ev.nodeId,
      candidateId: ev.candidateId,
      processingResult: ev.processingResult,
      summary: summarizeEvent(ev),
      createdAt: ev.createdAt,
    }));
  const deduplicatedEventCount = detail.events.filter((ev) => ev.processingResult === "deduplicated").length;
  const rejectedEventCount = detail.events.filter((ev) => ev.processingResult.startsWith("rejected_")).length;
  return { timelineNodes, events, deduplicatedEventCount, rejectedEventCount };
}
