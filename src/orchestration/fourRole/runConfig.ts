import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { type V02CAttemptTelemetry } from "./orchestrator.js";
import type { BudgetPolicyConfig, V02CStageTelemetryOverride, V02CFaults, V02CLimits, V02CScenario } from "./types.js";
import { isRecord, type IndependencePolicy } from "../../types.js";

function makeRoleSnapshot(role: "designer" | "tester" | "developer" | "reviewer", timeoutMs: number) {
  return {
    role,
    toolKind: "mock",
    executionMode: "mock",
    simulated: true,
    connectionName: `offline-mock-${role}`,
    provider: "mock",
    protocol: "mock",
    authType: "none",
    billingMode: "not_applicable",
    requestedModel: "mock-deterministic",
    permissionMode: role === "developer" ? "acceptEdits" : "plan",
    allowedTools: role === "developer" ? ["Read", "Edit"] : ["Read"],
    timeoutMs,
    allowRealExecution: false,
    allowSendRepoContent: false,
  };
}

export function buildV02CConfigSnapshot(params: {
  readonly workspaceKey: string;
  readonly customTaskId?: boolean;
  readonly evidenceDir: string;
  readonly independencePolicy: IndependencePolicy;
  readonly timeoutMs: number;
  readonly baselineRef: string;
  readonly scenario: V02CScenario;
  readonly limits: V02CLimits;
  readonly budgetPolicy?: BudgetPolicyConfig;
  readonly roleMaxLaunches?: Readonly<Partial<Record<"designer" | "tester" | "developer" | "reviewer", number>>>;
  readonly tempWorkspaceParent?: string;
  readonly tempWorkspaceRoot?: string;
  readonly faults: V02CFaults;
}): Readonly<Record<string, unknown>> {
  return {
    workflowMode: "four_role_v02c",
    fixtureKind: "fictional_delivery_records",
    customTaskId: params.customTaskId ?? true,
    simulated: true,
    workspaceKey: params.workspaceKey,
    evidenceDir: path.resolve(params.evidenceDir),
    baselineRef: params.baselineRef,
    independencePolicy: params.independencePolicy,
    timeoutMs: params.timeoutMs,
    ...(params.tempWorkspaceParent !== undefined ? { tempWorkspaceParent: path.resolve(params.tempWorkspaceParent) } : {}),
    ...(params.tempWorkspaceRoot !== undefined ? { tempWorkspaceRoot: path.resolve(params.tempWorkspaceRoot) } : {}),
    v02c: {
      scenario: params.scenario,
      limits: params.limits,
      ...(params.budgetPolicy !== undefined ? { budgetPolicy: params.budgetPolicy } : {}),
      ...(params.roleMaxLaunches !== undefined ? { roleMaxLaunches: params.roleMaxLaunches } : {}),
      faults: params.faults,
    },
    roles: {
      designer: makeRoleSnapshot("designer", params.timeoutMs),
      tester: makeRoleSnapshot("tester", params.timeoutMs),
      developer: makeRoleSnapshot("developer", params.timeoutMs),
      reviewer: makeRoleSnapshot("reviewer", params.timeoutMs),
    },
  };
}

