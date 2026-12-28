import { createHash } from "node:crypto";
import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "./pathPolicy.js";
import type { V02BVerificationReport } from "./v02bVerifier.js";
import {
  DELIVERY_FIXTURE_ALLOWED_PATHS,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
  V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "./v02bFixture.js";
import {
  BUDGET_ENFORCEMENT_MODES,
  USAGE_LEDGER_ROLES,
  V02C_LIMIT_DEFAULTS,
  type BudgetEnforcementMode,
  type BudgetGuardrailSummary,
  type BudgetPolicyConfig,
  type ExecutorBudgetCapability,
  type MonetaryBudgetSummary,
  type UsageAttemptDetail,
  type UsageCompleteness,
  type UsageRoleBreakdown,
  type UsageTokenTotals,
  type V02CBudgetPolicyInput,
  type V02CDecisionOption,
  type V02CDisagreementCategory,
  type V02CFailureObservation,
  type V02CHardCheckResult,
  type V02CLimits,
  type V02CTaskPolicy,
  type V02CUsageLedgerEntry,
  type V02CUsageSummary,
  type V02CUsageSummaryCostBasis,
  type V02CFaults,
  type V02CScenario,
} from "./v02cTypes.js";
import type { CandidateRecord, EvidenceRecord, NodeRole } from "./stateTypes.js";
import type { SqliteStateStore } from "./stateStore.js";
import { AGENT_ROLES, type AgentRole, type RoleParticipantSummary, isRecord, type FailureCode } from "./types.js";

type StoredRoleLaunchLimits = Readonly<Partial<Record<AgentRole, number>>>;

export function parseStoredRoleLaunchLimits(value: unknown): StoredRoleLaunchLimits | null {
  if (!isRecord(value)) return null;
  const result: Partial<Record<AgentRole, number>> = {};
  if (Object.keys(value).some((key) => !AGENT_ROLES.some((role) => role === key))) return null;
  for (const role of AGENT_ROLES) {
    if (!Object.hasOwn(value, role)) continue;
    const item = value[role];
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1 || item > 4) return null;
    result[role] = item;
  }
  return result;
}

export const V02C_LIMIT_CEILINGS = {
  maxStageMs: 15 * 60 * 1000,
  maxTaskMs: 45 * 60 * 1000,
  maxReworkRounds: 2,
  maxRoleStarts: 12,
  maxSafeRetries: 2,
  decisionTtlMs: 7 * 24 * 60 * 60 * 1000,
} as const;

const V02C_SCENARIO_PRESETS: Partial<
  Record<
    V02CScenario,
    { readonly limits?: Partial<V02CLimits>; readonly faults?: V02CFaults }
  >
> = {
  environment_error: { faults: { verifierTransientFailures: 9 } },
  role_limit: { limits: { maxRoleStarts: 3 } },
  stage_timeout: {
    limits: { maxStageMs: 100, maxTaskMs: 1_000 },
    faults: { stageDurationsMs: { design: 150 } },
  },
  task_time_limit: {
    limits: { maxStageMs: 100, maxTaskMs: 250 },
    faults: { stageDurationsMs: { design: 100, test_plan: 100, develop: 100 } },
  },
};

export function resolveV02CScenarioProfile(input: {
  readonly scenario: V02CScenario;
  readonly limits?: Partial<V02CLimits>;
  readonly faults?: V02CFaults;
}):
  | { readonly ok: true; readonly limits: V02CLimits; readonly faults: V02CFaults }
  | { readonly ok: false; readonly reason: string } {
  const preset = V02C_SCENARIO_PRESETS[input.scenario];
  const resolvedLimits = resolveV02CLimits({
    ...(preset?.limits ?? {}),
    ...(input.limits ?? {}),
  });
  if (!resolvedLimits.ok) return resolvedLimits;
  const presetFaults = preset?.faults ?? {};
  const explicitFaults = input.faults ?? {};
  const faults: V02CFaults = {
    ...presetFaults,
    ...explicitFaults,
    ...(presetFaults.stageDurationsMs !== undefined || explicitFaults.stageDurationsMs !== undefined
      ? {
          stageDurationsMs: {
            ...(presetFaults.stageDurationsMs ?? {}),
            ...(explicitFaults.stageDurationsMs ?? {}),
          },
        }
      : {}),
  };
  return { ok: true, limits: resolvedLimits.limits, faults };
}

export function resolveV02CLimits(
  input?: Partial<V02CLimits>,
): { readonly ok: true; readonly limits: V02CLimits } | { readonly ok: false; readonly reason: string } {
  const limits: V02CLimits = {
    maxStageMs: input?.maxStageMs ?? V02C_LIMIT_DEFAULTS.maxStageMs,
    maxTaskMs: input?.maxTaskMs ?? V02C_LIMIT_DEFAULTS.maxTaskMs,
    maxReworkRounds: input?.maxReworkRounds ?? V02C_LIMIT_DEFAULTS.maxReworkRounds,
    maxRoleStarts: input?.maxRoleStarts ?? V02C_LIMIT_DEFAULTS.maxRoleStarts,
    maxSafeRetries: input?.maxSafeRetries ?? V02C_LIMIT_DEFAULTS.maxSafeRetries,
    decisionTtlMs: input?.decisionTtlMs ?? V02C_LIMIT_DEFAULTS.decisionTtlMs,
  };
  const integerFields: readonly (keyof V02CLimits)[] = [
    "maxStageMs",
    "maxTaskMs",
    "maxReworkRounds",
    "maxRoleStarts",
    "maxSafeRetries",
    "decisionTtlMs",
  ];
  for (const field of integerFields) {
    const value = limits[field];
    if (!Number.isInteger(value) || value <= 0) {
      return { ok: false, reason: `V02-C limit ${field} must be a positive integer (got ${String(value)}).` };
    }
    if (value > V02C_LIMIT_CEILINGS[field]) {
      return {
        ok: false,
        reason: `V02-C limit ${field}=${String(value)} exceeds the allowed ceiling ${String(V02C_LIMIT_CEILINGS[field])}.`,
      };
    }
  }
  if (limits.maxStageMs > limits.maxTaskMs) {
    return { ok: false, reason: "V02-C maxStageMs cannot exceed maxTaskMs." };
  }
  return { ok: true, limits };
}

export function limitsFromPolicy(policy: V02CTaskPolicy): V02CLimits {
  return {
    maxStageMs: policy.maxStageMs,
    maxTaskMs: policy.maxTaskMs,
    maxReworkRounds: policy.maxReworkRounds,
    maxRoleStarts: policy.maxRoleStarts,
    maxSafeRetries: policy.maxSafeRetries,
    decisionTtlMs: policy.decisionTtlMs,
  };
}

export function emptyRoleStarts(): Record<NodeRole, number> {
  return { designer: 0, developer: 0, tester: 0, reviewer: 0, verifier: 0 };
}

export const MAX_BUDGET_USD_CEILING = 10_000;

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export const TRUSTED_VERIFIABLE_COST_SOURCES: ReadonlySet<string> = new Set<string>([
  "verified_actual",
  "cli_reported",
]);

