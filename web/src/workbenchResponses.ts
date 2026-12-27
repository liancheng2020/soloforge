import type * as Task from "../../shared/contracts/task.js";
import type { TaskReviewBundle, ReviewDeliverySummary, ReviewCandidateDetail, ReviewCriterionEvidenceItem } from "../../shared/contracts/review.js";

// Validate data used for rendering and decisions before it enters reactive state.
type Check = (value: unknown) => boolean;
const text: Check = v => typeof v === "string";
const flag: Check = v => typeof v === "boolean";
const count: Check = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const disabled: Check = v => v === false;
const nullable = (check: Check): Check => v => v === null || check(v);
const array = (check: Check): Check => v => Array.isArray(v) && v.every(check);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const shape = (fields: Record<string, Check>): Check => v =>
  record(v) && Object.entries(fields).every(([key, check]) => check(v[key]));
// Require a validator for each required field when a shared DTO changes.
const fieldsOf = <T>(fields: { [K in keyof T]: Check }): Check => shape(fields);
const digest: Check = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const nonempty: Check = v => typeof v === "string" && !!v.trim();
const strings = array(text);
const objects = array(record);
const id: Check = v => typeof v === "string" && /^[\w.-]{1,120}$/.test(v);
const mode: Check = v => v === "offline_mock_fixture" || v === "isolated_project_practice";
const limits = shape({
  maxStageMs: count, maxTaskMs: count, maxReworkRounds: count, maxRoleStarts: count, maxSafeRetries: count, decisionTtlMs: count,
});
const roles = (check: Check) => shape({ designer: check, developer: check, tester: check, reviewer: check });
const budgets = { limits, roleMaxLaunches: roles(count) };
const source = { source: nonempty, note: text };
const offlineCount = shape({ ...source, value: v => v === 0 });
const accounting = fieldsOf<Task.TaskBudgets["accounting"]>({
  cliLaunches: offlineCount, modelApiRequests: offlineCount, tokenUsage: shape({ ...source, value: v => v === null }),
  cost: shape({ ...source, totalUsd: v => v === null, currency: v => v === "USD" }), programmaticVerifications: shape(source),
});
const role = shape({ toolKind: text, requestedModel: text, allowedTools: strings, maxLaunches: count });
const binding = shape({ projectId: id, templateId: id, configVersion: count, roleOverrides: record });
const template = shape({ id, name: text, configVersion: count, roles: roles(role) });
const connection = shape({ id, name: text, configVersion: count, configurationErrors: strings, references: objects, verification: record });
const resolution = shape({
  schemaVersion: v => v === "v03a2.config-resolution.1", previewDigest: digest, independencePolicy: nonempty, template: record,
  roles: roles(shape({ config: role, sources: record, display: record, validation: shape({ errors: strings }) })),
  independence: shape({ report: record, configurationPrecheck: record, executionFacts: record }),
  testerIndependence: record, checks: shape({ canFreeze: flag, executionAuthorized: disabled, blockers: strings, warnings: strings }),
});
const configuration = shape({
  connections: array(connection), templates: array(template), projectBindings: array(binding), snapshots: objects,
  invalidSnapshots: array(shape({ snapshotId: id, reasons: strings })), rolePolicies: array(shape({ role: text, allowedTools: strings })),
  projects: array(shape({ id, name: text })), verification: record,
  enums: shape({ connectionProviders: strings, connectionProtocols: strings, connectionAuthTypes: strings,
    billingModes: strings, tools: strings, independencePolicies: strings, roles: strings }),
});
const project = shape({
  id, name: text, path: text, configVersion: count, git: shape({ changedFiles: strings }),
  environment: shape({ techStack: strings, runtime: record, lockfiles: strings }), hardLimits: shape({ protectedPaths: strings }),
  allowedPaths: strings, forbiddenPaths: strings, commands: record, suggestedCommands: record,
});
const taskProject = fieldsOf<Task.TaskProjectBinding>({
  id, name: text, path: text, rootPath: text, configVersion: count, branch: nullable(text), headSha: text,
  detachedHead: flag, dirty: flag, changedFileCount: count, stagedCount: count, unstagedCount: count, untrackedCount: count,
  repositoryIdentity: record, changedFiles: strings, allowedPaths: strings, forbiddenPaths: strings,
  commands: shape({ typecheck: nullable(text), test: nullable(text), build: nullable(text) }),
  hardLimits: shape({ allowOutboundRepoContent: disabled, allowDependencyInstall: disabled,
    allowRepositoryScriptExecution: disabled, protectedPaths: strings }),
});
const fixtureKind: Check = v => v === "fictional_delivery_records" || v === "isolated_project_workspace";
const preview = fieldsOf<Task.TaskPreview>({
  schemaVersion: v => v === "v03b1.task-preview.1", previewDigest: digest,
  project: taskProject, configuration: resolution, budgets: fieldsOf<Task.TaskBudgets>({ ...budgets, accounting }),
  request: shape({ title: text, requirement: text, constraints: nullable(text) }),
  execution: fieldsOf<Task.TaskExecutionDisclosure>({ mode, fixtureKind, label: text, fixtureRequirement: text,
    description: text, callsRealModel: disabled, startsRealCli: disabled, realDeliveryAuthorized: disabled,
    touchesRegisteredRepository: disabled, repositoryScriptExecutionAuthorized: disabled,
    localVerificationToolchain: text, unverifiedItems: strings }),
  checks: shape({ canCreate: flag, blockers: strings, warnings: strings }),
});
const criteria = array(shape({ id: nonempty, description: text }));
const frozenBinding = fieldsOf<Task.TaskBinding>({
  schemaVersion: v => v === "v03b1.offline-task-binding.1", taskId: id, title: nonempty, requirement: nonempty,
  requirementDigest: digest, constraints: nullable(text), executionMode: mode, project: taskProject, budgets: shape(budgets),
  fixture: shape({ kind: fixtureKind, rawRequirement: text, baselineRef: text, acceptanceCriteria: criteria }),
  configuration: fieldsOf<Task.TaskBinding["configuration"]>({
    snapshotId: id, snapshotHash: digest, previewDigest: digest, independencePolicy: nonempty,
  }),
  idempotency: shape({ keyHash: digest, requestDigest: digest }),
  authorization: shape({ offlineFixtureExecution: flag, realDelivery: disabled, realExecution: disabled,
    registeredRepositoryModification: disabled, repositoryScriptExecution: v => v === undefined || disabled(v) }),
});
const node = shape({ nodeId: id, nodeType: text, round: count, status: text });
const progress = shape({ totalNodes: count, completedNodes: count, currentNode: nullable(node) });
const diagnostic = nullable(shape({ code: text, message: text }));
const summary = shape({
  taskId: id, title: text, status: text, updatedAt: text, stateVersion: count, projectName: nullable(text),
  executionMode: nullable(mode), bindingIntegrity: text, progress, recovery: shape({ inFlight: flag }),
  result: shape({ fixtureDeliveryEligible: disabled, realDeliveryAuthorized: disabled,
    verification: v => v === "unchecked" || v === "invalid", diagnostic }),
});
const task = fieldsOf<Task.TaskView>({
  failureCode: nullable(text), statusReason: nullable(text),
  taskId: id, title: text, stateVersion: count, currentRequirementVersion: count, status: text, updatedAt: text,
  createdAt: text, executionMode: mode, bindingIntegrity: v => v === "valid" || v === "missing" || v === "invalid",
  binding: nullable(frozenBinding),
  configuration: fieldsOf<Task.TaskView["configuration"]>({ valid: flag, snapshotId: nullable(id),
    resolution: nullable(resolution), independencePolicy: nonempty, diagnostic: nullable(record) }),
  progress: v => progress(v) && shape({ nodes: array(node) })(v),
  usage: nullable(shape({ limits, remaining: record, roleStartsByRole: record, roleLaunchLimits: record, modelApiRequests: nullable(count) })),
  result: fieldsOf<Task.TaskView["result"]>({ available: flag, integrityValid: flag, simulated: v => v === true,
    reportEvidenceId: nullable(text), reportPath: nullable(text), fixtureStatus: nullable(text), fixtureDeliveryEligible: flag, realDeliveryAuthorized: disabled, diagnostic }),
  evidence: shape({ total: count, valid: count, invalid: count, diagnostics: objects }),
  pendingDecisionCount: count, controls: shape({ canDecide: flag, canCancel: flag, canResume: flag }),
  recovery: shape({ inFlight: flag, blockers: strings, failureCodes: strings, nextReadyNodeIds: strings, unsealedAttemptIds: strings }),
});
const deliverySummary = fieldsOf<ReviewDeliverySummary>({
  currentCandidateId: nullable(id), currentCandidateRound: nullable(count), currentCandidateDigest: nullable(text),
  baselineRef: text, additions: count, deletions: count, changedFiles: strings, remainingRisks: strings,
  unmetConditions: strings, unverifiedItems: strings, authorizationBasis: text, targetBranch: nullable(text),
  reworkReason: nullable(text), fixtureDeliveryEligible: flag, realDeliveryAuthorized: disabled,
  verificationSummary: fieldsOf<ReviewDeliverySummary["verificationSummary"]>({
    status: text, executed: flag, passed: nullable(flag), planVersion: nullable(text), totalCases: count,
    passedCases: count, failedCases: count, cleanReplayVerified: nullable(flag), hardChecksStatus: text,
    hardChecksPassed: count, hardChecksTotal: count, diagnostic: nullable(text), historicalFallback: nullable(record),
  }),
  reviewSummary: fieldsOf<ReviewDeliverySummary["reviewSummary"]>({
    status: text, executed: flag, verdict: nullable(text), planVersion: nullable(text), reviewerSessionId: nullable(text),
    freshSessionVerified: nullable(flag), independencePolicy: text, independenceEffectiveLevel: nullable(text),
    independencePassed: nullable(flag), diagnostic: nullable(text), historicalFallback: nullable(record),
  }),
  commitSuggestion: shape({ message: text, source: text, sourceLabel: text, note: text, eligibleForUse: flag }),
});
const layer = shape({ executed: flag, passed: nullable(flag), stale: flag, summary: text });
const criterionEvidence = array(fieldsOf<ReviewCriterionEvidenceItem>({
  id: text, description: text, verificationMethod: nullable(text), requirementVersion: count, candidateId: nullable(id),
  status: text, statusReason: text, isHistoricalConclusion: flag, hardCheckBlocked: flag, verificationPlanVersion: nullable(text),
  testerCases: objects, currentProgrammaticResults: objects, historicalProgrammaticResults: objects,
  verificationLayers: shape({ baselineVerification: shape({ recorded: flag, summary: text }),
    candidateVerification: layer, cleanCopyReplay: layer, hardChecks: layer }),
  reviewerCurrent: nullable(record), reviewerHistorical: objects, reviewerRisks: strings, provenance: strings,
}));
const run = { evidenceId: id, verificationPlanVersion: nullable(text), isCurrentPlan: flag, integrityValid: flag };
const hardChecks = array(shape({ id: text, passed: flag, evidenceRefs: strings }));
const gate = { status: text, label: text, summary: text };
const candidate = fieldsOf<ReviewCandidateDetail>({
  candidateId: id, round: count, requirementVersion: count, sourceRunId: text, candidateDigest: digest,
  diffSha256: digest, snapshotSha256: digest, status: text, lifecycleRole: text, lifecycleLabel: text,
  isCurrentRequirement: flag, isCurrentFinal: flag, changedFiles: strings, createdAt: text, sealedAt: nullable(text),
  developerSummary: shape({ integrityValid: flag, unauthorizedPaths: strings, symlinkViolations: strings }),
  diffSummary: shape({ integrityValid: flag, baselineRef: text, files: objects, additions: count, deletions: count }),
  verificationPlanVersions: strings, currentPlanVersion: nullable(text),
  verifications: array(shape({ ...run, passed: nullable(flag), cleanReplayVerified: nullable(flag), cases: objects })),
  reviews: array(shape({ ...run, risks: strings, verdict: nullable(text), freshSessionVerified: nullable(flag), criteriaResults: objects })),
  hardChecks, historicalHardChecks: hardChecks, historicalHardChecksPlanVersion: nullable(text),
  threeWayGate: shape({
    programmaticVerification: shape({ ...gate, planVersion: nullable(text) }),
    hardChecks: shape({ ...gate, failedIds: strings }), reviewerJudgment: shape({ ...gate, verdict: nullable(text) }),
    orchestratorAuthorization: shape({ authorized: flag, taskId: id, candidateId: id, candidateDigest: text,
      requirementVersion: count, verificationPlanVersion: nullable(text), matchedEvidenceIds: strings,
      failureCode: nullable(text), reason: text }),
  }),
  reworkTransition: nullable(shape({ failedCriteria: strings, handoffEvidenceRefs: strings,
    changedFilesComparison: shape({ presentInBoth: strings, addedInCurrent: strings, removedFromPrevious: strings }) })),
  criteriaEvidence: criterionEvidence,
});
const review = fieldsOf<TaskReviewBundle>({
  schemaVersion: v => v === "v03b2.task-review.1", task, header: shape({ executionProvenance: record,
    activeBlockers: strings, currentRequirementVersion: count, finalCandidateId: nullable(id) }),
  requirementVersions: array(shape({ acceptanceCriteria: criteria })), fallbackCriteriaEvidence: criterionEvidence,
  timeline: shape({
    nodes: array(shape({ dependencies: objects, attempts: array(shape({ evidenceIds: strings })) })),
    decisions: array(shape({
      decisionId: id,
      sourceRole: nullable(v => v === "designer" || v === "tester" || v === "developer" || v === "reviewer"),
      stageType: nullable(v => v === "design" || v === "test_plan" || v === "develop" || v === "verify" || v === "review"),
      round: nullable(count),
      userNote: nullable(text),
      evidenceRefs: strings,
      options: array(shape({ option: text, label: text, impact: text })),
    })),
    disagreements: array(shape({ criterionIds: strings })),
    planRevisions: array(shape({ caseIds: strings, addedCaseIds: strings, correctedCaseIds: strings })),
    failureObservations: objects, events: objects,
  }),
  candidates: array(candidate),
  evidenceIntegrity: fieldsOf<TaskReviewBundle["evidenceIntegrity"]>({
    total: count, valid: count, invalid: count, criticalInvalidCount: count, missingCount: count,
    corruptedCount: count, historicalInvalidCount: count, diagnostics: objects, summary: text,
  }),
  deliverySummary,
});

