import { computeBufferSha256, makeId } from "../taskPrimitives.js";
import { parseDesign, RoleFailure } from "../../roles/executor.js";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toRelativeEvidencePath } from "../../security/redaction.js";
import {
  DELIVERY_FIXTURE_ALLOWED_PATHS, DELIVERY_FIXTURE_PROTECTED_PATHS, V02B_DEFAULT_RAW_REQUIREMENT,
  V02B_FROZEN_ACCEPTANCE_CRITERIA, V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "../sealedPlan/fixture.js";
import { type V02BDesignReport } from "../sealedPlan/runner.js";
import { buildV02CAmbiguityOptions } from "./policies.js";
import type { V02CRunResult } from "./types.js";
import { isRecord, type NumberedAcceptanceCriterion } from "../../types.js";
import { isolatedScenario } from "../../scenarios/isolated.js";

import { assertSupervisedAuthorization, type StageContext } from "./stageContext.js";

export async function designStage({
  node, store, activeTaskId, taskBefore, projectProfileBinding, timeoutIfPlannedExceeds, attempt,
  startedClockMs, plannedMs, availableMs, clock, stageCommitTelemetry, activeProfileRoleProvider,
  supervisedRun, recordSupervisedFakeCliParticipant, runtime, runRole, reportEvidenceBaseDir,
  source, settleStage, assertNotCancelled, orchestrator, mode, isolatedProjectConfig,
  effectiveTempWorkspaceParent, executionAbort, finalizeReport, options, stageHookInfo,
  finalizeDecisionPause, hasResolvedDecisionForIssue, effectiveScenario, effectiveFaults,
}: StageContext): Promise<V02CRunResult | undefined> {
  const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
  if (!req) throw new Error("Requirement version missing for design.");
  const designIssueKey = `ambiguity:req-v${String(taskBefore.currentRequirementVersion)}:design`;
  if (projectProfileBinding !== null) {
    const preTimeoutProf = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
    if (preTimeoutProf !== null) return preTimeoutProf;
    let profDesign: {
      readonly requirementSummary: string;
      readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    };
    let designerSessionId = makeId("sess-designer-prof", clock.now());
    let designTelemetry = stageCommitTelemetry;
    if (activeProfileRoleProvider !== undefined) {
      assertSupervisedAuthorization(supervisedRun);
      profDesign = await activeProfileRoleProvider.design({
        taskId: activeTaskId,
        requirementVersion: node.requirementVersion,
        rawRequirement: req.rawRequirement,
        binding: structuredClone(projectProfileBinding),
      });
      const fakeRec = recordSupervisedFakeCliParticipant("designer", attempt.attemptId);
      if (fakeRec !== null) {
        designerSessionId = fakeRec.participant.runId;
        designTelemetry = fakeRec.telemetry;
      }
    } else if (runtime !== undefined) {
      const designed = await runRole({
        taskId: activeTaskId,
        requirementVersion: node.requirementVersion,
        rawRequirement: req.rawRequirement,
        allowedPaths: projectProfileBinding.allowedPaths,
        protectedPaths: projectProfileBinding.protectedPaths,
      });
      designerSessionId = designed.participant.runId;
      const rawSummary = designed.data["summary"];
      const rawCriteria = designed.data["criteria"];
      if (typeof rawSummary !== "string" || rawSummary.trim().length === 0 || !Array.isArray(rawCriteria) || rawCriteria.length === 0) {
        throw new RoleFailure("corrupted_output", "Supervised Designer returned invalid design JSON.");
      }
      profDesign = {
        requirementSummary: rawSummary.trim(),
        acceptanceCriteria: rawCriteria.map((item, idx) => {
          if (!isRecord(item) || typeof item["id"] !== "string" || typeof item["verificationMethod"] !== "string") {
            throw new RoleFailure("corrupted_output", `Invalid criterion at index ${String(idx)}.`);
          }
          return {
            id: item["id"].trim(),
            title: typeof item["title"] === "string" && item["title"].trim().length > 0 ? item["title"].trim() : item["id"].trim(),
            description: typeof item["description"] === "string" && item["description"].trim().length > 0 ? item["description"].trim() : item["verificationMethod"].trim(),
            verificationMethod: item["verificationMethod"].trim(),
          };
        }),
      };
    } else {
      throw new Error("Project-profile task requires projectProfileRun or supervisedRun to execute design.");
    }
    const designId = makeId("v02c-design", clock.now());
    const dirAbs = path.join(reportEvidenceBaseDir, designId);
    await mkdir(dirAbs, { recursive: true });
    const reportRel = toRelativeEvidencePath(designId, "report.json");
    const designReport: V02BDesignReport = {
      schemaVersion: "v02b-design-report.1",
      ...source,
      role: "designer",
      designerSessionId,
      designId,
      taskId: activeTaskId,
      requirementVersion: node.requirementVersion,
      createdAt: new Date(clock.now()).toISOString(),
      status: "passed",
      designReadiness: "ready",
      baselineRef: taskBefore.baselineRef,
      rawRequirement: req.rawRequirement,
      requirementSummary: profDesign.requirementSummary,
      acceptanceCriteria: profDesign.acceptanceCriteria,
      allowedPaths: projectProfileBinding.allowedPaths,
      protectedPaths: projectProfileBinding.protectedPaths,
      isolationProof: { readOnly: true, modifiedBusinessCode: false },
    };
    const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
    await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
    const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
    if (settled.timedOut) return settled.result;
    assertNotCancelled("project-profile design completion commit");
    orchestrator.commitDesign({
      node,
      attempt,
      elapsedMs: settled.elapsedMs,
      frozenRequirementSummary: profDesign.requirementSummary,
      acceptanceCriteria: profDesign.acceptanceCriteria,
      sourceDesignId: designId,
      evidence: {
        evidenceType: "design_report",
        filePath: reportRel,
        contentSha256: computeBufferSha256(designJson),
        requirementVersion: node.requirementVersion,
        summary: {
          designId,
          criteriaCount: profDesign.acceptanceCriteria.length,
          requirementVersion: node.requirementVersion,
          projectId: projectProfileBinding.projectId,
        },
      },
      resultSummary: `${supervisedRun !== undefined ? (mode === "real_cli" ? "Supervised CLI" : "Supervised fake_cli") : "Offline mock"} Designer froze project-profile requirement v${String(node.requirementVersion)} with ${String(profDesign.acceptanceCriteria.length)} acceptance criteria.`,
      ...(designTelemetry !== undefined ? { telemetry: designTelemetry } : {}),
    });
  } else if (isolatedProjectConfig !== null) {
    const preTimeoutIso = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
    if (preTimeoutIso !== null) return preTimeoutIso;
    const isoDesign = await isolatedScenario.design({
      config: isolatedProjectConfig,
      requirement: req,
      decisions: store.listV02CDecisions(activeTaskId),
      tempWorkspaceParent: effectiveTempWorkspaceParent ?? os.tmpdir(),
      signal: executionAbort.signal,
    });
    if (isoDesign.kind !== "ready") {
      assertNotCancelled("isolated design settlement");
      const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
      if (settled.timedOut) return settled.result;
      if (isoDesign.kind === "unsupported") {
        assertNotCancelled("isolated design rejection");
        orchestrator.abortAttempt({
          taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken,
          outcome: "blocked", failureCode: "design_not_ready", errorSummary: isoDesign.reason, resultSummary: isoDesign.reason, exitConfirmed: true, artifactSealed: false, elapsedMs: settled.elapsedMs,
        });
        orchestrator.markStopped(activeTaskId, "blocked", isoDesign.reason, "design_not_ready");
        return await finalizeReport({
          status: "blocked", deliveryEligible: false, failureCode: "design_not_ready", stopReason: isoDesign.reason, orchestratorDecision: isoDesign.reason, writeReport: true,
        });
      }
      if (isoDesign.kind === "needs_decision") {
        assertNotCancelled("isolated requirement ambiguity persistence");
        const pauseAction = orchestrator.pauseAttemptForDecision({
          node,
          attempt,
          elapsedMs: settled.elapsedMs,
          exitConfirmed: true,
          issueKey: designIssueKey,
          question: isoDesign.question,
          description: isoDesign.description,
          options: isoDesign.options,
          recommendedOption: isoDesign.recommendedOption,
          evidenceRefs: [...isoDesign.evidenceRefs, node.nodeId],
          failureCode: "requirement_ambiguous",
          errorSummary: isoDesign.question,
          resultSummary: isoDesign.description,
          beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
        });
        return await finalizeDecisionPause(pauseAction, {
          stopReason: "requirement_ambiguity_waiting_for_human",
          orchestratorDecision: (decisionId) =>
            `Local decision ${decisionId} persisted for ${isoDesign.entryFile}; task paused before developer dispatch with zero model polling.`,
        });
      }
      const exhaustiveIsoDesign: never = isoDesign;
      throw new Error(`Unhandled non-ready isolated design state: ${String(exhaustiveIsoDesign)}`);
    }
    const designId = makeId("v02c-design", clock.now());
    const dirAbs = path.join(reportEvidenceBaseDir, designId);
    await mkdir(dirAbs, { recursive: true });
    const reportRel = toRelativeEvidencePath(designId, "report.json");
    const designReport: V02BDesignReport = {
      schemaVersion: "v02b-design-report.1", ...source, role: "designer", designerSessionId: makeId("sess-designer-v03c", clock.now()), designId, taskId: activeTaskId, requirementVersion: node.requirementVersion, createdAt: new Date(clock.now()).toISOString(), status: "passed", designReadiness: "ready", baselineRef: taskBefore.baselineRef, rawRequirement: req.rawRequirement, requirementSummary: isoDesign.summary, acceptanceCriteria: isoDesign.criteria, allowedPaths: isolatedProjectConfig.allowedPaths, protectedPaths: isolatedProjectConfig.protectedPaths, isolationProof: { readOnly: true, modifiedBusinessCode: false },
    };
    const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
    await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
    const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
    if (settled.timedOut) return settled.result;
    assertNotCancelled("isolated design completion commit");
    orchestrator.commitDesign({
      node, attempt, elapsedMs: settled.elapsedMs, frozenRequirementSummary: isoDesign.summary, acceptanceCriteria: isoDesign.criteria, sourceDesignId: designId,
      evidence: { evidenceType: "design_report", filePath: reportRel, contentSha256: computeBufferSha256(designJson), requirementVersion: node.requirementVersion, summary: { designId, criteriaCount: isoDesign.criteria.length, requirementVersion: node.requirementVersion, entryFile: isoDesign.entryFile } },
      resultSummary: `Designer froze isolated-project requirement v${String(node.requirementVersion)} (${isoDesign.entryFile}) with ${String(isoDesign.criteria.length)} acceptance criteria.`,
      ...(stageCommitTelemetry !== undefined ? { telemetry: stageCommitTelemetry } : {}),
    });
  } else {
  const design = runtime ? await runRole({ requirement: req.rawRequirement, mandatory: V02B_FROZEN_ACCEPTANCE_CRITERIA }) : null;
  const triggerAmbiguity =
    design?.data["ambiguous"] === true ||
    (!hasResolvedDecisionForIssue(designIssueKey, node.requirementVersion) &&
      taskBefore.currentRequirementVersion === 1 &&
      (effectiveScenario === "human_ambiguity" ||
        effectiveScenario === "human_wait" ||
        effectiveFaults.ambiguityAt === "design"));
  const preTimeout = await timeoutIfPlannedExceeds({
    node,
    attempt,
    startedClockMs,
    plannedMs: triggerAmbiguity && effectiveScenario === "human_wait" ? 0 : plannedMs,
    availableMs,
  });
  if (preTimeout !== null) return preTimeout;
  if (triggerAmbiguity) {
    assertNotCancelled("requirement ambiguity persistence");
    const budget = await settleStage({
      node, attempt, startedClockMs, availableMs,
      plannedMs: effectiveScenario === "human_wait" && !runtime ? 0 : plannedMs,
    });
    if (budget.timedOut) return budget.result;
    const pauseAction = orchestrator.pauseAttemptForDecision({
      node,
      attempt,
      elapsedMs: budget.elapsedMs,
      exitConfirmed: true,
      issueKey: designIssueKey,
      question: "清除筛选后，旧本地存储中的 uncertain 是否还能恢复筛选？",
      description: "冻结需求要求清除后刷新显示全部，但没有说明旧本地缓存与 URL 冲突时的优先级。需要本地人工裁决后再继续，不调用模型查询进度。",
      options: buildV02CAmbiguityOptions({ decisionId: "待本地裁决", baseRawRequirement: V02B_DEFAULT_RAW_REQUIREMENT }),
      recommendedOption: "url_only",
      evidenceRefs: [`requirement:v${String(taskBefore.currentRequirementVersion)}`, node.nodeId],
      failureCode: "requirement_ambiguous",
      errorSummary: "Designer cannot uniquely resolve clear-filter semantics for legacy cached state.",
      resultSummary: "Requirement ambiguity requires local human adjudication; no code was changed.",
      beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
    });
    return await finalizeDecisionPause(pauseAction, {
      stopReason: "requirement_ambiguity_waiting_for_human",
      orchestratorDecision: (decisionId) =>
        `Local decision ${decisionId} persisted; task paused before freezing ambiguous requirement, compute slot released.`,
    });
  }
  const frozen = design ? parseDesign(design.data) : null;
  const summary = frozen?.summary ?? req.frozenRequirementSummary ?? V02B_FROZEN_REQUIREMENT_SUMMARY;
  const criteria = frozen?.criteria ?? (req.acceptanceCriteria.length > 0 ? req.acceptanceCriteria : V02B_FROZEN_ACCEPTANCE_CRITERIA);
  const designId = makeId("v02c-design", clock.now());
  const dirAbs = path.join(reportEvidenceBaseDir, designId);
  await mkdir(dirAbs, { recursive: true });
  const reportRel = toRelativeEvidencePath(designId, "report.json");
  const designReport: V02BDesignReport = {
    schemaVersion: "v02b-design-report.1", ...source, role: "designer", designerSessionId: design?.participant.runId ?? makeId("sess-designer-v02c", clock.now()), designId, taskId: activeTaskId, requirementVersion: node.requirementVersion, createdAt: new Date(clock.now()).toISOString(), status: "passed", designReadiness: "ready", baselineRef: taskBefore.baselineRef, rawRequirement: req.rawRequirement, requirementSummary: summary, acceptanceCriteria: criteria, allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS, protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS, isolationProof: { readOnly: true, modifiedBusinessCode: false },
  };
  const designJson = `${JSON.stringify(designReport, null, 2)}\n`;
  await writeFile(path.join(dirAbs, "report.json"), designJson, "utf8");
  const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
  if (settled.timedOut) return settled.result;
  assertNotCancelled("design completion commit");
  orchestrator.commitDesign({
    node, attempt, elapsedMs: settled.elapsedMs, frozenRequirementSummary: summary, acceptanceCriteria: criteria, sourceDesignId: designId,
    evidence: { evidenceType: "design_report", filePath: reportRel, contentSha256: computeBufferSha256(designJson), requirementVersion: node.requirementVersion, summary: { designId, criteriaCount: criteria.length, requirementVersion: node.requirementVersion } },
    resultSummary: `Designer froze requirement v${String(node.requirementVersion)} with ${String(criteria.length)} acceptance criteria.`,
    ...(stageCommitTelemetry !== undefined ? { telemetry: stageCommitTelemetry } : {}),
  });
  }
  return undefined;
}
