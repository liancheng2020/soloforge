import type * as Task from "../../shared/contracts/task.js";
import type {
  TaskReviewBundle,
  ReviewDeliverySummary,
  ReviewCandidateDetail,
  ReviewCriterionEvidenceItem,
  ReviewDecisionNotificationDeliveryReceipt,
  ReviewDecisionNotificationSummary,
} from "../../shared/contracts/review.js";
import type {
  DeliveryCredentialStatusView,
  DeliveryExecuteResponse,
  DeliveryHostAuthorizationView,
  DeliveryPreviewView,
  DeliveryReconcileResponse,
  DeliveryRecordView,
} from "../../shared/contracts/delivery.js";
import type {
  FeishuConfirmDeliveryResponse,
  FeishuCredentialRef,
  FeishuPreflightCredentialCheck,
  FeishuPreflightIssue,
  FeishuPreflightResult,
  FeishuProjectBindingView,
  FeishuRealDeliveryAuthorizationScope,
  FeishuServerPolicyView,
} from "../../shared/contracts/feishuNotification.js";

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
const persistedMode: Check = v => mode(v) || v === "supervised_delivery";
const money: Check = v => typeof v === "number" && Number.isFinite(v) && v >= 0;
const completeness: Check = v => v === "complete" || v === "partial" || v === "unknown";
const enforcementMode: Check = v => v === "count_and_time" || v === "strict_monetary";
const settlementStatus: Check = v => v === "reserved" || v === "settled" || v === "released";
const budgetGuardrail = shape({
  enforcementMode, maxBudgetUsd: nullable(money), estimatedAttemptCostUsd: nullable(money),
  hardCapEnforced: flag, unattendedStrictMonetaryAllowed: flag, countAndTimeLimitsAccepted: flag, policyNote: text,
});
const tokenTotals = shape({
  inputTokens: nullable(count), outputTokens: nullable(count), cacheReadTokens: nullable(count),
  cacheCreationTokens: nullable(count), totalTokens: nullable(count), knownTotalTokensSubtotal: nullable(count),
  completeness, knownAttemptCount: count, unknownAttemptCount: count,
});
const monetarySummary = shape({
  enforcementMode, maxBudgetUsd: nullable(money), estimatedAttemptCostUsd: nullable(money),
  hardCapEnforced: flag, unattendedStrictMonetaryAllowed: flag, countAndTimeLimitsAccepted: flag,
  reservedCostUsd: money, settledKnownCostUsd: nullable(money), committedCostUsd: money,
  remainingBudgetUsd: nullable(money), unknownCostExposureUsd: money, hasUnverifiedMonetarySpend: flag, policyNote: text,
});
const roleBreakdown = shape({
  role: nonempty, roleStarts: count, launchLimit: nullable(count), remainingLaunches: nullable(count),
  cliLaunches: nullable(count), modelApiRequests: nullable(count), knownModelApiRequestsSubtotal: nullable(count),
  modelApiRequestsCompleteness: completeness, elapsedExecutionMs: count,
  totalTokens: nullable(count), knownTotalTokensSubtotal: nullable(count), tokensCompleteness: completeness,
  costUsd: nullable(money), knownCostSubtotalUsd: nullable(money), costCompleteness: completeness,
  reservedCostUsd: money, requestedModels: strings, modelVerificationStatuses: strings, costSources: strings,
});
const attemptLedgerDetail = shape({
  quotaKey: nonempty, nodeId: nullable(text), attemptId: nullable(text), role: nullable(text),
  category: v => v === "role_start" || v === "programmatic_verify", units: count, logicalRound: nullable(count),
  safeRetry: flag, cliLaunches: nullable(count), modelApiRequests: nullable(count),
  requestedModel: nullable(text), returnedModel: nullable(text), verifiedUpstreamModel: nullable(text),
  modelVerificationStatus: nullable(text), inputTokens: nullable(count), outputTokens: nullable(count),
  cacheReadTokens: nullable(count), cacheCreationTokens: nullable(count), totalTokens: nullable(count),
  usageSource: nullable(text), billingMode: nullable(text), costSource: nullable(text),
  reservedCostUsd: nullable(money), settledCostUsd: nullable(money), settlementStatus,
  elapsedMs: count, startedAt: text, finishedAt: nullable(text),
});
const optional = (check: Check): Check => v => v === undefined || check(v);
const limits = shape({
  maxStageMs: count, maxTaskMs: count, maxReworkRounds: count, maxRoleStarts: count, maxSafeRetries: count, decisionTtlMs: count,
});
const roles = (check: Check) => shape({ designer: check, developer: check, tester: check, reviewer: check });
const budgets = { limits, roleMaxLaunches: roles(count) };
const source = { source: nonempty, note: text };
const previewCount = shape({ ...source, value: v => v === 0 || v === null });
const accounting = fieldsOf<Task.TaskBudgets["accounting"]>({
  cliLaunches: previewCount, modelApiRequests: previewCount, tokenUsage: shape({ ...source, value: v => v === null }),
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
  hardLimits: shape({ allowOutboundRepoContent: flag, allowDependencyInstall: disabled,
    allowRepositoryScriptExecution: flag, protectedPaths: strings }),
});
const deliveryCredentialMode: Check = v => v === "none" || v === "https_token_env" || v === "ssh_key_env";
const deliveryHostAuth = fieldsOf<DeliveryHostAuthorizationView>({
  authorized: flag,
  revoked: flag,
  authorizedBy: nullable(text),
  reason: nullable(text),
});
const deliveryCredentialStatus = fieldsOf<DeliveryCredentialStatusView>({
  mode: deliveryCredentialMode,
  envVarName: nullable(text),
  configured: flag,
  diagnostic: nullable(text),
});
const executionRemoteCheck = fieldsOf<Task.TaskExecutionRemoteCheck>({
  remoteName: text,
  remoteUrlDisplay: nullable(text),
  remoteFingerprint: nullable(text),
  remoteAllowedByPolicy: flag,
  diagnostic: nullable(text),
});
const fixtureKind: Check = v => v === "fictional_delivery_records" || v === "isolated_project_workspace";
const previewFixtureKind: Check = v => fixtureKind(v) || v === "supervised_repository_workspace";
const persistedFixtureKind: Check = v => previewFixtureKind(v) || v === "project_profile_offline_drill";
const previewShape = fieldsOf<Task.TaskPreview>({
  schemaVersion: v => v === "v03b1.task-preview.1", previewDigest: digest,
  project: taskProject, configuration: resolution,
  budgets: fieldsOf<Task.TaskBudgets>({ ...budgets, guardrail: optional(budgetGuardrail), accounting }),
  request: shape({ title: text, requirement: text, constraints: nullable(text) }),
  execution: fieldsOf<Task.TaskExecutionDisclosure>({ mode: persistedMode, fixtureKind: previewFixtureKind, label: text, fixtureRequirement: text,
    description: text, callsRealModel: flag, startsRealCli: flag, realDeliveryAuthorized: flag,
    touchesRegisteredRepository: disabled, hostAuthorization: optional(deliveryHostAuth),
    remoteCheck: optional(executionRemoteCheck), credentialStatus: optional(deliveryCredentialStatus),
    repositoryScriptExecutionAuthorized: optional(flag),
    localVerificationToolchain: optional(text), unverifiedItems: optional(strings) }),
  checks: shape({ canCreate: flag, blockers: strings, warnings: strings }),
});
const preview: Check = value => {
  if (!previewShape(value)) return false;
  const p = value as Task.TaskPreview;
  if (p.execution.mode !== "supervised_delivery") {
    if (p.project.hardLimits.allowOutboundRepoContent || p.project.hardLimits.allowRepositoryScriptExecution ||
        p.execution.callsRealModel || p.execution.startsRealCli || p.execution.realDeliveryAuthorized ||
        p.execution.repositoryScriptExecutionAuthorized ||
        p.budgets.accounting.cliLaunches.value !== 0 || p.budgets.accounting.modelApiRequests.value !== 0 ||
        !fixtureKind(p.execution.fixtureKind)) return false;
  } else if (p.execution.fixtureKind !== "supervised_repository_workspace") {
    return false;
  }
  return true;
};
const criteria = array(shape({ id: nonempty, description: text }));
const frozenBindingShape = fieldsOf<Task.TaskBinding>({
  schemaVersion: v => v === "v03b1.offline-task-binding.1", taskId: id, title: nonempty, requirement: nonempty,
  requirementDigest: digest, constraints: nullable(text), executionMode: persistedMode, project: taskProject, budgets: shape(budgets),
  fixture: shape({ kind: persistedFixtureKind, rawRequirement: text, baselineRef: text, acceptanceCriteria: criteria }),
  configuration: fieldsOf<Task.TaskBinding["configuration"]>({
    snapshotId: id, snapshotHash: digest, previewDigest: digest, independencePolicy: nonempty,
  }),
  idempotency: shape({ keyHash: digest, requestDigest: digest }),
  authorization: shape({ offlineFixtureExecution: flag, realDelivery: flag, realExecution: flag,
    registeredRepositoryModification: disabled, repositoryScriptExecution: v => v === undefined || flag(v) }),
});
const frozenBinding: Check = v => {
  if (!frozenBindingShape(v)) return false;
  const b = v as Task.TaskBinding;
  if (b.executionMode !== "supervised_delivery" && (b.authorization.repositoryScriptExecution === true ||
      b.project.hardLimits.allowOutboundRepoContent || b.project.hardLimits.allowRepositoryScriptExecution)) return false;
  return true;
};
const node = shape({ nodeId: id, nodeType: text, round: count, status: text });
const progress = shape({ totalNodes: count, completedNodes: count, currentNode: nullable(node) });
const diagnostic = nullable(shape({ code: text, message: text }));
const summary = shape({
  taskId: id, title: text, status: text, updatedAt: text, stateVersion: count, projectName: nullable(text),
  executionMode: nullable(persistedMode), bindingIntegrity: text, progress, recovery: shape({ inFlight: flag }),
  result: shape({ fixtureDeliveryEligible: disabled, realDeliveryAuthorized: disabled,
    verification: v => v === "unchecked" || v === "invalid", diagnostic }),
});
const task = fieldsOf<Task.TaskView>({
  failureCode: nullable(text), statusReason: nullable(text),
  taskId: id, title: text, stateVersion: count, currentRequirementVersion: count, status: text, updatedAt: text,
  createdAt: text, executionMode: persistedMode, bindingIntegrity: v => v === "valid" || v === "missing" || v === "invalid",
  binding: nullable(frozenBinding),
  configuration: fieldsOf<Task.TaskView["configuration"]>({ valid: flag, snapshotId: nullable(id),
    resolution: nullable(resolution), independencePolicy: nonempty, diagnostic: nullable(record) }),
  progress: v => progress(v) && shape({ nodes: array(node) })(v),
  usage: nullable(shape({
    limits, remaining: record, roleStartsByRole: record, roleLaunchLimits: record,
    cliLaunches: optional(nullable(count)), modelApiRequests: nullable(count),
    knownModelApiRequestsSubtotal: optional(nullable(count)), modelApiRequestsCompleteness: optional(completeness),
    tokens: optional(tokenTotals), costUsd: optional(nullable(money)),
    knownCostSubtotalUsd: optional(nullable(money)), costCompleteness: optional(completeness),
    costKnownAttemptCount: optional(count), costUnknownAttemptCount: optional(count),
    costSources: optional(strings), monetary: optional(monetarySummary),
    byRole: optional(array(roleBreakdown)), entries: optional(array(attemptLedgerDetail)),
  })),
  result: fieldsOf<Task.TaskView["result"]>({ available: flag, integrityValid: flag, simulated: flag,
    reportEvidenceId: nullable(text), reportPath: nullable(text), fixtureStatus: nullable(text), fixtureDeliveryEligible: flag, realDeliveryAuthorized: flag, diagnostic }),
  evidence: shape({ total: count, valid: count, invalid: count, diagnostics: objects }),
  pendingDecisionCount: count, controls: shape({ canDecide: flag, canCancel: flag, canResume: flag }),
  recovery: shape({ inFlight: flag, blockers: strings, failureCodes: strings, nextReadyNodeIds: strings, unsealedAttemptIds: strings }),
});
const deliverySummary = fieldsOf<ReviewDeliverySummary>({
  currentCandidateId: nullable(id), currentCandidateRound: nullable(count), currentCandidateDigest: nullable(text),
  baselineRef: text, additions: count, deletions: count, changedFiles: strings, remainingRisks: strings,
  unmetConditions: strings, unverifiedItems: strings, authorizationBasis: text, targetBranch: nullable(text),
  reworkReason: nullable(text), fixtureDeliveryEligible: flag, realDeliveryAuthorized: flag,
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
      requirementVersion: count, verificationPlanVersion: nullable(text), matchedEvidenceIds: strings, profileEvidenceId: optional(id),
      failureCode: nullable(text), reason: text }),
  }),
  reworkTransition: nullable(shape({ failedCriteria: strings, handoffEvidenceRefs: strings,
    changedFilesComparison: shape({ presentInBoth: strings, addedInCurrent: strings, removedFromPrevious: strings }) })),
  criteriaEvidence: criterionEvidence,
});
const notificationPresence: Check = v => v === "present" || v === "missing" || v === "corrupted";
const notificationStatus: Check = v =>
  v === "pending" || v === "sending" || v === "sent" || v === "retry_scheduled" ||
  v === "stopped" || v === "failed" || v === "needs_inspection" || v === "invalidated";
