export const V02C_LIMIT_DEFAULTS = {
  maxStageMs: 15 * 60 * 1000,
  maxTaskMs: 45 * 60 * 1000,
  maxReworkRounds: 2,
  maxRoleStarts: 12,
  maxSafeRetries: 2,
  decisionTtlMs: 24 * 60 * 60 * 1000,
} as const;

export interface V02CLimits {
  readonly maxStageMs: number;
  readonly maxTaskMs: number;
  readonly maxReworkRounds: number;
  readonly maxRoleStarts: number;
  readonly maxSafeRetries: number;
  readonly decisionTtlMs: number;
}

export const BUDGET_ENFORCEMENT_MODES = ["count_and_time", "strict_monetary"] as const;
export type BudgetEnforcementMode = (typeof BUDGET_ENFORCEMENT_MODES)[number];

export const USAGE_COMPLETENESS_VALUES = ["complete", "partial", "unknown"] as const;
export type UsageCompleteness = (typeof USAGE_COMPLETENESS_VALUES)[number];

export const LEDGER_SETTLEMENT_STATUSES = ["reserved", "settled", "released"] as const;
export type LedgerSettlementStatus = (typeof LEDGER_SETTLEMENT_STATUSES)[number];

export const USAGE_LEDGER_ROLES = ["designer", "developer", "tester", "reviewer", "verifier"] as const;
export type UsageLedgerRole = (typeof USAGE_LEDGER_ROLES)[number];

export interface BudgetPolicyConfig {
  readonly enforcementMode: BudgetEnforcementMode;
  readonly maxBudgetUsd: number | null;
  readonly estimatedAttemptCostUsd: number | null;
  readonly hardCapEnforced: boolean;
  readonly countAndTimeLimitsAccepted: boolean;
}

export interface BudgetGuardrailSummary extends BudgetPolicyConfig {
  readonly unattendedStrictMonetaryAllowed: boolean;
  readonly policyNote: string;
}

export interface UsageTokenTotals {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly totalTokens: number | null;
  readonly knownTotalTokensSubtotal: number | null;
  readonly completeness: UsageCompleteness;
  readonly knownAttemptCount: number;
  readonly unknownAttemptCount: number;
}

export interface MonetaryBudgetSummary {
  readonly enforcementMode: BudgetEnforcementMode;
  readonly maxBudgetUsd: number | null;
  readonly estimatedAttemptCostUsd: number | null;
  readonly hardCapEnforced: boolean;
  readonly unattendedStrictMonetaryAllowed: boolean;
  readonly countAndTimeLimitsAccepted: boolean;
  readonly reservedCostUsd: number;
  readonly settledKnownCostUsd: number | null;
  readonly committedCostUsd: number;
  readonly remainingBudgetUsd: number | null;
  readonly unknownCostExposureUsd: number;
  readonly hasUnverifiedMonetarySpend: boolean;
  readonly policyNote: string;
}

export interface UsageRoleBreakdown {
  readonly role: UsageLedgerRole;
  readonly roleStarts: number;
  readonly launchLimit: number | null;
  readonly remainingLaunches: number | null;
  readonly cliLaunches: number | null;
  readonly modelApiRequests: number | null;
  readonly knownModelApiRequestsSubtotal: number | null;
  readonly modelApiRequestsCompleteness: UsageCompleteness;
  readonly elapsedExecutionMs: number;
  readonly totalTokens: number | null;
  readonly knownTotalTokensSubtotal: number | null;
  readonly tokensCompleteness: UsageCompleteness;
  readonly costUsd: number | null;
  readonly knownCostSubtotalUsd: number | null;
  readonly costCompleteness: UsageCompleteness;
  readonly reservedCostUsd: number;
  readonly requestedModels: readonly string[];
  readonly modelVerificationStatuses: readonly string[];
  readonly costSources: readonly string[];
}

export interface UsageAttemptDetail {
  readonly quotaKey: string;
  readonly nodeId: string | null;
  readonly attemptId: string | null;
  readonly role: UsageLedgerRole | null;
  readonly category: "role_start" | "programmatic_verify";
  readonly units: number;
  readonly logicalRound: number | null;
  readonly safeRetry: boolean;
  readonly cliLaunches: number | null;
  readonly modelApiRequests: number | null;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly modelVerificationStatus: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly totalTokens: number | null;
  readonly usageSource: string | null;
  readonly billingMode: string | null;
  readonly costSource: string | null;
  readonly reservedCostUsd: number | null;
  readonly settledCostUsd: number | null;
  readonly settlementStatus: LedgerSettlementStatus;
  readonly elapsedMs: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}