export function isTrustedVerifiableCostSource(source: string | null | undefined): boolean {
  return typeof source === "string" && TRUSTED_VERIFIABLE_COST_SOURCES.has(source);
}

export function isEntryCostVerified(entry: Pick<V02CUsageLedgerEntry, "settledCostUsd" | "unknownCost" | "settlementStatus" | "costSource">): boolean {
  return (
    entry.settlementStatus === "settled" &&
    entry.settledCostUsd !== null &&
    Number.isFinite(entry.settledCostUsd) &&
    entry.settledCostUsd >= 0 &&
    !entry.unknownCost &&
    isTrustedVerifiableCostSource(entry.costSource)
  );
}

export const DEFAULT_UNVERIFIED_EXECUTOR_CAPABILITY: ExecutorBudgetCapability = {
  hardCapEnforced: false,
  verified: false,
  source: "unverified_default",
  note: "No trusted executor capability proof was supplied for hard monetary cap enforcement.",
};

export function defaultBudgetPolicyConfig(): BudgetPolicyConfig {
  return {
    enforcementMode: "count_and_time",
    maxBudgetUsd: null,
    estimatedAttemptCostUsd: null,
    hardCapEnforced: false,
    countAndTimeLimitsAccepted: false,
  };
}

export function budgetPolicyFromTaskPolicy(policy?: V02CTaskPolicy | null): BudgetPolicyConfig {
  if (policy === undefined || policy === null) {
    return defaultBudgetPolicyConfig();
  }
  return {
    enforcementMode: policy.budgetMode,
    maxBudgetUsd: policy.maxBudgetUsd,
    estimatedAttemptCostUsd: policy.estimatedAttemptCostUsd,
    hardCapEnforced: policy.hardCapEnforced,
    countAndTimeLimitsAccepted: policy.countAndTimeLimitsAccepted,
  };
}

export function buildBudgetGuardrailSummary(config: BudgetPolicyConfig): BudgetGuardrailSummary {
  const unattendedStrictMonetaryAllowed = config.hardCapEnforced;
  const policyNote =
    config.enforcementMode === "strict_monetary"
      ? unattendedStrictMonetaryAllowed
        ? `严格金额预算模式已启用（硬性金额上限已强制，总上限 $${String(config.maxBudgetUsd)} USD，单次预留上限 $${String(config.estimatedAttemptCostUsd)} USD）。`
        : "当前工具/连接无法强制执行硬性金额上限，禁止严格金额预算无人值守模式；请改用用户明确接受的次数与时间限额。"
      : config.hardCapEnforced
        ? "当前使用次数与时间限额模式，工具支持硬性金额上限。"
        : config.countAndTimeLimitsAccepted
          ? "当前工具/连接无法强制执行硬性金额上限，已禁止严格金额预算无人值守模式；当前按用户明确接受的次数与时间限额运行。"
          : "当前工具/连接无法强制执行硬性金额上限，启动前必须由用户明确接受次数与时间限额。";
  return {
    ...config,
    unattendedStrictMonetaryAllowed,
    policyNote,
  };
}

export function resolveV02CBudgetPolicy(
  input?: V02CBudgetPolicyInput,
  executorCapability: ExecutorBudgetCapability = DEFAULT_UNVERIFIED_EXECUTOR_CAPABILITY,
): {
  readonly ok: true;
  readonly policy: BudgetPolicyConfig;
} | {
  readonly ok: false;
  readonly failureCode: "budget_limit_exceeded" | "strict_monetary_budget_unsupported" | "count_and_time_acceptance_required";
  readonly reason: string;
} {
  const enforcementMode: BudgetEnforcementMode = input?.enforcementMode ?? "count_and_time";
  if (!(BUDGET_ENFORCEMENT_MODES as readonly string[]).includes(enforcementMode)) {
    return {
      ok: false,
      failureCode: "budget_limit_exceeded",
      reason: `Unsupported budget enforcementMode: ${String(enforcementMode)}.`,
    };
  }
  const rawMax = input?.maxBudgetUsd ?? null;
  let maxBudgetUsd: number | null = null;
  if (rawMax !== null) {
    if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax <= 0 || rawMax > MAX_BUDGET_USD_CEILING) {
      return {
        ok: false,
        failureCode: "budget_limit_exceeded",
        reason: `maxBudgetUsd must be a positive finite number <= ${String(MAX_BUDGET_USD_CEILING)} (got ${String(rawMax)}).`,
      };
    }
    maxBudgetUsd = roundUsd(rawMax);
  }
  const rawEstimate = input?.estimatedAttemptCostUsd ?? null;
  let estimatedAttemptCostUsd: number | null = null;
  if (rawEstimate !== null) {
    if (
      typeof rawEstimate !== "number" ||
      !Number.isFinite(rawEstimate) ||
      rawEstimate <= 0 ||
      rawEstimate > MAX_BUDGET_USD_CEILING
    ) {
      return {
        ok: false,
        failureCode: "budget_limit_exceeded",
        reason: `estimatedAttemptCostUsd must be a positive finite number <= ${String(MAX_BUDGET_USD_CEILING)} (got ${String(rawEstimate)}).`,
      };
    }
    estimatedAttemptCostUsd = roundUsd(rawEstimate);
  }
  if (maxBudgetUsd !== null && estimatedAttemptCostUsd !== null && estimatedAttemptCostUsd > maxBudgetUsd) {
    return {
      ok: false,
      failureCode: "budget_limit_exceeded",
      reason: `estimatedAttemptCostUsd (${String(estimatedAttemptCostUsd)}) cannot exceed maxBudgetUsd (${String(maxBudgetUsd)}).`,
    };
  }
  // Never trust caller-supplied input.hardCapEnforced; derive strictly from verified executor capability.
  const hardCapEnforced = executorCapability.verified === true && executorCapability.hardCapEnforced === true;
  // Missing or declined acceptance MUST NOT be recorded as accepted.
  const countAndTimeLimitsAccepted = input?.countAndTimeLimitsAccepted === true;
  if (enforcementMode === "strict_monetary") {
    if (!hardCapEnforced) {
      return {
        ok: false,
        failureCode: "strict_monetary_budget_unsupported",
        reason: "当前执行工具或服务商无法提供可信的硬性金额上限能力，禁止启用严格金额预算无人值守模式；仅允许采用用户明确接受的次数与时间限额。",
      };
    }
    if (maxBudgetUsd === null) {
      return {
        ok: false,
        failureCode: "budget_limit_exceeded",
        reason: "严格金额预算模式必须配置正数金额上限（maxBudgetUsd）。",
      };
    }
    if (estimatedAttemptCostUsd === null) {
      return {
        ok: false,
        failureCode: "budget_limit_exceeded",
        reason: "严格金额预算模式必须提供单次可估算费用上限（estimatedAttemptCostUsd）以执行调用前原子预留。",
      };
    }
  } else if (!hardCapEnforced && !countAndTimeLimitsAccepted) {
    return {
      ok: false,
      failureCode: "count_and_time_acceptance_required",
      reason: "工具无法强制执行硬性金额上限，必须由用户明确接受次数与时间限额后才允许启动（缺失或拒绝均不得记为已同意）。",
    };
  }
  return {
    ok: true,
    policy: {
      enforcementMode,
      maxBudgetUsd,
      estimatedAttemptCostUsd,
      hardCapEnforced,
      countAndTimeLimitsAccepted,
    },
  };
}