const notificationChannel: Check = v => v === "local_outbox" || v === "feishu";
const notificationDeliveryMode: Check = v =>
  v === "simulated_mock" || v === "api_accepted" || v === "real_verified" || v === "unverified";
const notificationInvalidationReason: Check = v =>
  v === "decision_resolved" || v === "decision_expired" || v === "decision_cancelled" || v === "requirement_superseded";
const positiveCount: Check = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isoTimestamp: Check = v => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v;
};
const decisionStatus: Check = v => v === "pending" || v === "resolved" || v === "expired" || v === "cancelled";
const REQUIRED_NOTIFICATION_KEYS = [
  "presence",
  "status",
  "channel",
  "deliveryMode",
  "realDeliveryVerified",
  "attemptCount",
  "maxAttempts",
  "nextAttemptAt",
  "lastAttemptAt",
  "sentAt",
  "invalidatedAt",
  "invalidationReason",
  "reasonCode",
  "reasonSummary",
  "updatedAt",
] as const;
const ALLOWED_NOTIFICATION_KEYS = new Set<string>([
  ...REQUIRED_NOTIFICATION_KEYS,
  "deliveryReceipt",
]);
const ALLOWED_RECEIPT_KEYS = new Set<string>([
  "kind",
  "verifiedAt",
  "verifiedBy",
  "receiptDigest",
]);
const deliveryReceiptShape = fieldsOf<ReviewDecisionNotificationDeliveryReceipt>({
  kind: v => v === "api_accepted" || v === "real_verified",
  verifiedAt: nullable(isoTimestamp),
  verifiedBy: nullable(nonempty),
  receiptDigest: digest,
});
function isValidDeliveryReceipt(v: unknown): v is ReviewDecisionNotificationDeliveryReceipt {
  if (!record(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== ALLOWED_RECEIPT_KEYS.size || !keys.every((k) => ALLOWED_RECEIPT_KEYS.has(k))) {
    return false;
  }
  if (!deliveryReceiptShape(v)) return false;
  const receipt = v as unknown as ReviewDecisionNotificationDeliveryReceipt;
  if (receipt.kind === "api_accepted") {
    return receipt.verifiedAt === null && receipt.verifiedBy === null;
  }
  return receipt.verifiedAt !== null && receipt.verifiedBy !== null;
}
const decisionNotificationShape = shape({
  presence: notificationPresence,
  status: nullable(notificationStatus),
  channel: nullable(notificationChannel),
  deliveryMode: notificationDeliveryMode,
  realDeliveryVerified: flag,
  attemptCount: nullable(count),
  maxAttempts: nullable(positiveCount),
  nextAttemptAt: nullable(isoTimestamp),
  lastAttemptAt: nullable(isoTimestamp),
  sentAt: nullable(isoTimestamp),
  invalidatedAt: nullable(isoTimestamp),
  invalidationReason: nullable(notificationInvalidationReason),
  reasonCode: nullable(text),
  reasonSummary: nullable(text),
  updatedAt: nullable(isoTimestamp),
  deliveryReceipt: v => v === undefined || v === null || isValidDeliveryReceipt(v),
});

export function isValidDecisionNotificationSummary(v: unknown): v is ReviewDecisionNotificationSummary {
  if (!record(v)) return false;
  const keys = Object.keys(v);
  if (!keys.every((key) => ALLOWED_NOTIFICATION_KEYS.has(key))) {
    return false;
  }
  if (!REQUIRED_NOTIFICATION_KEYS.every((key) => key in v)) {
    return false;
  }
  if (!decisionNotificationShape(v)) return false;
  const summary = v as unknown as ReviewDecisionNotificationSummary;
  const receipt = summary.deliveryReceipt ?? null;
  if (summary.presence !== "present") {
    return (
      summary.status === null &&
      summary.channel === null &&
      summary.deliveryMode === "unverified" &&
      summary.realDeliveryVerified === false &&
      receipt === null &&
      summary.attemptCount === null &&
      summary.maxAttempts === null &&
      summary.nextAttemptAt === null &&
      summary.lastAttemptAt === null &&
      summary.sentAt === null &&
      summary.invalidatedAt === null &&
      summary.invalidationReason === null &&
      summary.updatedAt === null
    );
  }
  if (
    summary.status === null ||
    summary.channel === null ||
    summary.attemptCount === null ||
    summary.maxAttempts === null ||
    summary.updatedAt === null
  ) {
    return false;
  }
  if (summary.attemptCount > summary.maxAttempts) return false;
  if (summary.channel === "local_outbox") {
    if (summary.deliveryMode !== "simulated_mock" || summary.realDeliveryVerified !== false || receipt !== null) {
      return false;
    }
  }
  if (summary.deliveryMode === "real_verified" || summary.realDeliveryVerified === true) {
    // Never accept unbacked real_verified claims: requires feishu + sent + valid real_verified receipt.
    if (
      summary.channel !== "feishu" ||
      summary.status !== "sent" ||
      summary.deliveryMode !== "real_verified" ||
      summary.realDeliveryVerified !== true ||
      receipt === null ||
      receipt.kind !== "real_verified"
    ) {
      return false;
    }
  } else if (summary.deliveryMode === "api_accepted") {
    if (
      summary.channel !== "feishu" ||
      summary.status !== "sent" ||
      summary.realDeliveryVerified !== false ||
      receipt === null ||
      receipt.kind !== "api_accepted"
    ) {
      return false;
    }
  } else {
    if (summary.realDeliveryVerified !== false || receipt !== null) {
      return false;
    }
  }
  if (summary.status !== "sent" && summary.channel === "feishu" && summary.deliveryMode !== "unverified") {
    return false;
  }
  const updatedMs = Date.parse(summary.updatedAt);
  switch (summary.status) {
    case "pending":
      return (
        summary.attemptCount === 0 &&
        summary.lastAttemptAt === null &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === null
      );
    case "sending":
      return (
        summary.attemptCount >= 1 &&
        summary.lastAttemptAt !== null &&
        Date.parse(summary.lastAttemptAt) <= updatedMs &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === null
      );
    case "stopped":
      return (
        summary.attemptCount < summary.maxAttempts &&
        (summary.attemptCount === 0
          ? summary.lastAttemptAt === null
          : summary.lastAttemptAt !== null && Date.parse(summary.lastAttemptAt) <= updatedMs) &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === "notification_invalidation_pending"
      );
    case "retry_scheduled":
      return (
        summary.attemptCount >= 1 &&
        summary.attemptCount < summary.maxAttempts &&
        summary.lastAttemptAt !== null &&
        summary.nextAttemptAt !== null &&
        Date.parse(summary.lastAttemptAt) <= updatedMs &&
        Date.parse(summary.nextAttemptAt) >= Date.parse(summary.lastAttemptAt) &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode !== null &&
        summary.reasonCode.trim().length > 0
      );
    case "sent":
      return (
        summary.attemptCount >= 1 &&
        summary.lastAttemptAt !== null &&
        summary.sentAt !== null &&
        Date.parse(summary.sentAt) >= Date.parse(summary.lastAttemptAt) &&
        Date.parse(summary.sentAt) <= updatedMs &&
        summary.nextAttemptAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode === null
      );
    case "failed":
    case "needs_inspection":
      return (
        summary.attemptCount >= 1 &&
        summary.lastAttemptAt !== null &&
        Date.parse(summary.lastAttemptAt) <= updatedMs &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.invalidatedAt === null &&
        summary.invalidationReason === null &&
        summary.reasonCode !== null &&
        summary.reasonCode.trim().length > 0
      );
    case "invalidated":
      return (
        summary.invalidatedAt !== null &&
        Date.parse(summary.invalidatedAt) <= updatedMs &&
        summary.invalidationReason !== null &&
        summary.nextAttemptAt === null &&
        summary.sentAt === null &&
        summary.reasonCode !== null &&
        summary.reasonCode.trim().length > 0 &&
        (summary.attemptCount === 0
          ? summary.lastAttemptAt === null
          : summary.lastAttemptAt !== null && Date.parse(summary.lastAttemptAt) <= Date.parse(summary.invalidatedAt))
      );
  }
}

export function sanitizeDecisionNotificationSummary(value: unknown): ReviewDecisionNotificationSummary {
  if (value === undefined) {
    return {
      presence: "missing",
      status: null,
      channel: null,
      deliveryMode: "unverified",
      realDeliveryVerified: false,
      attemptCount: null,
      maxAttempts: null,
      nextAttemptAt: null,
      lastAttemptAt: null,
      sentAt: null,
      invalidatedAt: null,
      invalidationReason: null,
      reasonCode: "notification_missing",
      reasonSummary: "响应未包含通知摘要（兼容旧响应），不影响本地人工裁决。",
      updatedAt: null,
    };
  }
  if (isValidDecisionNotificationSummary(value)) {
    const receipt = value.deliveryReceipt;
    return {
      presence: value.presence,
      status: value.status,
      channel: value.channel,
      deliveryMode: value.deliveryMode,
      realDeliveryVerified: value.realDeliveryVerified,
      attemptCount: value.attemptCount,
      maxAttempts: value.maxAttempts,
      nextAttemptAt: value.nextAttemptAt,
      lastAttemptAt: value.lastAttemptAt,
      sentAt: value.sentAt,
      invalidatedAt: value.invalidatedAt,
      invalidationReason: value.invalidationReason,
      reasonCode: value.reasonCode,
      reasonSummary: value.reasonSummary,
      updatedAt: value.updatedAt,
      ...(receipt !== undefined && receipt !== null
        ? {
            deliveryReceipt: {
              kind: receipt.kind,
              verifiedAt: receipt.verifiedAt,
              verifiedBy: receipt.verifiedBy,
              receiptDigest: receipt.receiptDigest,
            },
          }
        : {}),
    };
  }
  // Compatibility with legacy erroneous responses that inferred real_verified from external ID prefix:
  // never display verified real delivery without a valid receipt; downgrade clean feishu sent records to unverified.
  if (
    record(value) &&
    Object.keys(value).length === REQUIRED_NOTIFICATION_KEYS.length &&
    Object.keys(value).every((key) => (REQUIRED_NOTIFICATION_KEYS as readonly string[]).includes(key)) &&
    value["presence"] === "present" &&
    value["status"] === "sent" &&
    value["channel"] === "feishu" &&
    value["deliveryMode"] === "real_verified" &&
    value["realDeliveryVerified"] === true
  ) {
    const downgraded: Record<string, unknown> = {
      presence: value["presence"],
      status: value["status"],
      channel: value["channel"],
      deliveryMode: "unverified",
      realDeliveryVerified: false,
      attemptCount: value["attemptCount"],
      maxAttempts: value["maxAttempts"],
      nextAttemptAt: value["nextAttemptAt"],
      lastAttemptAt: value["lastAttemptAt"],
      sentAt: value["sentAt"],
      invalidatedAt: value["invalidatedAt"],
      invalidationReason: value["invalidationReason"],
      reasonCode: value["reasonCode"],
      reasonSummary: "已记录发送完成，但缺少可信持久化回执，送达未核实；仍需回到本机工作台完成裁决。",
      updatedAt: value["updatedAt"],
    };
    if (isValidDecisionNotificationSummary(downgraded)) {
      return downgraded;
    }
  }
  return {
    presence: "corrupted",
    status: null,
    channel: null,
    deliveryMode: "unverified",
    realDeliveryVerified: false,
    attemptCount: null,
    maxAttempts: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    sentAt: null,
    invalidatedAt: null,
    invalidationReason: null,
    reasonCode: "notification_summary_invalid",
    reasonSummary: "通知摘要格式或字段校验未通过，已隔离处理，不影响本地人工裁决。",
    updatedAt: null,
  };
}

const review = fieldsOf<TaskReviewBundle>({
  schemaVersion: v => v === "v03b2.task-review.1", task, header: shape({ executionProvenance: record,
    activeBlockers: strings, currentRequirementVersion: count, finalCandidateId: nullable(id) }),
  requirementVersions: array(shape({ acceptanceCriteria: criteria })), fallbackCriteriaEvidence: criterionEvidence,
  timeline: shape({
    nodes: array(shape({ dependencies: objects, attempts: array(shape({ evidenceIds: strings })) })),
    decisions: array(shape({
      decisionId: id,
      taskId: id,
      requirementVersion: positiveCount,
      status: decisionStatus,
      sourceRole: nullable(v => v === "designer" || v === "tester" || v === "developer" || v === "reviewer"),
      stageType: nullable(v => v === "design" || v === "test_plan" || v === "develop" || v === "verify" || v === "review"),
      round: nullable(count),
      question: text,
      description: text,
      recommendedOption: text,
      createdAt: text,
      expiresAt: text,
      userNote: nullable(text),
      resultingRequirementVersion: nullable(positiveCount),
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
  if (task.executionMode !== "supervised_delivery" && summary.realDeliveryAuthorized !== false) return false;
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
  const profileRequired = task.binding?.fixture.kind === "project_profile_offline_drill";
  const profileAllowed = profileRequired || task.executionMode === "supervised_delivery";
  const hasProfileEvidence = auth.profileEvidenceId !== undefined;
  if ((profileRequired && !hasProfileEvidence) || (hasProfileEvidence && !profileAllowed)) return false;
  const expectedCount = hasProfileEvidence ? 3 : 2;
  if (matched.size !== expectedCount || auth.matchedEvidenceIds.length !== expectedCount ||
      !verification || !approval || verification.evidenceId === approval.evidenceId ||
      (hasProfileEvidence ? !auth.profileEvidenceId || !matched.has(auth.profileEvidenceId) ||
        auth.profileEvidenceId === verification.evidenceId || auth.profileEvidenceId === approval.evidenceId
        : auth.profileEvidenceId !== undefined) ||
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
  if (!record(value) || !review(value) || !matchesTask(value["task"], taskId)) return false;
  const bundle = value as unknown as TaskReviewBundle;
  if (bundle.header.currentRequirementVersion !== bundle.task.currentRequirementVersion) return false;
  return bundle.timeline.decisions.every(
    (decision) =>
      decision.taskId === taskId &&
      decision.requirementVersion <= bundle.task.currentRequirementVersion &&
      (decision.resultingRequirementVersion === null ||
        decision.resultingRequirementVersion <= bundle.task.currentRequirementVersion),
  );
}

function matchesTask(value: unknown, taskId?: string): boolean {
  if (!record(value) || !task(value) || (taskId && value["taskId"] !== taskId)) return false;
  const result = value["result"];
  const config = value["configuration"];
  if (!record(result) || !record(config)) return false;
  const isSupervised = value["executionMode"] === "supervised_delivery";
  if (!isSupervised && (result["simulated"] !== true || result["realDeliveryAuthorized"] !== false)) return false;
  if (result["fixtureDeliveryEligible"] && (value["status"] !== "ready_for_delivery" ||
      !result["available"] || !result["integrityValid"] || result["fixtureStatus"] !== "passed" ||
      value["bindingIntegrity"] !== "valid" || !config["valid"] || !config["resolution"])) return false;
  const bound = value["binding"];
  if (value["bindingIntegrity"] !== "valid") return bound === null && !config["valid"];
  if (!record(bound) || bound["taskId"] !== value["taskId"] || bound["executionMode"] !== value["executionMode"]) return false;
  const fixture = bound["fixture"];
  if (record(fixture) && fixture["kind"] === "project_profile_offline_drill" &&
      (value["executionMode"] !== "offline_mock_fixture" ||
        !shape({ offlineFixtureExecution: v => v === true })(bound["authorization"]))) return false;
  if (!isSupervised) {
    const auth = bound["authorization"];
    if (!record(auth) || auth["realDelivery"] !== false || auth["realExecution"] !== false) return false;
  }
  if (!config["valid"]) return config["resolution"] === null;
  const frozen = bound["configuration"];
  const resolved = config["resolution"];
  return record(frozen) && record(resolved) && frozen["snapshotId"] === config["snapshotId"] &&
    frozen["previewDigest"] === resolved["previewDigest"] && frozen["independencePolicy"] === config["independencePolicy"] &&
    frozen["independencePolicy"] === resolved["independencePolicy"];
}

const deliveryStatus: Check = v =>
  v === "intent" || v === "committed" || v === "pushing" || v === "pushed" || v === "failed" || v === "needs_inspection";
const deliveryPolicyMode: Check = v => v === "disabled" || v === "local_bare_test_remote" || v === "authorized_remote";
const deliveryRemoteKind: Check = v => v === "none" || v === "local_bare" || v === "local_non_bare" || v === "network" || v === "unknown";
const deliveryRemoteBranchState: Check = v => v === "absent" || v === "exists" || v === "unknown" || v === "not_checked";
const deliveryBlocker = shape({ code: text, message: text });
const deliveryRecord = fieldsOf<DeliveryRecordView>({
  deliveryId: id, taskId: id, projectId: text, requirementVersion: count, candidateId: id,
  candidateDigest: text, candidateTreeSha: text, baselineSha: text, remoteName: text, remoteUrlDisplay: text,
  remoteFingerprint: text, targetBranch: text, targetRef: text, commitMessage: text, commitMessageSha256: digest,
  commitSha: nullable(text), bundleRelPath: nullable(text), status: deliveryStatus, remoteHeadSha: nullable(text),
  remoteCheckAt: nullable(text), retryToken: nullable(text), failureCode: nullable(text), failureMessage: nullable(text),
  canRetrySameCommit: flag, createdAt: text, updatedAt: text, pushedAt: nullable(text),
});
const deliveryPreviewShape = fieldsOf<DeliveryPreviewView>({
  schemaVersion: v => v === "v05a.delivery-preview.1", taskId: id, taskStatus: text,
  executionMode: persistedMode, policyMode: deliveryPolicyMode, realDeliveryAuthorized: flag,
  localProfileDrill: optional(v => v === true), hostAuthorization: optional(deliveryHostAuth),
  credentialStatus: optional(deliveryCredentialStatus), canDeliver: flag, sideEffectsPerformed: disabled, blockers: array(deliveryBlocker),
  repository: shape({
    projectId: nullable(text), projectName: nullable(text), rootPath: nullable(text), remoteName: text,
    remoteUrlDisplay: nullable(text), remoteFingerprint: nullable(text), remoteKind: deliveryRemoteKind,
    remoteAllowedByPolicy: flag, remoteDiagnostic: nullable(text), currentBranch: nullable(text),
    currentHeadSha: nullable(text), baselineRef: text, baselineSha: nullable(text), baselineResolved: flag,
    workingTreeDirty: nullable(flag), userRepoUntouchedNote: text,
  }),
  candidate: shape({
    requirementVersion: count, requirementDigest: nullable(text), candidateId: nullable(id),
    candidateRound: nullable(count), candidateDigest: nullable(text), candidateTreeSha: nullable(text),
    candidateTreeVerified: flag, candidateTreeError: nullable(text), authorizationPassed: flag,
    authorizationFailureCode: nullable(text), authorizationReason: text, evidenceFingerprint: nullable(text),
    matchedEvidenceIds: strings, verificationPlanVersion: nullable(text),
  }),
  diffSummary: shape({ changedFiles: strings, additions: count, deletions: count }),
  verificationSummary: shape({
    status: text, passed: nullable(flag), totalCases: count, passedCases: count, failedCases: count,
    hardChecksStatus: text, hardChecksPassed: count, hardChecksTotal: count,
  }),
  reviewSummary: shape({ status: text, verdict: nullable(text), independencePolicy: text, independencePassed: nullable(flag) }),
  remainingRisks: strings, unverifiedItems: strings,
  target: shape({
    defaultBranch: text, targetBranch: text, targetRef: text, branchValid: flag,
    branchValidationError: nullable(text), remoteBranchState: deliveryRemoteBranchState,
    remoteBranchSha: nullable(text), remoteBranchDiagnostic: nullable(text),
  }),
  commit: shape({
    suggestedMessage: text, commitMessage: text, commitMessageSha256: digest,
    messageValid: flag, messageValidationError: nullable(text),
  }),
  snapshotDigest: digest, activeDelivery: nullable(deliveryRecord),
  latestDelivery: nullable(deliveryRecord), history: array(deliveryRecord),
});
const deliveryPreview: Check = value => {
  if (!deliveryPreviewShape(value)) return false;
  const p = value as DeliveryPreviewView;
  if (p.executionMode === "supervised_delivery") return p.localProfileDrill === undefined;
  if (p.realDeliveryAuthorized) return false;
  if (!p.localProfileDrill) return !p.canDeliver;
  if (p.executionMode !== "offline_mock_fixture" || p.policyMode !== "local_bare_test_remote" ||
      p.repository.remoteKind !== "local_bare" || !p.repository.remoteAllowedByPolicy ||
      !digest(p.repository.remoteFingerprint)) return false;
  return !p.canDeliver || (p.taskStatus === "ready_for_delivery" && !p.blockers.length &&
    p.candidate.authorizationPassed && p.candidate.candidateTreeVerified &&
    p.candidate.matchedEvidenceIds.length === 3 && new Set(p.candidate.matchedEvidenceIds).size === 3 &&
    p.target.remoteBranchState === "absent" && p.target.branchValid && p.commit.messageValid);
};

const deliveryExecuteResponse = fieldsOf<DeliveryExecuteResponse>({
  idempotentReplay: flag, delivery: deliveryRecord, preview: deliveryPreview,
});
const deliveryReconcileOutcome: Check = v =>
  v === "no_delivery" || v === "already_pushed" || v === "reconciled_pushed" ||
  v === "bundle_invalid" || v === "remote_absent_retryable" || v === "remote_conflict" || v === "remote_unreachable";
const deliveryReconcileResponse = fieldsOf<DeliveryReconcileResponse>({
  outcome: deliveryReconcileOutcome, reason: text, delivery: nullable(deliveryRecord), preview: deliveryPreview,
});

function validTasks(parts: string[], url: URL, method: string, body: Record<string, unknown>): boolean {
  const [, , , taskId, section, ref, subSection, subAction] = parts;
  if (!taskId) {
    if (method === "POST" || url.searchParams.has("idempotencyKey")) {
      const created = body["task"];
      return (method !== "POST" || flag(body["created"])) && record(created) && matchesTask(created) &&
        created["bindingIntegrity"] === "valid" && shape({ configuration: shape({ valid: v => v === true }) })(created);
    }
    return array(summary)(body["tasks"]) && nullable(text)(body["nextCursor"]);
  }
  if (taskId === "preview") return preview(body["preview"]);
  if (section === "delivery") {
    if ((!ref && method === "GET") || (ref === "preview" && method === "POST")) {
      const d = body["delivery"];
      return record(d) && d["taskId"] === taskId && deliveryPreview(d);
    }
    if ((ref === "execute" || ref === "retry-push") && method === "POST") {
      return deliveryExecuteResponse(body) && record(body["delivery"]) && body["delivery"]["taskId"] === taskId;
    }
    if (ref === "reconcile" && method === "POST") {
      return deliveryReconcileResponse(body) && record(body["preview"]) && body["preview"]["taskId"] === taskId;
    }
    return false;
  }
  if (section === "review") {
    const bundle = body["review"];
    return isReview(bundle, taskId) && consistentDelivery(bundle);
  }
  if (section === "candidates") return shape({ taskId: v => v === taskId, candidateId: v => v === ref, integrityValid: flag,
    diff: nullable(shape({ files: array(shape({ hunks: array(shape({ lines: objects })) })), fileSummaries: objects })) })(body["diff"]);
  if (section === "evidences") return shape({ taskId: v => v === taskId, evidenceId: v => v === ref,
    integrity: shape({ valid: flag }), contentFormat: text })(body["evidence"]);
  if (
    method === "POST" &&
    section === "decisions" &&
    ref &&
    subSection === "notification" &&
    subAction === "confirm-delivery"
  ) {
    return fieldsOf<FeishuConfirmDeliveryResponse>({
      task: v => matchesTask(v, taskId),
      confirmed: v => v === true,
      idempotent: flag,
      taskId: v => v === taskId,
      decisionId: v => v === ref,
      notificationId: nonempty,
      decisionStatus,
      remoteApprovalAllowed: disabled,
      auditEventSeq: positiveCount,
      notification: v => isValidDecisionNotificationSummary(v) && v.deliveryMode === "real_verified",
      note: text,
    })(body);
  }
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

const feishuCredentialRef: Check = v =>
  record(v) &&
  Object.keys(v).length === 3 &&
  fieldsOf<FeishuCredentialRef>({
    kind: k => k === "env",
    appIdEnvVar: nonempty,
    appSecretEnvVar: nonempty,
  })(v);
const feishuBindingView = fieldsOf<FeishuProjectBindingView>({
  bindingId: nonempty,
  projectId: nonempty,
  bindingVersion: positiveCount,
  bindingDigest: digest,
  status: v => v === "active" || v === "disabled" || v === "revoked",
  enabled: flag,
  targetChatId: nonempty,
  recipientIdType: v => v === "open_id" || v === "user_id",
  recipientId: nonempty,
  recipientDisplayName: nullable(text),
  credentialRef: feishuCredentialRef,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  revokedAt: nullable(isoTimestamp),
});
const feishuPreflightIssue = fieldsOf<FeishuPreflightIssue>({
  code: nonempty,
  field: nonempty,
  severity: v => v === "error" || v === "warning",
  message: text,
});
const feishuPreflightCredCheck = fieldsOf<FeishuPreflightCredentialCheck>({
  appIdEnvVar: nullable(text),
  appIdStatus: v => v === "present" || v === "missing" || v === "invalid",
  appSecretEnvVar: nullable(text),
  appSecretStatus: v => v === "present" || v === "missing" || v === "invalid",
});
const feishuPreflightResult = fieldsOf<FeishuPreflightResult>({
  status: v =>
    v === "unconfigured" || v === "invalid_config" || v === "credential_missing" || v === "offline_preflight_passed",
  projectId: text,
  bindingId: nullable(text),
  bindingVersion: nullable(positiveCount),
  bindingDigest: nullable(digest),
  bindingStatus: v => v === "active" || v === "disabled" || v === "revoked" || v === "unconfigured",
  bindingEnabled: flag,
  realSendAuthorized: flag,
  realDeliveryVerified: disabled,
  realDeliveryStatus: v => v === "unverified",
  networkContacted: disabled,
  outboxMutated: disabled,
  checkedAt: isoTimestamp,
  credentialCheck: feishuPreflightCredCheck,
  issues: array(feishuPreflightIssue),
  summary: text,
});
const feishuRealDeliveryAuthScope = fieldsOf<FeishuRealDeliveryAuthorizationScope>({
  projectId: nonempty,
  bindingId: nonempty,
  bindingVersion: positiveCount,
  targetChatId: nonempty,
  recipientIdType: v => v === "open_id" || v === "user_id",
  recipientId: nonempty,
  bindingDigest: nullable(digest),
  authorizedAt: isoTimestamp,
  authorizedBy: nonempty,
});
const feishuServerPolicy = fieldsOf<FeishuServerPolicyView>({
  realSendAuthorized: flag,
  transportMode: v => v === "disabled" || v === "local_simulator" || v === "authorized_real",
  remoteApprovalEnabled: disabled,
  publicCallbackEnabled: disabled,
  authorizedScope: nullable(feishuRealDeliveryAuthScope),
  note: text,
});

const workbenchCapabilities = fieldsOf<Task.WorkbenchCapabilitiesView>({
  schemaVersion: v => v === "v05d.workbench-capabilities.1",
  supervisedDelivery: shape({
    enabled: flag,
    revoked: flag,
    authorizedBy: nullable(text),
    authorizedAt: nullable(text),
    revocationReason: nullable(text),
    allowedProjectIds: strings,
    deliveryPolicyMode,
    allowedRemoteFingerprintCount: count,
    credential: deliveryCredentialStatus,
  }),
});

export function validWorkbenchResponse(path: string, method: string, body: unknown): boolean {
  if (!record(body)) return false;
  const url = new URL(path, "http://localhost");
  const parts = url.pathname.split("/").map(decodeURIComponent);
  const [, , group, key, action, subAction] = parts;
  if (group === "workbench" && key === "capabilities" && method === "GET") {
    return workbenchCapabilities(body["capabilities"]);
  }
  if (group === "tasks") return validTasks(parts, url, method, body);
  if (group === "session") return body["status"] === "ready" && body["loopbackOnly"] === true;
  if (method === "DELETE") return body["removed"] === true && (group !== "projects" || nullable(id)(body["currentProjectId"]));
  if (group === "projects") {
    if (!key && method === "GET") return array(project)(body["projects"]) && nullable(id)(body["currentProjectId"]);
    if (key === "inspect") return shape({ path: text, git: record, environment: record, suggestedCommands: record, repositoryIdentity: record })(body["inspection"]);
    if (action === "role-config") return binding(body["binding"]);
    if (action === "feishu-notification") {
      if (subAction === "preflight") {
        return feishuPreflightResult(body["preflight"]) && feishuServerPolicy(body["policy"]);
      }
      if (subAction === undefined || subAction === "revoke") {
        return (
          nullable(feishuBindingView)(body["binding"]) &&
          feishuPreflightResult(body["preflight"]) &&
          feishuServerPolicy(body["policy"])
        );
      }
      return false;
    }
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

export function normalizeWorkbenchResponse(path: string, method: string, body: unknown): unknown {
  if (method.toUpperCase() !== "GET" || !record(body)) return body;
  const url = new URL(path, "http://localhost");
  const parts = url.pathname.split("/").map(decodeURIComponent);
  const [, , group, taskId, section] = parts;
  if (group !== "tasks" || !taskId || section !== "review") return body;
  const reviewObj = body["review"];
  if (!record(reviewObj)) return body;
  const timelineObj = reviewObj["timeline"];
  if (!record(timelineObj) || !Array.isArray(timelineObj["decisions"])) return body;
  const decisions = timelineObj["decisions"].map((item) => {
    if (!record(item)) return item;
    return {
      ...item,
      notification: sanitizeDecisionNotificationSummary(item["notification"]),
    };
  });
  return {
    ...body,
    review: {
      ...reviewObj,
      timeline: {
        ...timelineObj,
        decisions,
      },
    },
  };
}
