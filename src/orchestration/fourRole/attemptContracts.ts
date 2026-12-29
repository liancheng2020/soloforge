import {
  type CandidateRecord, type EvidenceInput, type EvidenceRecord, type ExecutionAttemptRecord,
  type ExecutionNodeRecord, type TaskRecord,
} from "../../storage/stateTypes.js";
import type { V02BReviewReport } from "../sealedPlan/runner.js";
import type { V02BSealedTestPlan, V02BVerificationReport } from "../../verification/planVerifier.js";
import { parseStoredRoleLaunchLimits } from "./policies.js";
import type { V02CBudgetPolicyInput, V02CDecisionOption, V02CDecisionRecord, V02CLimits } from "./types.js";
import {
  isRecord, type BillingMode, type CostBasis, type NumberedAcceptanceCriterion,
  type UsageDataSource,
} from "../../types.js";
import { readAttemptParticipant } from "../../roles/executor.js";

export class BudgetPolicyUnavailableError extends Error {
  constructor() {
    super("Persisted task budget policy is missing or malformed. Inspection required.");
  }
}

export class BudgetLedgerMismatchError extends Error {
  constructor() {
    super("Budget policy or usage ledger does not match the frozen configuration, reservation or execution history.");
  }
}

export interface V02CCreateTaskInput {
  readonly taskId: string;
  readonly workspaceKey: string;
  readonly baselineRef: string;
  readonly rawRequirement: string;
  readonly configSnapshot: Readonly<Record<string, unknown>>;
  readonly evidenceDir: string;
  readonly limits: V02CLimits;
  readonly budgetPolicy?: V02CBudgetPolicyInput;
}

export const MOCK_TELEMETRY = {
  requestedModel: "mock-deterministic", modelVerificationStatus: "simulated_unverified",
  usageSource: "not_applicable", billingMode: "not_applicable", cliLaunchCount: 0, costUsd: null,
} as const;

export interface V02CStartAttemptInput {
  readonly taskId: string;
  readonly nodeId: string;
  readonly executorKind: string;
  readonly executionMode: "mock" | "fake_cli" | "real_cli" | "programmatic";
  readonly workspaceLeaseToken: string;
  readonly requestedModel?: string | null;
  readonly billingMode?: BillingMode | null;
  readonly estimatedReserveCostUsd?: number | null;
}

export type V02CStartAttemptResult =
  | {
      readonly started: true;
      readonly task: TaskRecord;
      readonly node: ExecutionNodeRecord;
      readonly attempt: ExecutionAttemptRecord;
    }
  | {
      readonly started: false;
      readonly failureCode: string;
      readonly reason: string;
      readonly quotaDenied: boolean;
    };

export function storedRoleLaunchLimits(task: TaskRecord | null) {
  if (task === null) return undefined;
  const rawV02c = task.configSnapshot["v02c"];
  const fromV02c = isRecord(rawV02c) ? parseStoredRoleLaunchLimits(rawV02c["roleMaxLaunches"]) : null;
  if (fromV02c !== null) return fromV02c;
  const rawBinding = task.configSnapshot["v03b1"];
  if (!isRecord(rawBinding)) return undefined;
  const budgets = rawBinding["budgets"];
  const limits = isRecord(budgets) ? parseStoredRoleLaunchLimits(budgets["roleMaxLaunches"]) : null;
  return limits ?? undefined;
}

export function storedRoleRequestedModel(task: TaskRecord | null, role: ExecutionNodeRecord["role"]): string | null {
  if (task === null || role === "verifier") return null;
  const externalRoles = task.configSnapshot["externalRoles"];
  if (isRecord(externalRoles)) {
    const roleObj = externalRoles[role];
    if (isRecord(roleObj) && typeof roleObj["requestedModel"] === "string" && roleObj["requestedModel"].trim().length > 0) {
      return roleObj["requestedModel"].trim();
    }
  }
  const rawRoleModels = task.configSnapshot["roleRequestedModels"];
  if (isRecord(rawRoleModels)) {
    const modelVal = rawRoleModels[role];
    if (typeof modelVal === "string" && modelVal.trim().length > 0) {
      return modelVal.trim();
    }
  }
  return null;
}

export interface V02CAttemptTelemetry {
  readonly cliVersion?: string | null;
  readonly requestedModel?: string | null;
  readonly returnedModel?: string | null;
  readonly verifiedUpstreamModel?: string | null;
  readonly modelVerificationStatus?: ExecutionAttemptRecord["modelVerificationStatus"];
  readonly usageSource?: UsageDataSource | null;
  readonly billingMode?: BillingMode | null;
  readonly cliLaunchCount?: number | null;
  readonly modelApiRequests?: number | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheCreationTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly costSource?: CostBasis | UsageDataSource | null;
  readonly costUsd?: number | null;
  readonly releaseReservation?: boolean;
  readonly artifactRefs?: Readonly<Record<string, string | null>>;
}