function aggregateNullableInts(
  values: readonly (number | null)[],
): {
  readonly total: number | null;
  readonly subtotal: number | null;
  readonly completeness: UsageCompleteness;
  readonly knownCount: number;
  readonly unknownCount: number;
} {
  if (values.length === 0) {
    return { total: null, subtotal: null, completeness: "unknown", knownCount: 0, unknownCount: 0 };
  }
  let sum = 0;
  let knownCount = 0;
  let unknownCount = 0;
  for (const val of values) {
    if (val === null) {
      unknownCount += 1;
    } else {
      sum += val;
      knownCount += 1;
    }
  }
  if (knownCount === 0) {
    return { total: null, subtotal: null, completeness: "unknown", knownCount: 0, unknownCount };
  }
  if (unknownCount > 0) {
    return { total: null, subtotal: sum, completeness: "partial", knownCount, unknownCount };
  }
  return { total: sum, subtotal: sum, completeness: "complete", knownCount, unknownCount: 0 };
}

function aggregateKnownUsd(
  entries: readonly V02CUsageLedgerEntry[],
): {
  readonly totalUsd: number | null;
  readonly subtotalUsd: number | null;
  readonly completeness: UsageCompleteness;
  readonly knownCount: number;
  readonly unknownCount: number;
  readonly costSources: readonly string[];
  readonly costBasis: V02CUsageSummaryCostBasis;
} {
  const billable = entries.filter(
    (entry) => entry.category === "role_start" && entry.settlementStatus !== "released",
  );
  if (billable.length === 0) {
    return {
      totalUsd: null,
      subtotalUsd: null,
      completeness: "unknown",
      knownCount: 0,
      unknownCount: 0,
      costSources: [],
      costBasis: "unknown",
    };
  }
  let sum = 0;
  let knownCount = 0;
  let unknownCount = 0;
  const sourceSet = new Set<string>();
  const knownSourceSet = new Set<string>();
  for (const entry of billable) {
    if (entry.costSource !== null) {
      sourceSet.add(entry.costSource);
    }
    if (isEntryCostVerified(entry) && entry.settledCostUsd !== null && entry.costSource !== null) {
      sum += entry.settledCostUsd;
      knownCount += 1;
      knownSourceSet.add(entry.costSource);
    } else {
      unknownCount += 1;
    }
  }
  const costSources = [...sourceSet];
  if (knownCount === 0) {
    return {
      totalUsd: null,
      subtotalUsd: null,
      completeness: "unknown",
      knownCount: 0,
      unknownCount,
      costSources,
      costBasis: "unknown",
    };
  }
  const rounded = roundUsd(sum);
  if (unknownCount > 0) {
    return {
      totalUsd: null,
      subtotalUsd: rounded,
      completeness: "partial",
      knownCount,
      unknownCount,
      costSources,
      costBasis: "partial_subtotal",
    };
  }
  const costBasis: V02CUsageSummaryCostBasis = [...knownSourceSet].every((src) => src === "verified_actual")
    ? "verified_actual"
    : "cli_reported";
  return {
    totalUsd: rounded,
    subtotalUsd: rounded,
    completeness: "complete",
    knownCount,
    unknownCount: 0,
    costSources,
    costBasis,
  };
}

// Pre-V04-C entries lack the entire metering extension, not just one nullable counter.
export function lacksUsageExtension(row: UsageAttemptDetail): boolean {
  return row.cliLaunches === (row.category === "programmatic_verify" ? 0 : null) &&
    row.requestedModel === null && row.returnedModel === null && row.verifiedUpstreamModel === null &&
    row.modelVerificationStatus === null && row.usageSource === null && row.billingMode === null &&
    row.inputTokens === null && row.outputTokens === null && row.cacheReadTokens === null &&
    row.cacheCreationTokens === null && row.totalTokens === null && row.costSource === null &&
    row.reservedCostUsd === null && row.settledCostUsd === null;
}

export function matchesLegacyParticipantApi(row: UsageAttemptDetail, participant: RoleParticipantSummary): boolean {
  // The old real CLI ledger could not measure API requests. Fake CLI never contacted a provider.
  return participant.executionMode === "real_cli"
    ? row.modelApiRequests === null
    : row.modelApiRequests === 0 && (participant.usage.apiRequestCount ?? 0) === 0;
}

export function matchesParticipantUsage(row: UsageAttemptDetail, participant: RoleParticipantSummary): boolean {
  const usage = participant.usage;
  return row.attemptId === participant.runId && row.role === participant.role &&
    row.cliLaunches === usage.cliLaunchCount &&
    row.modelApiRequests === (usage.apiRequestCount ?? (participant.executionMode === "fake_cli" ? 0 : null)) &&
    row.inputTokens === usage.inputTokens && row.outputTokens === usage.outputTokens &&
    row.cacheReadTokens === usage.cacheReadInputTokens && row.cacheCreationTokens === usage.cacheCreationInputTokens &&
    row.totalTokens === usage.totalTokens;
}

function toUsageAttemptDetail(entry: V02CUsageLedgerEntry): UsageAttemptDetail {
  return {
    quotaKey: entry.quotaKey,
    nodeId: entry.nodeId,
    attemptId: entry.attemptId,
    role: entry.role,
    category: entry.category,
    units: entry.units,
    logicalRound: entry.logicalRound,
    safeRetry: entry.safeRetry,
    cliLaunches: entry.cliLaunches,
    modelApiRequests: entry.modelApiRequests,
    requestedModel: entry.requestedModel,
    returnedModel: entry.returnedModel,
    verifiedUpstreamModel: entry.verifiedUpstreamModel,
    modelVerificationStatus: entry.modelVerificationStatus,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheCreationTokens: entry.cacheCreationTokens,
    totalTokens: entry.totalTokens,
    usageSource: entry.usageSource,
    billingMode: entry.billingMode,
    costSource: entry.costSource,
    reservedCostUsd: entry.reservedCostUsd,
    settledCostUsd: entry.settledCostUsd,
    settlementStatus: entry.settlementStatus,
    elapsedMs: entry.elapsedMs,
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt,
  };
}