// Check only consistency of the server's decision. Never infer authorization from a passing test.
function consistentDelivery(bundle: TaskReviewBundle): boolean {
  const { task, deliverySummary: summary, header, candidates, evidenceIntegrity } = bundle;
  if (summary.fixtureDeliveryEligible !== task.result.fixtureDeliveryEligible) return false;
  if (!summary.fixtureDeliveryEligible) return true;
  const finals = candidates.filter(item => item.isCurrentFinal);
  const final = finals[0];
  if (!final || finals.length !== 1 || candidates.filter(item => item.candidateId === final.candidateId).length !== 1 ||
      !final.isCurrentRequirement || final.lifecycleRole !== "current_final" || !final.sealedAt ||
      !final.developerSummary.integrityValid || final.diffSummary.baselineRef !== summary.baselineRef ||
      final.requirementVersion !== task.currentRequirementVersion ||
      header.currentRequirementVersion !== final.requirementVersion || header.finalCandidateId !== final.candidateId ||
      summary.currentCandidateId !== final.candidateId || summary.currentCandidateDigest !== final.candidateDigest ||
      summary.currentCandidateRound !== final.round || !final.diffSummary.integrityValid ||
      evidenceIntegrity.criticalInvalidCount !== 0 || header.activeBlockers.length || summary.unmetConditions.length) return false;

  const { orchestratorAuthorization: auth, programmaticVerification, hardChecks, reviewerJudgment } = final.threeWayGate;
  const plan = final.currentPlanVersion;
  if (!auth.authorized || auth.failureCode !== null || auth.taskId !== task.taskId || auth.candidateId !== final.candidateId ||
      auth.requirementVersion !== final.requirementVersion || auth.candidateDigest !== final.candidateDigest ||
      !plan || auth.verificationPlanVersion !== plan || programmaticVerification.planVersion !== plan ||
      programmaticVerification.status !== "passed" || hardChecks.status !== "passed" || hardChecks.failedIds.length ||
      reviewerJudgment.status !== "approved" || reviewerJudgment.verdict !== "approve") return false;

  const { verificationSummary: verified, reviewSummary: reviewed } = summary;
  const matched = new Set(auth.matchedEvidenceIds);
  const verification = final.verifications.find(v => v.isCurrentPlan && v.verificationPlanVersion === plan && matched.has(v.evidenceId));
  const approval = final.reviews.find(r => r.isCurrentPlan && r.verificationPlanVersion === plan && matched.has(r.evidenceId));
  if (auth.matchedEvidenceIds.length !== 2 || !verification || !approval || verification.evidenceId === approval.evidenceId ||
      !verification.integrityValid || !verification.passed || !verification.cleanReplayVerified ||
      !approval.integrityValid || !approval.freshSessionVerified || approval.verdict !== "approve") return false;
  return verified.executed && verified.passed === true && verified.status === "passed" && verified.planVersion === plan &&
    verified.cleanReplayVerified === true && verified.totalCases > 0 && verified.passedCases === verified.totalCases &&
    verified.failedCases === 0 && verified.hardChecksStatus === "passed" && verified.hardChecksTotal > 0 &&
    verified.hardChecksTotal === final.hardChecks.length && verified.hardChecksPassed === verified.hardChecksTotal &&
    final.hardChecks.every(check => check.passed) && final.criteriaEvidence.length > 0 &&
    final.criteriaEvidence.every(item => item.status === "passed" && item.candidateId === final.candidateId &&
      item.requirementVersion === final.requirementVersion && item.verificationPlanVersion === plan) &&
    reviewed.executed && reviewed.status === "approved" && reviewed.verdict === "approve" &&
    reviewed.freshSessionVerified === true && reviewed.independencePassed === true && reviewed.planVersion === plan;
}