export function extractParticipantTelemetry(attempt: ExecutionAttemptRecord): V02CAttemptTelemetry | null {
  const parsed = readAttemptParticipant(attempt);
  if (!parsed) return null;
  return {
    cliVersion: parsed.cliVersion,
    requestedModel: parsed.model.requestedModel,
    returnedModel: parsed.model.returnedModel,
    verifiedUpstreamModel: parsed.model.verifiedUpstreamModel,
    modelVerificationStatus: parsed.model.verificationStatus,
    usageSource: parsed.usage.source,
    billingMode: parsed.billingMode ?? null,
    cliLaunchCount: parsed.usage.cliLaunchCount,
    modelApiRequests: parsed.usage.apiRequestCount,
    inputTokens: parsed.usage.inputTokens,
    outputTokens: parsed.usage.outputTokens,
    cacheReadTokens: parsed.usage.cacheReadInputTokens,
    cacheCreationTokens: parsed.usage.cacheCreationInputTokens,
    totalTokens: parsed.usage.totalTokens,
    costSource: parsed.cost.costBasis ?? parsed.cost.source,
    costUsd: parsed.cost.totalUsd,
  };
}

export interface V02CCandidateInput {
  readonly candidateId: string;
  readonly sourceRunId: string;
  readonly candidateDigest: string;
  readonly candidateDigestVersion: CandidateRecord["candidateDigestVersion"];
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly changedFiles: readonly string[];
  readonly diffPath: string;
  readonly reportPath: string;
}

export interface V02CFinishAttemptInput {
  readonly confirmedNotStarted?: boolean;
  readonly taskId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly leaseToken: string;
  readonly outcome: "completed" | "failed" | "blocked" | "timed_out" | "cancelled" | "unconfirmed_exit";
  readonly failureCode?: string | null;
  readonly errorSummary?: string | null;
  readonly resultSummary?: string | null;
  readonly exitConfirmed: boolean;
  readonly artifactSealed: boolean;
  readonly elapsedMs: number;
  readonly evidences?: readonly EvidenceInput[];
  readonly candidate?: V02CCandidateInput;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CFinishAttemptResult {
  readonly task: TaskRecord;
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly candidate: CandidateRecord | null;
  readonly evidences: readonly EvidenceRecord[];
}

export type V02CDecisionPauseAction =
  | { readonly kind: "waiting_decision"; readonly decision: V02CDecisionRecord }
  | { readonly kind: "stopped"; readonly failureCode: string; readonly reason: string };

export type V02CWorkflowAction =
  | { readonly kind: "dispatch_review"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "dispatch_rework"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "dispatch_supplement"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "retry_verify"; readonly node: ExecutionNodeRecord }
  | { readonly kind: "approved"; readonly candidate: CandidateRecord }
  | V02CDecisionPauseAction;

export interface V02CDesignCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly frozenRequirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly sourceDesignId: string;
  readonly evidence: EvidenceInput;
  readonly resultSummary: string;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CTestPlanCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly plan: V02BSealedTestPlan;
  readonly planRelPath: string;
  readonly planSha256: string;
  readonly casesRelPath: string;
  readonly casesSha256: string;
  readonly revision: number;
  readonly previousPlanVersion: string | null;
  readonly changeReason: string;
  readonly supplementalCandidateId?: string | null;
  readonly resultSummary: string;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CDevelopCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly candidate: V02CCandidateInput;
  readonly developerReportPath: string;
  readonly developerReportSha256: string;
  readonly diffSha256: string;
  readonly changedFiles: readonly string[];
  readonly resultSummary: string;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CVerificationCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly candidate: CandidateRecord;
  readonly report: V02BVerificationReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
  readonly diffText: string;
  readonly profileEvidenceRelPath?: string;
  readonly profileEvidenceSha256?: string;
}

export interface V02CPauseAttemptForDecisionInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly exitConfirmed: boolean;
  readonly issueKey: string;
  readonly question: string;
  readonly description: string;
  readonly options: readonly V02CDecisionOption[];
  readonly recommendedOption: string;
  readonly evidenceRefs: readonly string[];
  readonly failureCode?: string;
  readonly errorSummary?: string;
  readonly resultSummary?: string;
  readonly criterionIds?: readonly string[];
  readonly requiredEvidenceIds?: readonly string[];
  readonly beforeCommitHook?: () => void;
  readonly telemetry?: V02CAttemptTelemetry;
}

export interface V02CReviewCommitInput {
  readonly node: ExecutionNodeRecord;
  readonly attempt: ExecutionAttemptRecord;
  readonly elapsedMs: number;
  readonly candidate: CandidateRecord;
  readonly report: V02BReviewReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
  readonly disposition:
    | "approve"
    | "insufficient_evidence"
    | "implementation_defect"
    | "requirement_ambiguous"
    | "independence_blocked";
  readonly decisionRequest?: {
    readonly issueKey: string;
    readonly question: string;
    readonly description: string;
    readonly options: readonly V02CDecisionOption[];
    readonly recommendedOption: string;
  };
  readonly requestedCriteriaIds?: readonly string[];
  readonly reviewSessionReason?: string;
  readonly beforeDecisionPauseCommit?: () => void;
  readonly telemetry?: V02CAttemptTelemetry;
}
