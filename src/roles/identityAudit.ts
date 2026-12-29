import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { evaluateCrossModelIndependence } from "./crossModelIndependence.js";
import { getDefaultStateDbPath, SqliteStateStore } from "../storage/stateStore.js";
import { isSafeRunId } from "../types.js";
import { participantHistory } from "./executor.js";
import { V02COrchestrator } from "../orchestration/fourRole/orchestrator.js";
import { readV02CReport } from "../orchestration/fourRole/report.js";

// This audit never resumes a task or grants delivery. A diagnostic stays a diagnostic
// even if the observed pair would satisfy a different policy.
export async function auditV02Identity(
  collabId: string,
  evidenceBaseDir: string,
  dbPath = getDefaultStateDbPath(evidenceBaseDir),
) {
  if (!isSafeRunId(collabId) || !collabId.startsWith("v02c-")) throw new Error("Expected a V02-C report ID.");
  const base = path.resolve(evidenceBaseDir);
  const store = new SqliteStateStore({ dbPath, readOnly: true });
  try {
    const task = store.getTaskByCollabId(collabId);
    if (!task || task.workflowMode !== "four_role_v02c" || path.resolve(task.evidenceDir) !== base)
      throw new Error("No current V02-C task for this report and evidence directory.");
    const reportPath = collabId + "/report.json";
    const seals = store.listEvidences(task.taskId).filter(e =>
      e.valid && e.evidenceType === "collab_report" && e.filePath === reportPath);
    const seal = seals[0];
    if (!seal || seals.length !== 1) throw new Error("Missing or ambiguous V02-C report seal.");
    const report = await readV02CReport(collabId, base, seal.contentSha256);
    if (report.collabId !== collabId || report.reportPath !== reportPath || report.taskId !== task.taskId ||
        report.taskStatus !== task.status || report.requirementVersion !== task.currentRequirementVersion ||
        report.requestedIndependencePolicy !== task.configSnapshot["independencePolicy"] ||
        report.executionMode !== (task.configSnapshot["sourceMode"] ?? "mock"))
      throw new Error("Report does not match the frozen task.");
    const participants = report.participants ?? [];
    if (report.executionMode !== "mock" && !isDeepStrictEqual(participants, participantHistory(store, task.taskId)))
      throw new Error("Report does not match the recorded CLI attempts.");

    const blockers: string[] = [];
    if (report.simulated || report.executionMode !== "real_cli") blockers.push("simulated");
    if (report.requestedIndependencePolicy !== "strict_cross_model") blockers.push("diagnostic_only");
    const candidateId = report.finalCandidateId;
    if (report.status !== "passed" || !report.deliveryEligible || !candidateId) {
      blockers.push("not_delivery_eligible");
    } else {
      const authorization = new V02COrchestrator(store, base).verifyCandidateAuthorization(task.taskId, candidateId);
      if (!authorization.authorized || !isDeepStrictEqual(authorization, report.finalAuthorization))
        throw new Error("Candidate authorization or sealed evidence mismatch.");
      if (report.executionMode !== "mock") {
        const candidate = store.getCandidate(candidateId);
        const review = store.listEvidences(task.taskId).find(e =>
          e.evidenceType === "review_report" && authorization.matchedEvidenceIds.includes(e.evidenceId));
        const developer = participants.find(p => p.role === "developer" && p.runId === candidate?.attemptId);
        const reviewer = participants.find(p => p.role === "reviewer" && p.runId === review?.attemptId);
        if (!developer || !reviewer) throw new Error("Final candidate lacks bound CLI attempts.");
        const strict = evaluateCrossModelIndependence(developer, reviewer, "strict_cross_model");
        if (!strict.passed) blockers.push(strict.failureCode ?? "cross_model_unverified");
      }
    }
    const current = store.getTask(task.taskId);
    if (!current || current.stateVersion !== task.stateVersion || current.collabId !== collabId)
      throw new Error("Task changed during identity audit.");
    return {
      collabId, candidateId, policy: report.requestedIndependencePolicy,
      executionMode: report.executionMode, strictIdentityPassed: blockers.length === 0, blockers,
      attempts: participants.map(({ role, runId, model }) => ({
        role, runId, requested: model.requestedModel, returned: model.returnedModel,
        verifiedUpstream: model.verifiedUpstreamModel, status: model.verificationStatus,
      })),
    };
  } finally {
    store.close();
  }
}