function isReview(value: unknown, taskId: string): value is TaskReviewBundle {
  return record(value) && review(value) && matchesTask(value["task"], taskId);
}

function matchesTask(value: unknown, taskId?: string): boolean {
  if (!record(value) || !task(value) || (taskId && value["taskId"] !== taskId)) return false;
  const result = value["result"];
  const config = value["configuration"];
  if (!record(result) || !record(config)) return false;
  if (result["fixtureDeliveryEligible"] && (value["status"] !== "ready_for_delivery" ||
      !result["available"] || !result["integrityValid"] || result["fixtureStatus"] !== "passed" ||
      value["bindingIntegrity"] !== "valid" || !config["valid"] || !config["resolution"])) return false;
  const bound = value["binding"];
  if (value["bindingIntegrity"] !== "valid") return bound === null && !config["valid"];
  if (!record(bound) || bound["taskId"] !== value["taskId"] || bound["executionMode"] !== value["executionMode"]) return false;
  if (!config["valid"]) return config["resolution"] === null;
  const frozen = bound["configuration"];
  const resolved = config["resolution"];
  return record(frozen) && record(resolved) && frozen["snapshotId"] === config["snapshotId"] &&
    frozen["previewDigest"] === resolved["previewDigest"] && frozen["independencePolicy"] === config["independencePolicy"] &&
    frozen["independencePolicy"] === resolved["independencePolicy"];
}