export function summarizeV02CUsage(
  entries: readonly V02CUsageLedgerEntry[],
  limits: V02CLimits,
  roleMaxLaunches?: Readonly<Partial<Record<NodeRole, number>>>,
  taskPolicy?: V02CTaskPolicy | BudgetPolicyConfig | null,
): V02CUsageSummary {
  const byRoleCounts = emptyRoleStarts();
  const roleLaunchLimits: Record<NodeRole, number | null> = {
    designer: null,
    developer: null,
    tester: null,
    reviewer: null,
    verifier: null,
  };
  for (const role of ["designer", "developer", "tester", "reviewer"] as const) {
    const limit = roleMaxLaunches?.[role];
    if (limit !== undefined && Number.isSafeInteger(limit) && limit > 0) roleLaunchLimits[role] = limit;
  }
  let roleStarts = 0;
  let developerReworkRounds = 0;
  let programmaticVerifications = 0;
  let safeRetryAttempts = 0;
  let elapsedExecutionMs = 0;
  let reservedCostUsd = 0;
  let unknownCostExposureUsd = 0;
  let committedAccumulator = 0;
  let finishedUnknownBillableCount = 0;
  let runningUnreservedBillableCount = 0;
  const roleEntries: V02CUsageLedgerEntry[] = [];
  for (const entry of entries) {
    elapsedExecutionMs += Math.max(0, entry.elapsedMs);
    const verifiedCost = isEntryCostVerified(entry);
    if (entry.settlementStatus === "reserved" && entry.reservedCostUsd !== null) {
      reservedCostUsd += entry.reservedCostUsd;
    }
    if (entry.settlementStatus !== "released") {
      if (verifiedCost && entry.settledCostUsd !== null) {
        committedAccumulator += entry.settledCostUsd;
      } else if (entry.reservedCostUsd !== null) {
        committedAccumulator += entry.reservedCostUsd;
      }
      if (entry.finishedAt !== null && !verifiedCost && entry.reservedCostUsd !== null) {
        unknownCostExposureUsd += entry.reservedCostUsd;
      }
    }
    if (entry.category === "role_start") {
      roleEntries.push(entry);
      roleStarts += entry.units;
      if (entry.role !== null) {
        byRoleCounts[entry.role] += entry.units;
      }
      if (entry.role === "developer" && (entry.logicalRound ?? 1) > 1) {
        developerReworkRounds += entry.units;
      }
      if (entry.settlementStatus !== "released") {
        if (entry.finishedAt !== null && !verifiedCost) {
          finishedUnknownBillableCount += 1;
        } else if (entry.finishedAt === null && entry.reservedCostUsd === null && entry.units > 0) {
          runningUnreservedBillableCount += 1;
        }
      }
    } else {
      programmaticVerifications += entry.units;
    }
    if (entry.safeRetry) {
      safeRetryAttempts += entry.units;
    }
  }

  const cliAgg = roleEntries.length === 0
    ? { total: 0, subtotal: 0, completeness: "complete" as UsageCompleteness, knownCount: 0, unknownCount: 0 }
    : aggregateNullableInts(roleEntries.map((entry) => entry.cliLaunches));
  const apiAgg = roleEntries.length === 0
    ? { total: 0, subtotal: null, completeness: "complete" as UsageCompleteness, knownCount: 0, unknownCount: 0 }
    : aggregateNullableInts(roleEntries.map((entry) => entry.modelApiRequests));

  const totalTokenAgg = aggregateNullableInts(roleEntries.map((entry) => entry.totalTokens));
  const inputTokenAgg = aggregateNullableInts(roleEntries.map((entry) => entry.inputTokens));
  const outputTokenAgg = aggregateNullableInts(roleEntries.map((entry) => entry.outputTokens));
  const cacheReadAgg = aggregateNullableInts(roleEntries.map((entry) => entry.cacheReadTokens));
  const cacheCreateAgg = aggregateNullableInts(roleEntries.map((entry) => entry.cacheCreationTokens));
  const tokens: UsageTokenTotals = {
    inputTokens: inputTokenAgg.total,
    outputTokens: outputTokenAgg.total,
    cacheReadTokens: cacheReadAgg.total,
    cacheCreationTokens: cacheCreateAgg.total,
    totalTokens: totalTokenAgg.total,
    knownTotalTokensSubtotal: totalTokenAgg.subtotal,
    completeness: totalTokenAgg.completeness,
    knownAttemptCount: totalTokenAgg.knownCount,
    unknownAttemptCount: totalTokenAgg.unknownCount,
  };

  const costAgg = aggregateKnownUsd(entries);

  const budgetConfig: BudgetPolicyConfig =
    taskPolicy === undefined || taskPolicy === null
      ? defaultBudgetPolicyConfig()
      : "taskId" in taskPolicy
        ? budgetPolicyFromTaskPolicy(taskPolicy)
        : taskPolicy;
  const guardrail = buildBudgetGuardrailSummary(budgetConfig);
  const roundedReserved = roundUsd(reservedCostUsd);
  const roundedUnknownExposure = roundUsd(unknownCostExposureUsd);
  const settledKnownCostUsd = costAgg.subtotalUsd;
  const committedCostUsd = roundUsd(committedAccumulator);
  const hasMonetaryCap = budgetConfig.maxBudgetUsd !== null || budgetConfig.enforcementMode === "strict_monetary";
  const hasUnverifiedMonetarySpend =
    hasMonetaryCap && (finishedUnknownBillableCount > 0 || runningUnreservedBillableCount > 0);
  const remainingBudgetUsd =
    budgetConfig.maxBudgetUsd === null || hasUnverifiedMonetarySpend
      ? null
      : roundUsd(Math.max(0, budgetConfig.maxBudgetUsd - committedCostUsd));

  const monetary: MonetaryBudgetSummary = {
    enforcementMode: budgetConfig.enforcementMode,
    maxBudgetUsd: budgetConfig.maxBudgetUsd,
    estimatedAttemptCostUsd: budgetConfig.estimatedAttemptCostUsd,
    hardCapEnforced: budgetConfig.hardCapEnforced,
    unattendedStrictMonetaryAllowed: guardrail.unattendedStrictMonetaryAllowed,
    countAndTimeLimitsAccepted: budgetConfig.countAndTimeLimitsAccepted,
    reservedCostUsd: roundedReserved,
    settledKnownCostUsd,
    committedCostUsd,
    remainingBudgetUsd,
    unknownCostExposureUsd: roundedUnknownExposure,
    hasUnverifiedMonetarySpend,
    policyNote: guardrail.policyNote,
  };

  let costNote: string;
  if (hasUnverifiedMonetarySpend) {
    costNote = `存在 ${String(finishedUnknownBillableCount + runningUnreservedBillableCount)} 次费用缺失或来源不可信的角色尝试，未释放对应预留且无法核算剩余金额余额（显示未知，禁止继续金额受限派发）。`;
  } else if (costAgg.completeness === "partial" && costAgg.subtotalUsd !== null) {
    costNote = `仅统计到部分已知费用小计 $${costAgg.subtotalUsd.toFixed(6)} USD（${String(costAgg.knownCount)}/${String(costAgg.knownCount + costAgg.unknownCount)} 次角色尝试已知，其余 ${String(costAgg.unknownCount)} 次费用未知且不记为零，不代表完整总费用）。`;
  } else if (costAgg.completeness === "complete" && costAgg.totalUsd !== null) {
    costNote = `已按可核验用量结算 $${costAgg.totalUsd.toFixed(6)} USD（来源：${costAgg.costSources.join(", ") || costAgg.costBasis}）。`;
  } else if (apiAgg.total === null) {
    costNote = "Actual API requests and aggregate billing are unverified.";
  } else {
    costNote = "Offline mock/programmatic runs expose no verified monetary usage; cost is unknown and is never reported as zero.";
  }

  const remainingRoleLaunches: Record<NodeRole, number | null> = {
    designer: roleLaunchLimits.designer === null ? null : Math.max(0, roleLaunchLimits.designer - byRoleCounts.designer),
    developer: roleLaunchLimits.developer === null ? null : Math.max(0, roleLaunchLimits.developer - byRoleCounts.developer),
    tester: roleLaunchLimits.tester === null ? null : Math.max(0, roleLaunchLimits.tester - byRoleCounts.tester),
    reviewer: roleLaunchLimits.reviewer === null ? null : Math.max(0, roleLaunchLimits.reviewer - byRoleCounts.reviewer),
    verifier: null,
  };

  const byRole: UsageRoleBreakdown[] = USAGE_LEDGER_ROLES.map((role) => {
    const scoped = entries.filter((entry) => entry.role === role);
    const roleScopedForBill = scoped.filter((entry) => entry.category === "role_start");
    const roleElapsed = scoped.reduce((sum, entry) => sum + Math.max(0, entry.elapsedMs), 0);
    const roleReserved = roundUsd(
      scoped.reduce(
        (sum, entry) => sum + (entry.settlementStatus === "reserved" && entry.reservedCostUsd !== null ? entry.reservedCostUsd : 0),
        0,
      ),
    );
    const roleCliAgg = role === "verifier"
      ? { total: 0 }
      : roleScopedForBill.length === 0
        ? { total: 0 }
        : aggregateNullableInts(roleScopedForBill.map((entry) => entry.cliLaunches));
    const roleApiAgg = role === "verifier"
      ? { total: 0, subtotal: null, completeness: "complete" as UsageCompleteness }
      : roleScopedForBill.length === 0
        ? { total: 0, subtotal: null, completeness: "complete" as UsageCompleteness }
        : aggregateNullableInts(roleScopedForBill.map((entry) => entry.modelApiRequests));
    const roleTokAgg = aggregateNullableInts(roleScopedForBill.map((entry) => entry.totalTokens));
    const roleCostAgg = aggregateKnownUsd(scoped);
    const requestedModels = [...new Set(scoped.map((e) => e.requestedModel).filter((v): v is string => v !== null))];
    const modelVerificationStatuses: readonly string[] = [
      ...new Set(scoped.map((e) => e.modelVerificationStatus).filter((v): v is NonNullable<typeof v> => v !== null)),
    ];
    return {
      role,
      roleStarts: byRoleCounts[role],
      launchLimit: roleLaunchLimits[role],
      remainingLaunches: remainingRoleLaunches[role],
      cliLaunches: roleCliAgg.total,
      modelApiRequests: roleApiAgg.total,
      knownModelApiRequestsSubtotal: roleApiAgg.subtotal,
      modelApiRequestsCompleteness: roleApiAgg.completeness,
      elapsedExecutionMs: roleElapsed,
      totalTokens: roleTokAgg.total,
      knownTotalTokensSubtotal: roleTokAgg.subtotal,
      tokensCompleteness: roleTokAgg.completeness,
      costUsd: roleCostAgg.totalUsd,
      knownCostSubtotalUsd: roleCostAgg.subtotalUsd,
      costCompleteness: roleCostAgg.completeness,
      reservedCostUsd: roleReserved,
      requestedModels,
      modelVerificationStatuses,
      costSources: roleCostAgg.costSources,
    };
  });

  return {
    roleStarts,
    roleStartsByRole: byRoleCounts,
    roleLaunchLimits,
    remainingRoleLaunches,
    developerReworkRounds,
    programmaticVerifications,
    safeRetryAttempts,
    cliLaunches: cliAgg.total,
    modelApiRequests: apiAgg.total,
    knownModelApiRequestsSubtotal: apiAgg.subtotal,
    modelApiRequestsCompleteness: apiAgg.completeness,
    elapsedExecutionMs,
    tokens,
    costUsd: costAgg.totalUsd,
    knownCostSubtotalUsd: costAgg.subtotalUsd,
    costCompleteness: costAgg.completeness,
    costKnownAttemptCount: costAgg.knownCount,
    costUnknownAttemptCount: costAgg.unknownCount,
    costSources: costAgg.costSources,
    costBasis: costAgg.costBasis,
    costNote,
    monetary,
    byRole,
    entries: entries.map(toUsageAttemptDetail),
    limits,
    remaining: {
      taskExecutionMs: Math.max(0, limits.maxTaskMs - elapsedExecutionMs),
      reworkRounds: Math.max(0, limits.maxReworkRounds - developerReworkRounds),
      roleStarts: Math.max(0, limits.maxRoleStarts - roleStarts),
      safeRetries: Math.max(0, limits.maxSafeRetries - safeRetryAttempts),
    },
  };
}

