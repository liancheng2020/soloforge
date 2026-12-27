import { createHash } from "node:crypto";
import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "./pathPolicy.js";
import type { V02BVerificationReport } from "./v02bVerifier.js";
import {
  DELIVERY_FIXTURE_ALLOWED_PATHS,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
  V02B_FROZEN_REQUIREMENT_SUMMARY,
} from "./v02bFixture.js";
import {
  V02C_LIMIT_DEFAULTS,
  type V02CDecisionOption,
  type V02CDisagreementCategory,
  type V02CFailureObservation,
  type V02CHardCheckResult,
  type V02CLimits,
  type V02CTaskPolicy,
  type V02CUsageLedgerEntry,
  type V02CUsageSummary,
  type V02CFaults,
  type V02CScenario,
} from "./v02cTypes.js";
import type { CandidateRecord, EvidenceRecord, NodeRole } from "./stateTypes.js";
import type { SqliteStateStore } from "./stateStore.js";
import { AGENT_ROLES, type AgentRole, isRecord, type FailureCode } from "./types.js";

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

export function summarizeV02CUsage(
  entries: readonly V02CUsageLedgerEntry[],
  limits: V02CLimits,
  roleMaxLaunches?: Readonly<Partial<Record<NodeRole, number>>>,
): V02CUsageSummary {
  const byRole = emptyRoleStarts();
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
  let modelApiRequests: number | null = 0;
  let elapsedExecutionMs = 0;
  for (const entry of entries) {
    elapsedExecutionMs += Math.max(0, entry.elapsedMs);
    if (entry.category === "role_start") {
      roleStarts += entry.units;
      if (entry.modelApiRequests === null) modelApiRequests = null;
      else if (modelApiRequests !== null) modelApiRequests += entry.modelApiRequests;
      if (entry.role !== null) {
        byRole[entry.role] += entry.units;
      }
      if (entry.role === "developer" && (entry.logicalRound ?? 1) > 1) {
        developerReworkRounds += entry.units;
      }
    } else {
      programmaticVerifications += entry.units;
    }
    if (entry.safeRetry) {
      safeRetryAttempts += entry.units;
    }
  }
  return {
    roleStarts,
    roleStartsByRole: byRole,
    roleLaunchLimits,
    remainingRoleLaunches: {
      designer: roleLaunchLimits.designer === null ? null : Math.max(0, roleLaunchLimits.designer - byRole.designer),
      developer: roleLaunchLimits.developer === null ? null : Math.max(0, roleLaunchLimits.developer - byRole.developer),
      tester: roleLaunchLimits.tester === null ? null : Math.max(0, roleLaunchLimits.tester - byRole.tester),
      reviewer: roleLaunchLimits.reviewer === null ? null : Math.max(0, roleLaunchLimits.reviewer - byRole.reviewer),
      verifier: null,
    },
    developerReworkRounds,
    programmaticVerifications,
    safeRetryAttempts,
    modelApiRequests,
    elapsedExecutionMs,
    costUsd: null,
    costBasis: "unknown",
    costNote: modelApiRequests === null ? "Actual API requests and aggregate billing are unverified."
      : "Offline mock/programmatic runs expose no verified monetary usage; cost is unknown and is never reported as zero.",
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
  readonly failureCode: "execution_limit_exceeded" | "task_time_limit";
  readonly reason: string;
}

export function checkV02CDispatchQuota(params: {
  readonly category: "role_start" | "programmatic_verify";
  readonly usage: V02CUsageSummary;
  readonly role?: NodeRole;
  readonly roleLimit?: number | null;
  readonly logicalRound?: number;
  readonly safeRetry: boolean;
  readonly decisionContinuation?: boolean;
}): V02CDispatchQuotaDenial | null {
  const { usage } = params;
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