function validTasks(parts: string[], url: URL, method: string, body: Record<string, unknown>): boolean {
  const [, , , taskId, section, ref] = parts;
  if (!taskId) {
    if (method === "POST" || url.searchParams.has("idempotencyKey")) {
      const created = body["task"];
      return (method !== "POST" || flag(body["created"])) && record(created) && matchesTask(created) &&
        created["bindingIntegrity"] === "valid" && shape({ configuration: shape({ valid: v => v === true }) })(created);
    }
    return array(summary)(body["tasks"]) && nullable(text)(body["nextCursor"]);
  }
  if (taskId === "preview") return preview(body["preview"]);
  if (section === "review") {
    const bundle = body["review"];
    return isReview(bundle, taskId) && consistentDelivery(bundle);
  }
  if (section === "candidates") return shape({ taskId: v => v === taskId, candidateId: v => v === ref, integrityValid: flag,
    diff: nullable(shape({ files: array(shape({ hunks: array(shape({ lines: objects })) })), fileSummaries: objects })) })(body["diff"]);
  if (section === "evidences") return shape({ taskId: v => v === taskId, evidenceId: v => v === ref,
    integrity: shape({ valid: flag }), contentFormat: text })(body["evidence"]);
  const current = body["task"];
  if (!record(current) || !matchesTask(current, taskId)) return false;
  if (!section) return true;
  const action = body[section === "decisions" ? "decision" : section === "resume" ? "recovery" : "cancellation"];
  if (!record(action) || !text(action["reason"]) || !matchesTask(action["task"], taskId)) return false;
  const nested = action["task"];
  if (!record(nested) || nested["stateVersion"] !== current["stateVersion"] || nested["status"] !== current["status"]) return false;
  if (section === "decisions") return fieldsOf<Task.TaskDecisionActionResult>({
    task: record, reason: text, decisionId: v => v === ref, accepted: v => v === true, idempotent: flag,
    selectedOption: nonempty, userNote: nullable(text), resultingRequirementVersion: nullable(count), requirementUpgraded: flag,
    autoResumed: flag, resumeError: diagnostic,
  })(action) && !(action["autoResumed"] && action["resumeError"]);
  if (section === "resume") return fieldsOf<Task.TaskResumeActionResult>({
    task: record, reason: text, started: flag, alreadyRunning: flag, idempotent: flag,
    verdict: v => v === "resumable", nextReadyNodeIds: strings,
  })(action) && action["started"] !== action["alreadyRunning"] && action["alreadyRunning"] === action["idempotent"];
  if (section !== "cancel" || !fieldsOf<Task.TaskCancelActionResult>({
    task: record, reason: text, cancelled: flag, alreadyCancelled: flag, cancellationRequested: flag,
    cancellationState: v => v === "cancelled" || v === "cancelling" || v === "needs_inspection",
    activeHolderPid: nullable(count), preservedEvidenceCount: count,
  })(action)) return false;
  const confirmed = action["cancellationState"] === "cancelled";
  return action["cancelled"] === confirmed && (current["status"] === "cancelled") === confirmed &&
    (!confirmed || action["activeHolderPid"] === null) && (!action["alreadyCancelled"] || confirmed) &&
    (action["alreadyCancelled"] === true || action["cancellationRequested"] === true);
}