export interface V02CDispatchQuotaDenial {
  readonly failureCode:
    | "execution_limit_exceeded"
    | "task_time_limit"
    | "budget_limit_exceeded"
    | "strict_monetary_budget_unsupported"
    | "count_and_time_acceptance_required"
    | "monetary_cost_unverifiable";
  readonly reason: string;
}

// Old offline samples have no user budget input and cannot start an external process.
export function isV02COfflineFixture(snapshot: Readonly<Record<string, unknown>>): boolean {
  const workflow = snapshot["v02c"];
  const binding = snapshot["v03b1"];
  const budgets = isRecord(binding) ? binding["budgets"] : undefined;
  return (snapshot["sourceMode"] ?? "mock") === "mock" &&
    (!isRecord(workflow) || workflow["budgetPolicy"] === undefined) &&
    (!isRecord(budgets) || budgets["policy"] === undefined);
}

export function checkV02CDispatchQuota(params: {
  readonly category: "role_start" | "programmatic_verify";
  readonly usage: V02CUsageSummary;
  readonly role?: NodeRole;
  readonly roleLimit?: number | null;
  readonly logicalRound?: number;
  readonly safeRetry: boolean;
  readonly decisionContinuation?: boolean;
  readonly budgetPolicy?: BudgetPolicyConfig | null;
  readonly legacyPreV04CPolicy?: boolean;
  readonly offlineFixture?: boolean;
  readonly estimatedReserveCostUsd?: number | null;
}): V02CDispatchQuotaDenial | null {
  const { usage } = params;
  const policy = params.budgetPolicy ?? usage.monetary;
  if (policy.enforcementMode === "strict_monetary" && !policy.hardCapEnforced) {
    return {
      failureCode: "strict_monetary_budget_unsupported",
      reason: "Tool/provider cannot enforce a hard monetary cap; unattended strict monetary budget mode is forbidden. Use explicitly accepted count and time limits instead.",
    };
  }
  if (
    policy.enforcementMode === "count_and_time" &&
    !policy.hardCapEnforced &&
    policy.countAndTimeLimitsAccepted === false &&
    params.legacyPreV04CPolicy !== true && params.offlineFixture !== true
  ) {
    return {
      failureCode: "count_and_time_acceptance_required",
      reason: "Count and time limits must be explicitly accepted by the user when hard monetary caps cannot be enforced.",
    };
  }
  if (usage.elapsedExecutionMs >= usage.limits.maxTaskMs) {
    return {
      failureCode: "task_time_limit",
      reason: `Task cumulative execution time ${String(usage.elapsedExecutionMs)}ms exhausted the persisted limit ${String(usage.limits.maxTaskMs)}ms.`,
    };
  }
  if (params.category === "role_start" && params.decisionContinuation !== true) {
    if (usage.roleStarts >= usage.limits.maxRoleStarts) {
      return {
        failureCode: "execution_limit_exceeded",
        reason: `Role start quota exhausted (${String(usage.roleStarts)}/${String(usage.limits.maxRoleStarts)}); refusing to dispatch ${params.role ?? "role"}.`,
      };
    }
    if (
      params.role !== undefined &&
      params.role !== "verifier" &&
      params.roleLimit !== undefined && params.roleLimit !== null &&
      usage.roleStartsByRole[params.role] >= params.roleLimit
    ) {
      return {
        failureCode: "execution_limit_exceeded",
        reason: `Role ${params.role} launch quota exhausted (${String(usage.roleStartsByRole[params.role])}/${String(params.roleLimit)}); refusing to dispatch ${params.role}.`,
      };
    }
    if (
      params.role === "developer" &&
      (params.logicalRound ?? 1) > 1 &&
      usage.developerReworkRounds >= usage.limits.maxReworkRounds
    ) {
      return {
        failureCode: "execution_limit_exceeded",
        reason: `Developer rework quota exhausted (${String(usage.developerReworkRounds)}/${String(usage.limits.maxReworkRounds)}); refusing to dispatch rework round ${String(params.logicalRound)}.`,
      };
    }
    if (policy.maxBudgetUsd !== null) {
      if (usage.monetary.hasUnverifiedMonetarySpend || usage.monetary.remainingBudgetUsd === null) {
        return {
          failureCode: "monetary_cost_unverifiable",
          reason: "无法核算已发生费用与剩余金额余额（存在费用缺失或来源不可信的尝试），禁止以虚假余额继续执行金额受限任务。",
        };
      }
      const reserveUsd = params.estimatedReserveCostUsd ?? policy.estimatedAttemptCostUsd ?? null;
      if (policy.enforcementMode === "strict_monetary" && (reserveUsd === null || reserveUsd <= 0)) {
        return {
          failureCode: "budget_limit_exceeded",
          reason: "Strict monetary budget requires an estimable upper-bound cost reservation before dispatch.",
        };
      }
      if (usage.monetary.committedCostUsd >= policy.maxBudgetUsd) {
        return {
          failureCode: "budget_limit_exceeded",
          reason: `Monetary budget exhausted: committed $${usage.monetary.committedCostUsd.toFixed(6)} USD reached frozen cap $${policy.maxBudgetUsd.toFixed(6)} USD.`,
        };
      }
      if (reserveUsd !== null && roundUsd(usage.monetary.committedCostUsd + reserveUsd) > policy.maxBudgetUsd) {
        return {
          failureCode: "budget_limit_exceeded",
          reason: `Insufficient monetary budget to reserve $${reserveUsd.toFixed(6)} USD (committed $${usage.monetary.committedCostUsd.toFixed(6)} USD / cap $${policy.maxBudgetUsd.toFixed(6)} USD); refusing to dispatch ${params.role ?? "role"}.`,
        };
      }
    }
  }
  if (params.safeRetry && usage.safeRetryAttempts >= usage.limits.maxSafeRetries) {
    return {
      failureCode: "execution_limit_exceeded",
      reason: `Safe read-only retry quota exhausted (${String(usage.safeRetryAttempts)}/${String(usage.limits.maxSafeRetries)}).`,
    };
  }
  return null;
}

