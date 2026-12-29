import { computeBufferSha256, makeId } from "../taskPrimitives.js";
import { parseCases, RoleFailure } from "../../roles/executor.js";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toRelativeEvidencePath } from "../../security/redaction.js";
import type { V02BSealedTestPlan } from "../../verification/planVerifier.js";
import {
    generateSealedIndependentTestPlan, V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL,
    type V02CSupplementalCase
} from "../../verification/planVerifier.js";
import { buildV02CTesterDecisionOptions } from "./policies.js";
import type { V02CRunResult } from "./types.js";
import { isRecord } from "../../types.js";
import { isolatedScenario } from "../../scenarios/isolated.js";

import { assertSupervisedAuthorization, type StageContext } from "./stageContext.js";

export async function planStage({
  node, timeoutIfPlannedExceeds, attempt, startedClockMs, plannedMs, availableMs, store,
  activeTaskId, orchestrator, effectiveScenario, effectiveFaults, hasResolvedDecisionForIssue,
  assertNotCancelled, settleStage, latestDesignEvidence, resolveIsolatedStageMeta,
  isolatedProjectConfig, options, stageHookInfo, finalizeDecisionPause, runtime,
  projectProfileBinding, runRole, clock, stageCommitTelemetry, activeProfileRoleProvider,
  supervisedRun, recordSupervisedFakeCliParticipant, reportEvidenceBaseDir, source, taskBefore,
  effectiveTempWorkspaceParent, executionAbort,
}: StageContext): Promise<V02CRunResult | undefined> {
  const preTimeout = await timeoutIfPlannedExceeds({ node, attempt, startedClockMs, plannedMs, availableMs });
  if (preTimeout !== null) return preTimeout;
  const req = store.getRequirementVersion(activeTaskId, node.requirementVersion);
  if (req === null || req.status !== "frozen") throw new Error("Frozen requirement missing for Tester.");
  const previous = orchestrator.latestPlanArtifacts(activeTaskId, node.requirementVersion);
  const revision = node.round;
  const testPlanIssueKey = `ambiguity:req-v${String(node.requirementVersion)}:test_plan`;
  const triggerTestPlanAmbiguity =
    node.requirementVersion === 1 &&
    revision === 1 &&
    (effectiveScenario === "human_ambiguity_test_plan" || effectiveFaults.ambiguityAt === "test_plan") &&
    !hasResolvedDecisionForIssue(testPlanIssueKey, node.requirementVersion);
  if (triggerTestPlanAmbiguity) {
    assertNotCancelled("test plan ambiguity persistence");
    const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
    if (settled.timedOut) return settled.result;
    const designEv = latestDesignEvidence(node.requirementVersion);
    const isoMeta = resolveIsolatedStageMeta(req);
    const optionsList = isoMeta !== null && isolatedProjectConfig !== null
      ? isolatedScenario.stageDecisionOptions({
          stage: "test_plan",
          entryFile: isoMeta.entryFile,
          baselineRef: isolatedProjectConfig.headSha,
          requirement: req,
          persistence: isoMeta.persistence,
        })
      : buildV02CTesterDecisionOptions({ decisionId: "待本地裁决" });
    const recommendedOption = isoMeta !== null ? "keep_current_requirement" : "keep_url_and_memory_scope";
    const evidenceRefs = [
      ...(designEv !== undefined ? [designEv.evidenceId] : []),
      `requirement:v${String(node.requirementVersion)}`,
      node.nodeId,
    ];
    const pauseAction = orchestrator.pauseAttemptForDecision({
      node,
      attempt,
      elapsedMs: settled.elapsedMs,
      exitConfirmed: true,
      issueKey: testPlanIssueKey,
      question: "独立测试方案是否只需覆盖当前冻结的刷新边界，还是需要升级需求禁止历史缓存回写？",
      description: "测试角色在编制独立验收用例时发现刷新恢复边界存在两种解释。确认边界前不生成最终测试方案、不派发开发、不轮询模型，请本地裁决后继续。",
      options: optionsList,
      recommendedOption,
      evidenceRefs,
      criterionIds: ["AC-2"],
      failureCode: "requirement_ambiguous",
      errorSummary: "Tester requires local human clarification on refresh persistence scope before sealing the test plan.",
      resultSummary: "Tester paused for local human decision before sealing the independent test plan.",
      beforeCommitHook: () => options.testHooks?.beforeDecisionPauseCommit?.(stageHookInfo),
    });
    return await finalizeDecisionPause(pauseAction, {
      stopReason: "tester_decision_waiting_for_human",
      orchestratorDecision: (decisionId) =>
        `Local decision ${decisionId} persisted at test_plan; compute slot released while repository mutex retained.`,
    });
  }
  const supplementalCases: readonly V02CSupplementalCase[] = revision > 1 ? [V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL] : [];
  const previousPlanVersion = previous?.plan.verificationPlanVersion ?? null;
  const supplementRequest = runtime && revision > 1 ? store.listV02CDisagreements(activeTaskId)
    .filter(item => item.category === "evidence_insufficient" && item.requirementVersion === node.requirementVersion).at(-1) : undefined;
  const changeReason = supplementRequest?.reason ?? (revision > 1
    ? "Reviewer requested evidence for clearing via setFilter(null); preserve all four original cases and add an independent persistence-clearing counterexample."
    : "initial_independent_test_plan");
  const tested = runtime && projectProfileBinding === null ? await runRole({
    requirement: req.rawRequirement, criteria: req.acceptanceCriteria,
    prior: previous?.plan.scenarios ?? [], revision, changeReason,
  }) : null;
  let testerSessionId = tested?.participant.runId ?? makeId("sess-tester-v02c", clock.now());
  let testPlanTelemetry = stageCommitTelemetry;
  const sealed = projectProfileBinding !== null
    ? await (async () => {
        if (req.requirementDigest === null || req.frozenRequirementSummary === null) {
          throw new Error("Frozen requirement digest/summary missing for project-profile test_plan.");
        }
        let profPlan: {
          readonly casesScriptSource: string;
          readonly expectedCases: readonly { readonly caseId: string; readonly criterionId: string; readonly title: string; readonly expectedBehavior: string }[];
          readonly changeReason?: string;
        };
        if (activeProfileRoleProvider !== undefined) {
          assertSupervisedAuthorization(supervisedRun);
          profPlan = await activeProfileRoleProvider.plan({
            taskId: activeTaskId,
            requirementVersion: node.requirementVersion,
            rawRequirement: req.rawRequirement,
            requirementSummary: req.frozenRequirementSummary,
            acceptanceCriteria: req.acceptanceCriteria,
            binding: structuredClone(projectProfileBinding),
            planRevision: revision,
            previousPlanVersion,
          });
          const fakeRec = recordSupervisedFakeCliParticipant("tester", attempt.attemptId);
          if (fakeRec !== null) {
            testerSessionId = fakeRec.participant.runId;
            testPlanTelemetry = fakeRec.telemetry;
          }
        } else if (runtime !== undefined) {
          const planned = await runRole({
            taskId: activeTaskId,
            requirementVersion: node.requirementVersion,
            requirementSummary: req.frozenRequirementSummary,
            acceptanceCriteria: req.acceptanceCriteria,
            planRevision: revision,
            previousPlanVersion,
            changeReason,
          });
          testerSessionId = planned.participant.runId;
          const scriptSrc = planned.data["casesScriptSource"];
          const expectedRaw = planned.data["expectedCases"];
          if (typeof scriptSrc !== "string" || scriptSrc.trim().length === 0 || !Array.isArray(expectedRaw) || expectedRaw.length === 0) {
            throw new RoleFailure("corrupted_output", "Supervised Tester returned invalid test plan JSON.");
          }
          profPlan = {
            casesScriptSource: scriptSrc,
            expectedCases: expectedRaw.map((item, idx) => {
              if (
                !isRecord(item) ||
                typeof item["caseId"] !== "string" ||
                typeof item["criterionId"] !== "string" ||
                typeof item["title"] !== "string" ||
                typeof item["expectedBehavior"] !== "string"
              ) {
                throw new RoleFailure("corrupted_output", `Invalid expectedCase at index ${String(idx)}.`);
              }
              return {
                caseId: item["caseId"].trim(),
                criterionId: item["criterionId"].trim(),
                title: item["title"].trim(),
                expectedBehavior: item["expectedBehavior"].trim(),
              };
            }),
          };
        } else {
          throw new Error("Project-profile task requires projectProfileRun or supervisedRun to execute test_plan.");
        }
        const planDirName = makeId("testplan-prof", clock.now());
        const planDirAbs = path.join(reportEvidenceBaseDir, planDirName);
        await mkdir(planDirAbs, { recursive: true });
        const planRelPath = toRelativeEvidencePath(planDirName, "test-plan.json");
        const casesRelPath = toRelativeEvidencePath(planDirName, "independent-cases.mjs");
        await writeFile(path.join(planDirAbs, "independent-cases.mjs"), profPlan.casesScriptSource, "utf8");
        const casesSha256 = computeBufferSha256(profPlan.casesScriptSource);
        const verificationPlanVersion = `vp-v${String(node.requirementVersion)}.${String(revision)}-${casesSha256.slice(0, 8)}`;
        const plan: V02BSealedTestPlan = {
          schemaVersion: "v02b-test-plan.1",
          ...source,
          role: "tester",
          testerSessionId,
          createdAt: new Date(clock.now()).toISOString(),
          taskId: activeTaskId,
          requirementVersion: node.requirementVersion,
          requirementDigest: req.requirementDigest,
          baselineRef: taskBefore.baselineRef,
          verificationPlanVersion,
          allowedPaths: projectProfileBinding.allowedPaths,
          protectedPaths: projectProfileBinding.protectedPaths,
          casesScriptPath: casesRelPath,
          casesSha256,
          expectedCases: profPlan.expectedCases,
          planRevision: revision,
          previousPlanVersion,
          changeReason: profPlan.changeReason ?? changeReason,
          isolationProof: {
            readBusinessImplementation: false,
            modifiedBusinessCode: false,
            sharedDeveloperSession: false,
            inputSource: "frozen_requirement_and_baseline_only",
          },
        };
        const planJson = `${JSON.stringify(plan, null, 2)}\n`;
        await writeFile(path.join(planDirAbs, "test-plan.json"), planJson, "utf8");
        return {
          plan,
          planRelPath,
          planSha256: computeBufferSha256(planJson),
          casesRelPath,
        };
      })()
    : isolatedProjectConfig !== null
      ? await isolatedScenario.plan({
          config: isolatedProjectConfig,
          taskId: activeTaskId,
          requirement: req,
          decisions: store.listV02CDecisions(activeTaskId),
          evidenceBaseDir: reportEvidenceBaseDir,
          planDirName: makeId("testplan-v03c", clock.now()),
          testerSessionId,
          planRevision: revision,
          ...(previousPlanVersion !== null ? { previousPlanVersion } : {}),
          changeReason,
          tempWorkspaceParent: effectiveTempWorkspaceParent ?? os.tmpdir(),
          signal: executionAbort.signal,
        })
      : await generateSealedIndependentTestPlan({
          taskId: activeTaskId, requirement: req, baselineRef: taskBefore.baselineRef, evidenceBaseDir: reportEvidenceBaseDir, planDirName: makeId("testplan-v02c", clock.now()), testerSessionId,
          ...(previousPlanVersion !== null ? { previousPlanVersion } : {}),
          planRevision: revision, changeReason, supplementalCases,
          ...(runtime && tested ? {
            sourceMode: runtime.mode, scenarios: parseCases(tested.data, previous?.plan.scenarios ?? []),
            preservedCaseIds: previous?.plan.expectedCases.map(item => item.caseId) ?? [],
          } : {}),
        });
  const settled = await settleStage({ node, attempt, startedClockMs, plannedMs, availableMs });
  if (settled.timedOut) return settled.result;
  assertNotCancelled("test plan completion commit");
  const currentCandidate = revision > 1 ? store.listCandidates(activeTaskId).filter((c) => c.requirementVersion === node.requirementVersion && c.status === "sealed").at(-1) : undefined;
  orchestrator.commitTestPlan({
    node, attempt, elapsedMs: settled.elapsedMs, plan: sealed.plan, planRelPath: sealed.planRelPath, planSha256: sealed.planSha256, casesRelPath: sealed.casesRelPath, casesSha256: sealed.plan.casesSha256, revision, previousPlanVersion, changeReason, supplementalCandidateId: currentCandidate?.candidateId ?? null,
    resultSummary: revision > 1 ? `Tester sealed supplemental plan ${sealed.plan.verificationPlanVersion} (${String(sealed.plan.expectedCases.length)} cases); candidate unchanged.` : `Tester sealed independent plan ${sealed.plan.verificationPlanVersion} (${String(sealed.plan.expectedCases.length)} cases).`,
    ...(testPlanTelemetry !== undefined ? { telemetry: testPlanTelemetry } : {}),
  });
  return undefined;
}