export function validWorkbenchResponse(path: string, method: string, body: unknown): boolean {
  if (!record(body)) return false;
  const url = new URL(path, "http://localhost");
  const parts = url.pathname.split("/").map(decodeURIComponent);
  const [, , group, key, action] = parts;
  if (group === "tasks") return validTasks(parts, url, method, body);
  if (group === "session") return body["status"] === "ready" && body["loopbackOnly"] === true;
  if (method === "DELETE") return body["removed"] === true && (group !== "projects" || nullable(id)(body["currentProjectId"]));
  if (group === "projects") {
    if (!key && method === "GET") return array(project)(body["projects"]) && nullable(id)(body["currentProjectId"]);
    if (key === "inspect") return shape({ path: text, git: record, environment: record, suggestedCommands: record, repositoryIdentity: record })(body["inspection"]);
    if (action === "role-config") return binding(body["binding"]);
    return project(body["project"]) && (key && action !== "select" ? true : nullable(id)(body["currentProjectId"]));
  }
  if (group === "configuration") {
    if (!key) return configuration(body);
    if (key === "resolve") return resolution(body["resolution"]);
    if (key === "snapshots") return shape({ id, immutable: v => v === true, executionAuthorized: disabled, resolution })(body["snapshot"]);
    if (key === "templates") return template(body["template"]);
    if (key === "connections") return connection(body["connection"]) && (method !== "PATCH" || objects(body["affectedReferences"]));
  }
  return false;
}