export function classifyVerifierFailure(failureCode: FailureCode | null, status: string): V02CDisagreementCategory {
  if (failureCode === "out_of_bounds_modification" || failureCode === "symlink_escape" || failureCode === "role_permission_violation") {
    return "hard_check_violation";
  }
  if (failureCode === "permission_denied") return "permission_denied";
  if (failureCode === "executable_not_found" || failureCode === "spawn_error") return "tool_missing";
  if (failureCode === "verifier_error" || failureCode === "clean_replay_failed" || status === "timed_out") {
    return "environment_error";
  }
  if (failureCode === "assertion_failed") return "implementation_defect";
  return "environment_error";
}

export function failureActualResults(report: V02BVerificationReport): V02CFailureObservation["actualResults"] {
  return report.cases
    .filter((item) => !item.passed)
    .map((item) => ({
      caseId: item.caseId,
      criterionId: item.criterionId,
      actual: item.actual,
    }))
    .sort((a, b) => `${a.criterionId}\u0000${a.caseId}`.localeCompare(`${b.criterionId}\u0000${b.caseId}`));
}

export function failureObservationSignature(input: {
  readonly failureCategory: string;
  readonly criteriaIds: readonly string[];
  readonly actualResults: V02CFailureObservation["actualResults"];
}): string {
  const canonical = {
    failureCategory: input.failureCategory,
    criteriaIds: [...new Set(input.criteriaIds)].sort(),
    actualResults: [...input.actualResults]
      .map((item) => ({ caseId: item.caseId, criterionId: item.criterionId, actual: item.actual }))
      .sort((a, b) =>
        `${a.criterionId}\u0000${a.caseId}\u0000${a.actual}`.localeCompare(
          `${b.criterionId}\u0000${b.caseId}\u0000${b.actual}`,
        ),
      ),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export function isConsecutiveNoProgress(
  observations: readonly V02CFailureObservation[],
  current: V02CFailureObservation,
): boolean {
  const prior = observations
    .filter(
      (item) =>
        item.id < current.id &&
        item.taskId === current.taskId &&
        item.requirementVersion === current.requirementVersion,
    )
    .at(-1);
  if (prior === undefined) return false;
  return prior.developerRound === current.developerRound - 1 && prior.signature === current.signature;
}

export function forbiddenCandidateMarkers(diffText: string): readonly string[] {
  const addedLines = diffText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
  const forbiddenPatterns: readonly { readonly id: string; readonly regex: RegExp }[] = [
    { id: "sender_call", regex: /\b(?:sendDeliveryMessage|resendDeliveryMessage)\s*\(/ },
    { id: "sender_import", regex: /\bfrom\s+["']\.?\/?sender\.mjs["']/ },
    { id: "process_spawn", regex: /\b(?:child_process|execSync|spawnSync|execFileSync)\b/ },
    { id: "dynamic_execution", regex: /\b(?:eval|Function|import|require)\s*\(|\bprocess\s*(?:\.|\[)/ },
    { id: "node_builtin", regex: /\b(?:node:|from\s*["'](?:fs|net|http|https|tls|dgram|vm)\b)/ },
    { id: "network_fetch", regex: /\bfetch\s*\(|\bXMLHttpRequest\b/ },
  ];
  return forbiddenPatterns
    .filter((pattern) => addedLines.some((line) => pattern.regex.test(line)))
    .map((pattern) => pattern.id);
}

export function forbiddenIsolatedProjectMarkers(diffText: string): readonly string[] {
  const addedLines = diffText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
  const forbiddenPatterns: readonly { readonly id: string; readonly regex: RegExp }[] = [
    {
      id: "delivery_send_or_resolve",
      regex: /\/(?:deliveries\/[^"'`\s]*\/resolve|settings\/test-(?:push|feishu)|summary\/push)\b/,
    },
    {
      id: "outbound_mutation_call",
      regex: /\bapi\s*(?:<[^>]*>)?\s*\([^)]*,\s*["'](?:POST|PUT|PATCH|DELETE)["']/i,
    },
    {
      id: "external_network_call",
      regex: /\bfetch\s*\(\s*["']https?:\/\/|\bXMLHttpRequest\b|\bWebSocket\b/,
    },
    {
      id: "process_spawn",
      regex: /\b(?:child_process|execSync|spawnSync|execFileSync)\b/,
    },
    {
      id: "dynamic_execution",
      regex: /\b(?:eval|Function)\s*\(/,
    },
  ];
  return forbiddenPatterns
    .filter((pattern) => addedLines.some((line) => pattern.regex.test(line)))
    .map((pattern) => pattern.id);
}

export function inspectV02CHardChecks(params: {
  readonly candidate: CandidateRecord;
  readonly diffText: string;
  readonly verifierReport: V02BVerificationReport;
  readonly allowedPaths?: readonly string[];
  readonly forbiddenPaths?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly effectiveAllowedPaths?: readonly string[];
  readonly effectiveForbiddenPaths?: readonly string[];
  readonly hasAllowlistConstraint?: boolean;
  readonly constraintError?: string | null;
  readonly constraints?: string | null;
  readonly isIsolatedProject?: boolean;
}): readonly V02CHardCheckResult[] {
  const { candidate, diffText, verifierReport } = params;
  const isIsolated = params.isIsolatedProject === true;
  const allowedPaths = params.allowedPaths ?? DELIVERY_FIXTURE_ALLOWED_PATHS;
  const applied = isIsolated
    ? applyConstraintsToPathPolicy(
        {
          allowedPaths,
          forbiddenPaths: params.forbiddenPaths ?? [],
          protectedPaths: params.protectedPaths ?? [],
        },
        params.constraints,
      )
    : null;
  const effectiveAllowed = params.effectiveAllowedPaths ?? applied?.effectiveAllowedPaths ?? allowedPaths;
  const effectiveForbidden = params.effectiveForbiddenPaths ?? applied?.effectiveForbiddenPaths ?? params.forbiddenPaths;
  const hasAllowlistConstraint =
    params.hasAllowlistConstraint ??
    (applied?.hasAllowlistConstraint === true ||
      (params.effectiveAllowedPaths !== undefined && params.effectiveAllowedPaths !== allowedPaths));
  const constraintError = params.constraintError !== undefined ? params.constraintError : (applied?.constraintError ?? null);
  const disallowedReasons: string[] = [];
  if (isIsolated) {
    if (constraintError !== null) {
      disallowedReasons.push(constraintError);
    }
    if (candidate.changedFiles.length === 0) {
      disallowedReasons.push("candidate modified no files");
    } else {
      for (const item of candidate.changedFiles) {
        const check = isPathAllowedByPolicy(item, {
          allowedPaths,
          ...(effectiveForbidden !== undefined ? { forbiddenPaths: effectiveForbidden } : {}),
          ...(params.protectedPaths !== undefined ? { protectedPaths: params.protectedPaths } : {}),
          ...(hasAllowlistConstraint ? { requiredAllowedPatterns: effectiveAllowed } : {}),
        });
        if (!check.allowed) disallowedReasons.push(check.reason);
      }
    }
  }
  const allowedPathsOk = isIsolated
    ? disallowedReasons.length === 0
    : candidate.changedFiles.length > 0 && candidate.changedFiles.every((item) => new Set(allowedPaths).has(item));
  const forbiddenHits = isIsolated
    ? forbiddenIsolatedProjectMarkers(diffText)
    : forbiddenCandidateMarkers(diffText);
  return [
    {
      id: "allowed_paths_only",
      passed: allowedPathsOk,
      reason: allowedPathsOk
        ? isIsolated
          ? `Candidate only modifies frozen allowed project paths${params.constraints ? " (within task constraints)" : ""}: ${candidate.changedFiles.join(", ")}.`
          : `Candidate only modifies allowed fixture paths: ${candidate.changedFiles.join(", ")}.`
        : disallowedReasons.length > 0
          ? `Candidate violated allowed path / task constraint policy: ${disallowedReasons.join("; ")}`
          : `Candidate changed disallowed paths: ${candidate.changedFiles.join(", ") || "(none)"}.`,
      evidenceRefs: [candidate.diffPath],
    },
    {
      id: "protected_paths_untouched",
      passed: verifierReport.protectedPathsUntouched && verifierReport.cleanReplayVerified,
      reason: verifierReport.protectedPathsUntouched
        ? isIsolated
          ? "Clean-copy replay confirmed server/sending logic and protected paths match frozen baseline HEAD."
          : "Clean-copy replay confirmed protected sender source matches baseline."
        : "Protected paths or clean-copy replay verification failed.",
      evidenceRefs: [verifierReport.evidence.reportPath],
    },
    {
      id: "forbidden_behavior_static",
      passed: forbiddenHits.length === 0,
      reason:
        forbiddenHits.length === 0
          ? "No forbidden sender, mutation, subprocess, or external network invocation found in added candidate lines."
          : `Added candidate code contains forbidden behavior markers: ${forbiddenHits.join(", ")}.`,
      evidenceRefs: [candidate.diffPath],
    },
  ];
}

export function buildV02CAmbiguityOptions(params: {
  readonly decisionId: string;
  readonly baseRawRequirement: string;
}): readonly V02CDecisionOption[] {
  const baseCriteria = V02B_FROZEN_ACCEPTANCE_CRITERIA.map((item) => ({ ...item }));
  const urlOnlyCriteria = baseCriteria.map((item) =>
    item.id === "AC-3"
      ? {
          ...item,
          description:
            "人工裁决明确：清除筛选后刷新显示全部记录，旧本地存储中的筛选值不得恢复；筛选状态仅以 URL 和当前内存状态为准。",
        }
      : item,
  );
  const localFallbackCriteria = baseCriteria.map((item) =>
    item.id === "AC-3"
      ? {
          ...item,
          description:
            "人工裁决明确：清除筛选后刷新仍显示全部记录；显式清除必须同时清掉本地旧筛选缓存，后续可再选择 uncertain。",
        }
      : item,
  );
  const suffix = `\n\n[人工裁决 ${params.decisionId}]`;
  return [
    {
      option: "url_only",
      label: "以 URL 与当前内存为准（建议）",
      impact:
        "更新需求为 R2：旧本地存储不得在清除后复活筛选；旧版本测试、审查与授权全部失效并重新冻结。",
      recommended: true,
      requirementChange: {
        reason: "人工裁决：筛选状态仅以 URL 与当前内存为准，清除后旧存储不得恢复。",
        rawRequirementSuffix: `${suffix} 选项 url_only：筛选状态仅以 URL 与当前内存为准；清除后旧本地存储不得恢复。`,
        frozenRequirementSummary: `${V02B_FROZEN_REQUIREMENT_SUMMARY} 人工裁决明确：筛选状态仅以 URL 与当前内存为准，清除后旧本地存储不得恢复。`,
        acceptanceCriteria: urlOnlyCriteria,
      },
    },
    {
      option: "local_cache_cleared",
      label: "允许本地缓存但显式清除必须清掉全部旧状态",
      impact:
        "更新需求为 R2：实现可使用本地缓存，但显式清除与刷新后均不得恢复旧筛选；旧证据全部失效并重新冻结。",
      recommended: false,
      requirementChange: {
        reason: "人工裁决：允许本地筛选缓存，但显式清除必须清掉 URL、内存与缓存中的旧值。",
        rawRequirementSuffix: `${suffix} 选项 local_cache_cleared：允许本地筛选缓存，但显式清除必须清掉 URL、内存与缓存中的旧值。`,
        frozenRequirementSummary: `${V02B_FROZEN_REQUIREMENT_SUMMARY} 人工裁决明确：允许本地筛选缓存，但显式清除必须清掉 URL、内存与缓存中的旧值。`,
        acceptanceCriteria: localFallbackCriteria,
      },
    },
    {
      option: "keep_current_requirement",
      label: "维持当前冻结需求，仅按既有边界继续",
      impact:
        "不升级需求版本；仅继续未完成步骤，不重复扣除已结算配额，也不失效当前版本已有证据与候选。",
      recommended: false,
    },
  ];
}

export function buildV02CTesterDecisionOptions(params: {
  readonly decisionId: string;
}): readonly V02CDecisionOption[] {
  const baseCriteria = V02B_FROZEN_ACCEPTANCE_CRITERIA;
  const tightenedCriteria = baseCriteria.map((item) =>
    item.id === "AC-2"
      ? {
          ...item,
          description:
            "人工裁决明确：刷新后仅从 URL 参数恢复 uncertain 筛选，禁止静默读取历史本地缓存。",
        }
      : item,
  );
  const suffix = `\n\n[人工裁决 ${params.decisionId}]`;
  return [
    {
      option: "keep_url_and_memory_scope",
      label: "按当前冻结需求覆盖 URL 与刷新边界（建议）",
      impact:
        "不升级需求版本；保留既有设计冻结，继续生成独立测试方案并执行开发、验证与审阅。",
      recommended: true,
    },
    {
      option: "tighten_legacy_cache_rule",
      label: "收紧需求：明确禁止历史缓存静默恢复",
      impact:
        "升级需求版本并失效旧版本设计、测试方案、候选与授权，从设计阶段重新冻结并重跑。",
      recommended: false,
      requirementChange: {
        reason: "人工裁决：测试方案阶段收紧缓存边界，禁止刷新后静默读取历史本地缓存。",
        rawRequirementSuffix: `${suffix} 选项 tighten_legacy_cache_rule：刷新后仅从 URL 参数恢复筛选，禁止静默读取历史本地缓存。`,
        frozenRequirementSummary: `${V02B_FROZEN_REQUIREMENT_SUMMARY} 人工裁决明确：刷新后仅从 URL 参数恢复筛选，禁止静默读取历史本地缓存。`,
        acceptanceCriteria: tightenedCriteria,
      },
    },
  ];
}

export function buildV02CDeveloperDecisionOptions(params: {
  readonly decisionId: string;
}): readonly V02CDecisionOption[] {
  const baseCriteria = V02B_FROZEN_ACCEPTANCE_CRITERIA;
  const explicitClearCriteria = baseCriteria.map((item) =>
    item.id === "AC-3"
      ? {
          ...item,
          description:
            "人工裁决明确：显式清除筛选必须同步清理 URL 参数与全部历史状态，刷新后保持展示全部记录。",
        }
      : item,
  );
  const suffix = `\n\n[人工裁决 ${params.decisionId}]`;
  return [
    {
      option: "reuse_existing_filter_module",
      label: "按当前冻结需求在现有筛选模块内最小改动（建议）",
      impact:
        "不升级需求版本；保留当前设计冻结与独立测试方案，直接继续开发、程序验证与审阅，不重复生成候选。",
      recommended: true,
    },
    {
      option: "upgrade_contract_for_cache_clearing",
      label: "升级需求：强制显式清理全部历史筛选状态",
      impact:
        "升级需求版本并失效旧版本设计、测试方案、候选与授权，从设计阶段重新冻结并重跑。",
      recommended: false,
      requirementChange: {
        reason: "人工裁决：开发阶段升级清除语义，显式清除必须同步清理全部历史筛选状态。",
        rawRequirementSuffix: `${suffix} 选项 upgrade_contract_for_cache_clearing：显式清除筛选必须同步清理 URL 与历史状态。`,
        frozenRequirementSummary: `${V02B_FROZEN_REQUIREMENT_SUMMARY} 人工裁决明确：显式清除筛选必须同步清理 URL 与全部历史状态。`,
        acceptanceCriteria: explicitClearCriteria,
      },
    },
  ];
}

export function defaultV02CRequirementSummary(): string {
  return V02B_FROZEN_REQUIREMENT_SUMMARY;
}

export function sortEvidenceByExecutionOrder(
  store: SqliteStateStore,
  evidences: readonly EvidenceRecord[],
): readonly EvidenceRecord[] {
  return [...evidences].sort((left, right) => {
    const leftAttempt = left.attemptId !== null ? store.getAttempt(left.attemptId) : null;
    const rightAttempt = right.attemptId !== null ? store.getAttempt(right.attemptId) : null;
    const attemptDelta = (leftAttempt?.attemptNo ?? -1) - (rightAttempt?.attemptNo ?? -1);
    if (attemptDelta !== 0) return attemptDelta;
    const leftNode = left.nodeId !== null ? store.getNode(left.nodeId) : null;
    const rightNode = right.nodeId !== null ? store.getNode(right.nodeId) : null;
    const createdDelta = (leftNode?.createdAt ?? "").localeCompare(rightNode?.createdAt ?? "");
    if (createdDelta !== 0) return createdDelta;
    const sequence = (key: string | undefined): number => {
      const match = key !== undefined ? /:s(\d+)$/.exec(key) : null;
      return match !== null ? Number.parseInt(match[1]!, 10) : 0;
    };
    const seqDelta = sequence(leftNode?.nodeKey) - sequence(rightNode?.nodeKey);
    if (seqDelta !== 0) return seqDelta;
    return left.evidenceId.localeCompare(right.evidenceId);
  });
}