export function canonicalSafetyPath(input: string): string {
  let current = path.resolve(input);
  const missingSuffix: string[] = [];
  for (let hops = 0; hops < 64; hops += 1) {
    if (existsSync(current)) {
      try {
        return path.join(realpathSync(current), ...missingSuffix);
      } catch {
        break;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missingSuffix.unshift(path.basename(current));
    current = parent;
  }
  return path.resolve(input);
}

export function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function parsePersistedV02CFaults(value: unknown): V02CFaults | null {
  if (!isRecord(value)) return null;
  const result: {
    ambiguityAt?: "design" | "test_plan" | "develop" | "review";
    verifierTransientFailures?: number;
    environmentFailureKind?: "environment_error" | "permission_denied" | "tool_missing";
    stageDurationsMs?: Partial<Record<"design" | "test_plan" | "develop" | "verify" | "review", number>>;
    roleDelaysMs?: Partial<Record<"design" | "test_plan" | "develop" | "review", number>>;
    stageTelemetry?: Partial<Record<"design" | "test_plan" | "develop" | "review", V02CStageTelemetryOverride>>;
    simulatedHumanWaitMs?: number;
    unconfirmedTimeout?: boolean;
    developerReplayFault?: "cancelled_confirmed" | "cancelled_unconfirmed" | "failed" | "unconfirmed_exit";
    verifierCancellationFault?: "cancelled_confirmed" | "cancelled_unconfirmed";
    verifierWorkDelayMs?: number;
  } = {};
  if (value["ambiguityAt"] !== undefined) {
    if (
      value["ambiguityAt"] !== "design" &&
      value["ambiguityAt"] !== "test_plan" &&
      value["ambiguityAt"] !== "develop" &&
      value["ambiguityAt"] !== "review"
    ) {
      return null;
    }
    result.ambiguityAt = value["ambiguityAt"];
  }
  if (value["verifierTransientFailures"] !== undefined) {
    const count = value["verifierTransientFailures"];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
    result.verifierTransientFailures = count;
  }
  if (value["environmentFailureKind"] !== undefined) {
    const kind = value["environmentFailureKind"];
    if (kind !== "environment_error" && kind !== "permission_denied" && kind !== "tool_missing") return null;
    result.environmentFailureKind = kind;
  }
  if (value["stageDurationsMs"] !== undefined) {
    const rawDurations = value["stageDurationsMs"];
    if (!isRecord(rawDurations)) return null;
    const allowedStages = ["design", "test_plan", "develop", "verify", "review"] as const;
    const durations: Partial<Record<(typeof allowedStages)[number], number>> = {};
    for (const stage of allowedStages) {
      const raw = rawDurations[stage];
      if (raw === undefined) continue;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
      durations[stage] = raw;
    }
    if (Object.keys(rawDurations).some((key) => !(allowedStages as readonly string[]).includes(key))) {
      return null;
    }
    result.stageDurationsMs = durations;
  }
  if (value["simulatedHumanWaitMs"] !== undefined) {
    const wait = value["simulatedHumanWaitMs"];
    if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) return null;
    result.simulatedHumanWaitMs = wait;
  }
  if (value["roleDelaysMs"] !== undefined) {
    const rawDelays = value["roleDelaysMs"];
    if (!isRecord(rawDelays)) return null;
    const allowedRoles = ["design", "test_plan", "develop", "review"] as const;
    const delays: Partial<Record<(typeof allowedRoles)[number], number>> = {};
    for (const role of allowedRoles) {
      const raw = rawDelays[role];
      if (raw === undefined) continue;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
      delays[role] = raw;
    }
    if (Object.keys(rawDelays).some((key) => !(allowedRoles as readonly string[]).includes(key))) {
      return null;
    }
    result.roleDelaysMs = delays;
  }
  if (value["unconfirmedTimeout"] !== undefined) {
    if (typeof value["unconfirmedTimeout"] !== "boolean") return null;
    result.unconfirmedTimeout = value["unconfirmedTimeout"];
  }
  if (value["developerReplayFault"] !== undefined) {
    const fault = value["developerReplayFault"];
    if (fault !== "cancelled_confirmed" && fault !== "cancelled_unconfirmed" && fault !== "failed" && fault !== "unconfirmed_exit") return null;
    result.developerReplayFault = fault;
  }
  if (value["verifierCancellationFault"] !== undefined) {
    const fault = value["verifierCancellationFault"];
    if (fault !== "cancelled_confirmed" && fault !== "cancelled_unconfirmed") return null;
    result.verifierCancellationFault = fault;
  }
  if (value["verifierWorkDelayMs"] !== undefined) {
    const delay = value["verifierWorkDelayMs"];
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) return null;
    result.verifierWorkDelayMs = delay;
  }
  if (value["stageTelemetry"] !== undefined) {
    const rawTelemetry = value["stageTelemetry"];
    if (!isRecord(rawTelemetry)) return null;
    const allowedStages = ["design", "test_plan", "develop", "review"] as const;
    if (Object.keys(rawTelemetry).some((key) => !(allowedStages as readonly string[]).includes(key))) {
      return null;
    }
    const parsed: Partial<Record<(typeof allowedStages)[number], V02CStageTelemetryOverride>> = {};
    for (const stage of allowedStages) {
      const item = rawTelemetry[stage];
      if (item === undefined) continue;
      if (!isRecord(item)) return null;
      parsed[stage] = item as V02CStageTelemetryOverride;
    }
    result.stageTelemetry = parsed;
  }
  return result;
}

export function toAttemptTelemetry(override: V02CStageTelemetryOverride | undefined): V02CAttemptTelemetry | undefined {
  if (override === undefined) return undefined;
  return {
    ...(override.requestedModel !== undefined ? { requestedModel: override.requestedModel } : {}),
    ...(override.returnedModel !== undefined ? { returnedModel: override.returnedModel } : {}),
    ...(override.verifiedUpstreamModel !== undefined ? { verifiedUpstreamModel: override.verifiedUpstreamModel } : {}),
    ...(override.modelVerificationStatus !== undefined ? { modelVerificationStatus: override.modelVerificationStatus } : {}),
    ...(override.cliLaunches !== undefined ? { cliLaunchCount: override.cliLaunches } : {}),
    ...(override.modelApiRequests !== undefined ? { modelApiRequests: override.modelApiRequests } : {}),
    ...(override.inputTokens !== undefined ? { inputTokens: override.inputTokens } : {}),
    ...(override.outputTokens !== undefined ? { outputTokens: override.outputTokens } : {}),
    ...(override.cacheReadTokens !== undefined ? { cacheReadTokens: override.cacheReadTokens } : {}),
    ...(override.cacheCreationTokens !== undefined ? { cacheCreationTokens: override.cacheCreationTokens } : {}),
    ...(override.totalTokens !== undefined ? { totalTokens: override.totalTokens } : {}),
    ...(override.usageSource !== undefined ? { usageSource: override.usageSource } : {}),
    ...(override.billingMode !== undefined ? { billingMode: override.billingMode } : {}),
    ...(override.costSource !== undefined ? { costSource: override.costSource } : {}),
    ...(override.settledCostUsd !== undefined ? { costUsd: override.settledCostUsd } : {}),
  };
}
