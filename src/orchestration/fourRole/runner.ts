import { computeBufferSha256, makeId, ownsWorkspaceLease } from "../taskPrimitives.js";
import {
  buildV02CConfigSnapshot, canonicalSafetyPath, isPathWithin, parsePersistedV02CFaults,
  toAttemptTelemetry,
} from "./runConfig.js";
import { V02CRunCancelled, assertSupervisedAuthorization, type StageContext } from "./stageContext.js";
import { finishRun } from "./finalizeReport.js";
import { designStage } from "./designStage.js";
import { planStage } from "./planStage.js";
import { developStage } from "./developStage.js";
import { verifyStage } from "./verifyStage.js";
import { reviewStage } from "./reviewStage.js";
import { createStageBudget, type FinalReportInput } from "../stageBudget.js";
import { isDeepStrictEqual } from "node:util";
import { prepareRoles, RoleFailure } from "../../roles/executor.js";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { rejectRealRepositoryPath } from "../../scenarios/fixture.js";
import { sanitizeThrownError, toRelativeEvidencePath } from "../../security/redaction.js";
import { getDefaultEvidenceBaseDir } from "../runner.js";
import { getDefaultStateDbPath, InvalidUsageRowError, SqliteStateStore } from "../../storage/stateStore.js";
import type { CandidateRecord, ExecutionAttemptRecord, ExecutionNodeRecord } from "../../storage/stateTypes.js";
import { DEFAULT_WORKSPACE_KEY, matchesWorkbenchExecutionProfile } from "../taskOrchestrator.js";
import {
  computeDeliveryRecordsBaselineRef, validateV02BFixedRequirement, V02B_DEFAULT_RAW_REQUIREMENT,
} from "../sealedPlan/fixture.js";
import {
  parseStoredRoleLaunchLimits, resolveV02CBudgetPolicy, resolveV02CScenarioProfile,
  resolveV02CLimits,
} from "./policies.js";
import { auditUsageHistory, budgetPolicySnapshotMatches } from "../v02cRecovery.js";
import {
  BudgetLedgerMismatchError, BudgetPolicyUnavailableError, V02COrchestrator,
  type V02CAttemptTelemetry, type V02CDecisionPauseAction,
} from "./orchestrator.js";
import { readV02CReport } from "./report.js";
import { V02C_SCENARIOS } from "./types.js";
import type {
    BudgetPolicyConfig,
    SupervisedRepositoryRoleSnapshot, V02CClock, V02CFaults, V02CLimits,
    V02CResolvedDecisionConclusion,
    V02CRunOptions,
    V02CRunResult,
    V02CScenario
} from "./types.js";
import {
  AGENT_ROLES, isIndependencePolicy, isRecord, type AgentRole, type IndependencePolicy,
  type RoleParticipantSummary,
} from "../../types.js";
import { parseIsolatedProjectConfig, type V03CIsolatedProjectConfig } from "../../workspace/isolatedWorkspace.js";
import {
  parseProjectProfileBinding, type ProjectProfileTaskBinding,
} from "../../verification/projectProfileVerifier.js";
import { isolatedScenario } from "../../scenarios/isolated.js";
export {
  buildV02CConfigSnapshot,
} from "./runConfig.js";

const stages = {
  design: designStage,
  test_plan: planStage,
  develop: developStage,
  verify: verifyStage,
  review: reviewStage,
};

export interface V02CManualClock extends V02CClock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function createManualV02CClock(startMs: number = Date.now()): V02CManualClock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += Math.max(0, Math.floor(ms));
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

const SYSTEM_CLOCK: V02CClock = { now: () => Date.now() };

const NODE_PRIORITY: Readonly<Record<ExecutionNodeRecord["nodeType"], number>> = {
  design: 0,
  test_plan: 1,
  develop: 2,
  verify: 3,
  review: 4,
};

function pickNextReadyNode(
  nodes: readonly ExecutionNodeRecord[],
  requirementVersion: number,
): ExecutionNodeRecord | undefined {
  return nodes
    .filter((node) => node.requirementVersion === requirementVersion && node.status === "ready")
    .sort((a, b) => {
      const p = (NODE_PRIORITY[a.nodeType] ?? 99) - (NODE_PRIORITY[b.nodeType] ?? 99);
      return p !== 0 ? p : a.createdAt.localeCompare(b.createdAt);
    })[0];
}

export async function runV02CFourRoleTask(options: V02CRunOptions = {}): Promise<V02CRunResult> {
  return runV02CInternal(options);
}

export async function resumeV02CFourRoleTask(options: V02CRunOptions): Promise<V02CRunResult> {
  return runV02CInternal({ ...options, resumeOnly: true });
}

async function runV02CInternal(options: V02CRunOptions): Promise<V02CRunResult> {
  const clockProfile =
    options.clock === undefined
      ? resolveV02CScenarioProfile({
          scenario: options.scenario ?? "normal",
          ...(options.limits !== undefined ? { limits: options.limits } : {}),
          ...(options.faults !== undefined ? { faults: options.faults } : {}),
        })
      : null;
  const syntheticClock =
    options.clock === undefined &&
    clockProfile !== null &&
    clockProfile.ok &&
    clockProfile.faults.stageDurationsMs !== undefined;
  const clock: V02CClock = options.clock ?? (syntheticClock ? createManualV02CClock(Date.now()) : SYSTEM_CLOCK);
  const startedAtMs = clock.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const collabId = makeId("v02c", startedAtMs);
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const stateDbPath = path.resolve(options.stateDbPath ?? getDefaultStateDbPath(evidenceBaseDir));

  const supervisedRun = options.supervisedRun;
  if (supervisedRun !== undefined) {
    if (options.projectProfileRun !== undefined || options.external !== undefined) {
      throw new Error("supervisedRun cannot be combined with projectProfileRun or external options.");
    }
    if (supervisedRun.hostAuthorized !== true) {
      throw new Error("supervisedRun requires explicit trusted-host authorization.");
    }
    if (supervisedRun.sourceMode === "real_cli") {
      if (supervisedRun.external === undefined || supervisedRun.external.testHooks !== undefined || supervisedRun.roleProvider !== undefined) {
        throw new Error("supervisedRun real_cli requires real external profiles without fake_cli hooks or roleProvider.");
      }
    } else if (supervisedRun.roleProvider === undefined && supervisedRun.external?.testHooks === undefined) {
      throw new Error("supervisedRun fake_cli requires either roleProvider or external.testHooks.");
    }
  }
  const effectiveExternal = supervisedRun?.external ?? options.external;
  const supervisedRoleProvider = supervisedRun?.sourceMode === "fake_cli" ? supervisedRun.roleProvider : undefined;
  const activeProfileRoleProvider = options.projectProfileRun?.roleProvider ?? supervisedRoleProvider;

  const mode = supervisedRun ? supervisedRun.sourceMode : !options.external ? "mock" : options.external.testHooks ? "fake_cli" : "real_cli";
  const source = { executionMode: mode, simulated: mode !== "real_cli" } as const;
  if (options.roleMaxLaunches !== undefined && parseStoredRoleLaunchLimits(options.roleMaxLaunches) === null) {
    throw new Error("roleMaxLaunches must specify only known roles with integer limits from 1 to 4.");
  }
  if (options.external && (options.clock || options.faults || options.scenario || options.repoPath))
    throw new Error("External execution rejects scenarios, injected faults, clocks and repository paths.");
  if (options.resumeOnly === true) {
    const requestedTaskId = options.taskId?.trim() ?? "";
    if (!requestedTaskId) throw new Error("Task resume requires a non-empty taskId.");
    if (!existsSync(stateDbPath)) {
      throw new Error(`Task not found: ${requestedTaskId} (state DB does not exist at ${stateDbPath}).`);
    }
    const probe = new SqliteStateStore({ dbPath: stateDbPath });
    try {
      if (probe.getTask(requestedTaskId) === null) throw new Error(`Task not found: ${requestedTaskId}`);
    } finally {
      probe.close();
    }
  }

  if (options.resumeOnly !== true) await mkdir(evidenceBaseDir, { recursive: true });
  const store = new SqliteStateStore({ dbPath: stateDbPath });
  const executorBudgetCapability = {
    hardCapEnforced: false,
    verified: false,
    source: supervisedRoleProvider ? "supervised_fake_cli_standin" : effectiveExternal ? "external_cli_adapters" : "offline_mock_runner",
    executorKind: mode,
    note: "Offline mock and external CLI adapters do not enforce a verified provider hard monetary cap.",
  } as const;
  let workspaceLeaseToken: string | null = options.preAcquiredWorkspaceLeaseToken ?? null;
  const runContext = {
    now: () => clock.now(),
    writerToken: () => workspaceLeaseToken,
    executorBudgetCapability,
    ...(options.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: options.feishuDispatchPolicy } : {}),
  };
  let orchestrator = new V02COrchestrator(store, evidenceBaseDir, runContext);
  let activeTaskId = options.taskId ?? `task-v02c-${collabId.slice("v02c-".length)}`;
  let reportEvidenceBaseDir = evidenceBaseDir;
  let effectiveWorkspaceKey = options.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
  let effectiveTimeoutMs = options.timeoutMs ?? 15_000;
  let effectiveTempWorkspaceParent =
    options.tempWorkspaceParent === undefined ? undefined : path.resolve(options.tempWorkspaceParent);
  let effectiveTempWorkspaceRoot: string | undefined;
  let effectiveIndependencePolicy: IndependencePolicy =
    options.scenario === "strict_independence"
      ? "strict_cross_model"
      : (options.independencePolicy ?? "independent_session");
  let effectiveScenario: V02CScenario = options.scenario ?? "normal";
  let effectiveFaults: V02CFaults = options.faults ?? {};
  let isolatedProjectConfig: V03CIsolatedProjectConfig | null = null;
  let projectProfileBinding: ProjectProfileTaskBinding | null = null;
  if (options.external) effectiveIndependencePolicy = options.independencePolicy ?? "strict_cross_model";
  let runtime: Awaited<ReturnType<typeof prepareRoles>> | undefined;
  let taskPersisted = false;
  let resumed = false;
  let unconfirmedExitOccurred = false;
  let pendingUnconfirmedVerifierReason: string | null = null;
  let stagesExecuted = 0;
  const executionAbort = new AbortController();
  const onCallerAbort = (): void => {
    if (!executionAbort.signal.aborted) executionAbort.abort(options.signal?.reason ?? new Error("Cancelled by caller."));
  };
  if (options.signal?.aborted) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const cancelPollTimer = setInterval(() => {
    if (!taskPersisted || executionAbort.signal.aborted) return;
    try {
      const latest = store.getTask(activeTaskId);
      if (latest !== null && (latest.status === "cancelling" || latest.status === "cancelled")) {
        executionAbort.abort(new Error(latest.statusReason ?? "Task cancellation requested via state store."));
      }
    } catch {
      // Ignore transient SQLite contention during cancellation observation.
    }
  }, 20);
  cancelPollTimer.unref();

  const assertBudgetIntegrity = (): void => {
    const current = store.getTask(activeTaskId);
    if (!current || !auditUsageHistory(orchestrator, current).valid) throw new BudgetLedgerMismatchError();
  };

  const finalizeReport = (params: FinalReportInput) => finishRun({
    clock, taskPersisted, store, activeTaskId, orchestrator, reportEvidenceBaseDir, options,
    assertBudgetIntegrity, workspaceLeaseToken, stateDbPath, resumed, supervisedRun, mode, collabId,
    source, effectiveScenario, startedAt, startedAtMs, effectiveIndependencePolicy,
    effectiveWorkspaceKey,
  }, params);

  const finalizeCancellation = async (reason: string): Promise<V02CRunResult> => {
    const cancellation = orchestrator.cancelTask(activeTaskId, reason, workspaceLeaseToken);
    if (cancellation.cancelled && cancellation.cancellationState === "cancelled") {
      return await finalizeReport({
        status: "cancelled",
        deliveryEligible: false,
        failureCode: "cancelled",
        stopReason: "cancellation_confirmed",
        orchestratorDecision: `Cancellation confirmed; no further role, verifier, evidence commit, or authorization may proceed. ${reason}`,
        writeReport: true,
      });
    }
    if (cancellation.cancellationState === "cancelling") {
      return await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "cancelling",
        stopReason: "cancellation_pending_exit_confirmation",
        orchestratorDecision: `Cancellation requested, but the active writer has not yet confirmed exit. ${cancellation.reason}`,
        writeReport: true,
        preserveTaskReportPointer: true,
      });
    }
    if (cancellation.cancellationState === "needs_inspection") {
      unconfirmedExitOccurred = true;
      return await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "writer_blocked_unconfirmed_exit",
        stopReason: "cancellation_unconfirmed_exit",
        orchestratorDecision: `Cancellation could not confirm exit; task requires inspection and lease remains blocked. ${cancellation.reason}`,
        writeReport: true,
        preserveTaskReportPointer: true,
      });
    }
    return await finalizeReport({
      status: "cancelled",
      deliveryEligible: false,
      failureCode: "cancelled",
      stopReason: "cancellation_confirmed",
      orchestratorDecision: `Cancellation confirmed: ${reason}`,
      writeReport: true,
    });
  };

  try {
    const existing = options.taskId !== undefined ? store.getTask(options.taskId) : null;
    if (options.resumeOnly === true && existing === null) {
      throw new Error(`Task not found: ${options.taskId ?? ""}`);
    }
    if (existing && (existing.configSnapshot["sourceMode"] ?? "mock") !== mode)
      throw new Error("Execution mode mismatch: provide all four original role profiles and renew authorization.");
    if (existing?.workflowMode === "four_role_v02c") {
      const frozen = store.getV02CTaskPolicy(existing.taskId);
      if (!frozen || (options.budgetPolicy !== undefined && (options.budgetPolicy.countAndTimeLimitsAccepted === false ||
          !budgetPolicySnapshotMatches(options.budgetPolicy, frozen)))) {
        resumed = true;
        taskPersisted = true;
        reportEvidenceBaseDir = path.resolve(existing.evidenceDir);
        orchestrator = new V02COrchestrator(store, reportEvidenceBaseDir, runContext);
        return await finalizeReport({
          status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch",
          stopReason: "Resume budget conflicts with the frozen task policy.",
          orchestratorDecision: "Resume rejected before role preflight or dispatch.",
          writeReport: true, preserveTaskReportPointer: true,
        });
      }
    }
    let resolvedBudgetPolicy: BudgetPolicyConfig | undefined;
    if (!existing && (options.external || options.budgetPolicy !== undefined)) {
      const budgetPolicyRes = resolveV02CBudgetPolicy(options.budgetPolicy, executorBudgetCapability);
      if (!budgetPolicyRes.ok) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: budgetPolicyRes.failureCode,
          stopReason: budgetPolicyRes.reason,
          orchestratorDecision: "Blocked by V04-C budget guardrail before task creation.",
          writeReport: true,
        });
      }
      resolvedBudgetPolicy = budgetPolicyRes.policy;
    }
    if (supervisedRun && !supervisedRun.isAuthorized()) {
      return await finalizeReport({ status: "blocked", deliveryEligible: false,
        failureCode: "supervised_delivery_authorization_revoked", stopReason: "受控执行授权已撤销",
        orchestratorDecision: "Authorization revoked before preflight.", writeReport: false });
    }
    if (effectiveExternal) {
      const saved = existing?.configSnapshot["independencePolicy"];
      if (saved === "strict_cross_model" || saved === "independent_session") {
        if (options.independencePolicy && saved !== options.independencePolicy) throw new Error("Policy mismatch");
        effectiveIndependencePolicy = saved;
      }
      if (existing && !options.resumeOnly && supervisedRun === undefined) throw new Error("Use task resume to continue an external task.");
      const externalWithProject =
        supervisedRun !== undefined
          ? {
              ...effectiveExternal,
              projectContext: {
                rootPath: supervisedRun.binding.rootPath,
                constraints: supervisedRun.binding.constraints,
                baselineSha: supervisedRun.binding.baselineSha,
                allowedPaths: supervisedRun.binding.allowedPaths,
                forbiddenPaths: supervisedRun.binding.forbiddenPaths,
                protectedPaths: supervisedRun.binding.protectedPaths,
              },
            }
          : effectiveExternal;
      try {
        runtime = await prepareRoles(externalWithProject, effectiveIndependencePolicy, evidenceBaseDir, executionAbort.signal);
      } catch (err) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "preflight_failed",
          stopReason: sanitizeThrownError(err).message, orchestratorDecision: "External role preflight rejected.", writeReport: false });
      }
      const expectedBaseline = supervisedRun !== undefined ? supervisedRun.binding.baselineSha : computeDeliveryRecordsBaselineRef();
      if (existing && (!isDeepStrictEqual(existing.configSnapshot["roles"], runtime.snapshot) ||
          existing.baselineRef !== expectedBaseline || existing.configSnapshot["simulated"] !== source.simulated))
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch",
          stopReason: "Frozen role profile, executable, route or fixture changed.", orchestratorDecision: "Resume rejected.", writeReport: false });
    }
    if (existing !== null) {
      resumed = true;
      taskPersisted = true;
      activeTaskId = existing.taskId;
      reportEvidenceBaseDir = path.resolve(existing.evidenceDir);
      orchestrator = new V02COrchestrator(store, reportEvidenceBaseDir, runContext);
      if (existing.workflowMode !== "four_role_v02c") {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "preflight_failed",
          stopReason: `Task workflowMode=${existing.workflowMode}, expected four_role_v02c.`,
          orchestratorDecision: "Resume configuration rejected before dispatch.",
          writeReport: false,
        });
      }
      const rawV02c = existing.configSnapshot["v02c"];
      if (!isRecord(rawV02c)) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "config_snapshot_mismatch",
          stopReason: "Persisted task lacks v02c scenario/limit snapshot.",
          orchestratorDecision: "Resume configuration rejected before dispatch.",
          writeReport: false,
        });
      }
      const persistedScenario = rawV02c["scenario"];
      if (
        typeof persistedScenario !== "string" ||
        !(V02C_SCENARIOS as readonly string[]).includes(persistedScenario)
      ) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch", stopReason: "Persisted scenario is invalid.", orchestratorDecision: "Resume rejected.", writeReport: false });
      }
      effectiveScenario = persistedScenario as V02CScenario;
      const resumeConfigConflict = async (reason: string): Promise<V02CRunResult> =>
        finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "config_snapshot_mismatch",
          stopReason: reason,
          orchestratorDecision: "Resume configuration rejected before any role, verifier, quota deduction, or state transition.",
          writeReport: true,
          preserveTaskReportPointer: true,
        });
      if (!matchesWorkbenchExecutionProfile(store, existing)) {
        return await resumeConfigConflict("Execution profile no longer matches the frozen task creation record.");
      }
      if (existing.configSnapshot["v03cPractice"] !== undefined) {
        isolatedProjectConfig = parseIsolatedProjectConfig(existing.configSnapshot);
        if (isolatedProjectConfig === null || existing.baselineRef !== isolatedProjectConfig.headSha) {
          return await resumeConfigConflict("Persisted isolated project practice binding is malformed or baselineRef mismatches headSha.");
        }
      }
      if (existing.configSnapshot["supervisedHostAuth"] !== undefined) {
        if (supervisedRun === undefined || supervisedRun.hostAuthorized !== true) {
          return await resumeConfigConflict("Supervised delivery resume requires active trusted-host authorization and supervisedRun.");
        }
        if (
          existing.configSnapshot["sourceMode"] !== supervisedRun.sourceMode ||
          existing.configSnapshot["simulated"] !== (supervisedRun.sourceMode !== "real_cli")
        ) {
          return await resumeConfigConflict("Supervised delivery resume sourceMode does not match persisted task snapshot.");
        }
        projectProfileBinding = parseProjectProfileBinding(existing.configSnapshot);
        const requestedProfile = parseProjectProfileBinding({ projectProfile: supervisedRun.binding });
        const expectedRoles = runtime ? runtime.snapshot : supervisedRun.roles;
        if (
          projectProfileBinding === null ||
          existing.baselineRef !== projectProfileBinding.baselineSha ||
          JSON.stringify(requestedProfile) !== JSON.stringify(projectProfileBinding) ||
          !isDeepStrictEqual(existing.configSnapshot["roles"], expectedRoles)
        ) {
          return await resumeConfigConflict("Cannot resume supervised delivery task with a missing, malformed, or changed project profile or role snapshot.");
        }
      } else if (existing.configSnapshot["projectProfile"] !== undefined) {
        if (typeof options.projectProfileRun?.roleProvider.review !== "function") {
          return await resumeConfigConflict("Project-profile resume requires the offline Reviewer.");
        }
        projectProfileBinding = parseProjectProfileBinding(existing.configSnapshot);
        const requestedProfile = parseProjectProfileBinding({ projectProfile: options.projectProfileRun.binding });
        if (projectProfileBinding === null || existing.baselineRef !== projectProfileBinding.baselineSha ||
            JSON.stringify(requestedProfile) !== JSON.stringify(projectProfileBinding)) {
          return await resumeConfigConflict("Cannot resume with a missing, malformed or changed project profile.");
        }
      }
      const shouldCheckEvidenceDir =
        options.evidenceBaseDirExplicit === true ||
        (options.evidenceBaseDirExplicit === undefined && options.evidenceBaseDir !== undefined);
      if (shouldCheckEvidenceDir && path.resolve(existing.evidenceDir) !== path.resolve(evidenceBaseDir)) {
        return await resumeConfigConflict(
          `Resume evidenceDir (${path.resolve(evidenceBaseDir)}) conflicts with persisted task evidenceDir (${path.resolve(existing.evidenceDir)}).`,
        );
      }
      if (
        options.workspaceKey !== undefined &&
        (options.workspaceKeyExplicit === true || options.workspaceKey !== DEFAULT_WORKSPACE_KEY) &&
        options.workspaceKey !== existing.workspaceKey
      ) {
        return await resumeConfigConflict(
          `Resume workspaceKey (${options.workspaceKey}) conflicts with persisted task workspaceKey (${existing.workspaceKey}).`,
        );
      }
      const persistedIndependenceCandidate = existing.configSnapshot["independencePolicy"];
      const persistedIndependencePolicy = isIndependencePolicy(persistedIndependenceCandidate)
        ? persistedIndependenceCandidate
        : null;
      if (persistedIndependencePolicy === null) {
        return await resumeConfigConflict("Persisted task has no valid independencePolicy snapshot.");
      }
      if (
        options.independencePolicy !== undefined &&
        options.independencePolicy !== persistedIndependencePolicy
      ) {
        return await resumeConfigConflict(
          `Resume independencePolicy (${options.independencePolicy}) conflicts with persisted task independencePolicy (${persistedIndependencePolicy}); resume may not silently upgrade or downgrade policy.`,
        );
      }
      const persistedTimeout = existing.configSnapshot["timeoutMs"];
      if (typeof persistedTimeout !== "number" || !Number.isFinite(persistedTimeout) || persistedTimeout <= 0) {
        return await resumeConfigConflict("Persisted task has no valid timeoutMs snapshot.");
      }
      if (options.timeoutMs !== undefined && options.timeoutMs !== persistedTimeout) {
        return await resumeConfigConflict(
          `Resume timeoutMs (${String(options.timeoutMs)}) conflicts with persisted task timeoutMs (${String(persistedTimeout)}).`,
        );
      }
      const persistedRequirement = store.getRequirementVersion(existing.taskId, existing.currentRequirementVersion);
      if (persistedRequirement === null) {
        return await resumeConfigConflict("Persisted current requirement version is missing.");
      }
      if (
        options.requirement !== undefined &&
        options.requirement.trim() !== persistedRequirement.rawRequirement.trim()
      ) {
        return await resumeConfigConflict(
          `Resume requirement conflicts with persisted task requirement v${String(existing.currentRequirementVersion)}; requirement changes require an explicit local decision.`,
        );
      }
      const policy = orchestrator.getPolicy(activeTaskId);
      const persistedLimits: V02CLimits = {
        maxStageMs: policy.maxStageMs,
        maxTaskMs: policy.maxTaskMs,
        maxReworkRounds: policy.maxReworkRounds,
        maxRoleStarts: policy.maxRoleStarts,
        maxSafeRetries: policy.maxSafeRetries,
        decisionTtlMs: policy.decisionTtlMs,
      };
      if (options.roleMaxLaunches !== undefined) {
        const frozen = orchestrator.getUsage(activeTaskId).roleLaunchLimits;
        const requested = options.roleMaxLaunches;
        if (AGENT_ROLES.some(role => requested[role] !== undefined && requested[role] !== frozen[role])) {
          return await resumeConfigConflict("Resume role launch limits conflict with the frozen task budget.");
        }
      }
      if (options.limits !== undefined) {
        const merged = resolveV02CLimits({ ...persistedLimits, ...options.limits });
        if (!merged.ok || JSON.stringify(merged.limits) !== JSON.stringify(persistedLimits)) {
          return await resumeConfigConflict("Resume limit overrides conflict with the persisted task policy; limits are frozen per task.");
        }
      }
      if (options.scenario !== undefined && options.scenario !== effectiveScenario) {
        return await resumeConfigConflict(`Resume scenario ${options.scenario} conflicts with persisted ${effectiveScenario}.`);
      }
      effectiveIndependencePolicy = persistedIndependencePolicy;
      effectiveTimeoutMs = persistedTimeout;
      const persistedWorkspaceParent = existing.configSnapshot["tempWorkspaceParent"];
      if (persistedWorkspaceParent !== undefined) {
        if (typeof persistedWorkspaceParent !== "string" || persistedWorkspaceParent.trim().length === 0) {
          return await resumeConfigConflict("Persisted tempWorkspaceParent is malformed.");
        }
        const resolvedWorkspaceParent = path.resolve(persistedWorkspaceParent);
        if (effectiveTempWorkspaceParent !== undefined && effectiveTempWorkspaceParent !== resolvedWorkspaceParent) {
          return await resumeConfigConflict("Resume tempWorkspaceParent conflicts with the persisted task workspace snapshot.");
        }
        effectiveTempWorkspaceParent = resolvedWorkspaceParent;
      }
      const persistedTempWorkspaceRoot = existing.configSnapshot["tempWorkspaceRoot"];
      if (persistedTempWorkspaceRoot !== undefined) {
        if (typeof persistedTempWorkspaceRoot !== "string" || persistedTempWorkspaceRoot.trim().length === 0) {
          return await resumeConfigConflict("Persisted tempWorkspaceRoot is malformed.");
        }
        effectiveTempWorkspaceRoot = path.resolve(persistedTempWorkspaceRoot);
      }
      effectiveWorkspaceKey = existing.workspaceKey;
      const persistedFaults = parsePersistedV02CFaults(rawV02c["faults"] ?? {});
      if (persistedFaults === null) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "config_snapshot_mismatch", stopReason: "Persisted V02-C fault profile is malformed.", orchestratorDecision: "Resume rejected before dispatch.", writeReport: false });
      }
      if (options.faults !== undefined && !isDeepStrictEqual(options.faults, persistedFaults)) {
        return await resumeConfigConflict("Resume faults conflict with the frozen task profile.");
      }
      effectiveFaults = persistedFaults;
      await mkdir(reportEvidenceBaseDir, { recursive: true });
    } else {
      if (options.projectProfileRun !== undefined) {
        if (typeof options.projectProfileRun.roleProvider.review !== "function") {
          return await finalizeReport({
            status: "blocked", deliveryEligible: false, failureCode: "preflight_failed",
            stopReason: "Project-profile tasks require an explicit offline Reviewer.",
            orchestratorDecision: "Blocked before task creation.", writeReport: false,
          });
        }
        if (options.external !== undefined) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "projectProfileRun uses honest offline mock role stand-ins and cannot be combined with external real_cli options.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        const validatedProfile = parseProjectProfileBinding({ projectProfile: options.projectProfileRun.binding });
        if (validatedProfile === null) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "projectProfileRun binding is malformed or missing a 40-char frozen baselineSha.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        const wb = options.projectProfileRun.workbenchBinding;
        if (wb !== undefined) {
          const wbInner = isRecord(wb["v03b1"]) ? wb["v03b1"] : wb;
          const wbAuth = isRecord(wbInner["authorization"]) ? wbInner["authorization"] : null;
          const wbExecMode = wbInner["executionMode"];
          if (wbAuth?.["realDelivery"] === true || wbExecMode === "supervised_delivery") {
            return await finalizeReport({
              status: "blocked",
              deliveryEligible: false,
              failureCode: "preflight_failed",
              stopReason: "Offline project-profile role stand-ins must never claim realDelivery=true or supervised_delivery.",
              orchestratorDecision: "Blocked before task creation.",
              writeReport: false,
            });
          }
        }
        if (typeof options.requirement !== "string" || options.requirement.trim().length === 0) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "projectProfileRun requires a non-empty requirement.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        projectProfileBinding = validatedProfile;
      } else if (supervisedRun !== undefined) {
        if (supervisedRun.hostAuthorized !== true) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun requires active trusted-host authorization.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        if (supervisedRoleProvider !== undefined && typeof supervisedRoleProvider.review !== "function") {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun roleProvider requires an explicit Reviewer.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        const validatedProfile = parseProjectProfileBinding({ projectProfile: supervisedRun.binding });
        if (validatedProfile === null) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun binding is malformed or missing a 40-char frozen baselineSha.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        if (typeof options.requirement !== "string" || options.requirement.trim().length === 0) {
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "preflight_failed",
            stopReason: "supervisedRun requires a non-empty requirement.",
            orchestratorDecision: "Blocked before task creation.",
            writeReport: false,
          });
        }
        projectProfileBinding = validatedProfile;
      } else {
        const fixed = validateV02BFixedRequirement(options.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT);
        if (!fixed.ok) {
          return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "preflight_failed", stopReason: fixed.reason, orchestratorDecision: "Blocked before task creation.", writeReport: false });
        }
        try {
          rejectRealRepositoryPath(options.repoPath);
        } catch (repoErr: unknown) {
          const msg = sanitizeThrownError(repoErr).message;
          return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "real_repo_rejected", stopReason: msg, orchestratorDecision: "Blocked before task creation.", writeReport: false });
        }
      }
      const profileRes = resolveV02CScenarioProfile({
        scenario: effectiveScenario,
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.faults !== undefined ? { faults: options.faults } : {}),
      });
      if (!profileRes.ok) {
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "preflight_failed", stopReason: profileRes.reason, orchestratorDecision: "Invalid V02-C scenario/limit profile.", writeReport: true });
      }
      effectiveFaults = profileRes.faults;
      const baselineRef = projectProfileBinding !== null ? projectProfileBinding.baselineSha : computeDeliveryRecordsBaselineRef();
      const baseConfigSnapshot = buildV02CConfigSnapshot({
        customTaskId: options.taskId !== undefined,
        workspaceKey: effectiveWorkspaceKey,
        evidenceDir: evidenceBaseDir,
        independencePolicy: effectiveIndependencePolicy,
        timeoutMs: effectiveTimeoutMs,
        baselineRef,
        scenario: effectiveScenario,
        limits: profileRes.limits,
        ...(resolvedBudgetPolicy !== undefined ? { budgetPolicy: resolvedBudgetPolicy } : {}),
        ...(options.roleMaxLaunches !== undefined ? { roleMaxLaunches: options.roleMaxLaunches } : {}),
        ...(effectiveTempWorkspaceParent !== undefined ? { tempWorkspaceParent: effectiveTempWorkspaceParent } : {}),
        ...(effectiveTempWorkspaceParent !== undefined ? { tempWorkspaceRoot: path.resolve(os.tmpdir()) } : {}),
        faults: effectiveFaults,
      });
      const configSnapshot: Readonly<Record<string, unknown>> =
        supervisedRun !== undefined && projectProfileBinding !== null
          ? {
              ...baseConfigSnapshot,
              fixtureKind: "supervised_repository_workspace",
              sourceMode: mode,
              simulated: source.simulated,
              roles: runtime ? runtime.snapshot : supervisedRun.roles,
              projectProfile: projectProfileBinding,
              supervisedHostAuth: supervisedRun.supervisedHostAuth,
              ...(supervisedRun.workbenchBinding !== undefined
                ? isRecord(supervisedRun.workbenchBinding["v03b1"])
                  ? {
                      v03b1: supervisedRun.workbenchBinding["v03b1"],
                      ...(typeof supervisedRun.workbenchBinding["v03b1BindingDigest"] === "string"
                        ? { v03b1BindingDigest: supervisedRun.workbenchBinding["v03b1BindingDigest"] }
                        : {}),
                    }
                  : { workbench: supervisedRun.workbenchBinding }
                : {}),
            }
          : projectProfileBinding !== null
            ? {
                ...baseConfigSnapshot,
                fixtureKind: "project_profile_offline_drill",
                sourceMode: "mock",
                simulated: true,
                projectProfile: projectProfileBinding,
                ...(options.projectProfileRun?.workbenchBinding !== undefined
                  ? isRecord(options.projectProfileRun.workbenchBinding["v03b1"])
                    ? {
                        v03b1: options.projectProfileRun.workbenchBinding["v03b1"],
                        ...(typeof options.projectProfileRun.workbenchBinding["v03b1BindingDigest"] === "string"
                          ? { v03b1BindingDigest: options.projectProfileRun.workbenchBinding["v03b1BindingDigest"] }
                          : {}),
                      }
                    : { workbench: options.projectProfileRun.workbenchBinding }
                  : {}),
              }
            : runtime
              ? { ...baseConfigSnapshot, sourceMode: mode, simulated: source.simulated, roles: runtime.snapshot }
              : baseConfigSnapshot;
      const created = orchestrator.createTask({
        taskId: activeTaskId,
        workspaceKey: effectiveWorkspaceKey,
        baselineRef,
        rawRequirement: options.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT,
        configSnapshot,
        evidenceDir: evidenceBaseDir,
        limits: profileRes.limits,
        ...(resolvedBudgetPolicy !== undefined ? { budgetPolicy: resolvedBudgetPolicy } : {}),
      });
      activeTaskId = created.task.taskId;
      taskPersisted = true;
    }

    if (executionAbort.signal.aborted) {
      return await finalizeCancellation(
        executionAbort.signal.reason instanceof Error
          ? executionAbort.signal.reason.message
          : "Cancellation requested before dispatch.",
      );
    }

    if (resumed) {
      try {
        rejectRealRepositoryPath(options.repoPath);
      } catch (repoErr: unknown) {
        const msg = sanitizeThrownError(repoErr).message;
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "real_repo_rejected",
          stopReason: msg,
          orchestratorDecision: "Resume rejected real repository path before dispatch.",
          writeReport: true,
          preserveTaskReportPointer: true,
        });
      }
      const existingAfterValidation = store.getTask(activeTaskId);
      if (existingAfterValidation?.status === "cancelled") {
        const cancellationReports = store
          .listEvidences(activeTaskId)
          .filter(
            (evidence) =>
              evidence.valid &&
              evidence.evidenceType === "collab_report" &&
              evidence.summary["status"] === "cancelled" &&
              evidence.summary["failureCode"] === "cancelled",
          )
          .sort(
            (left, right) =>
              right.createdAt.localeCompare(left.createdAt) ||
              right.evidenceId.localeCompare(left.evidenceId),
          );
        for (const evidence of cancellationReports) {
          try {
            const reusable = await readV02CReport(
              evidence.filePath,
              reportEvidenceBaseDir,
              evidence.contentSha256,
            );
            if (
              reusable.taskId === activeTaskId &&
              reusable.status === "cancelled" &&
              reusable.taskStatus === "cancelled" &&
              reusable.failureCode === "cancelled" &&
              reusable.deliveryEligible === false &&
              reusable.finalAuthorization?.authorized !== true &&
              reusable.collabId === evidence.summary["collabId"] &&
              reusable.reportPath === evidence.filePath
            ) {
              return {
                taskId: activeTaskId,
                stateDbPath,
                evidenceDir: reportEvidenceBaseDir,
                paused: false,
                waitingForDecision: false,
                resumed: true,
                report: reusable,
                detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
              };
            }
          } catch {
            // Missing/invalid cancellation evidence is ignored and never treated as authorization.
          }
        }
      }
      // Cancelled tasks may only reuse the ledger-bound reports checked above.
      const terminalStatuses: readonly string[] = [
        "ready_for_delivery",
        "completed",
        "blocked",
        "failed",
      ];
      if (
        existingAfterValidation !== null &&
        existingAfterValidation.collabId !== null &&
        terminalStatuses.includes(existingAfterValidation.status)
      ) {
        try {
          const existingReport = await readV02CReport(
            existingAfterValidation.collabId,
            reportEvidenceBaseDir,
          );
          const expectedReportPath = toRelativeEvidencePath(
            existingAfterValidation.collabId,
            "report.json",
          );
          const reportBindingValid =
            existingReport.taskId === activeTaskId &&
            existingReport.collabId === existingAfterValidation.collabId &&
            existingReport.reportPath === expectedReportPath &&
            existingReport.taskStatus === existingAfterValidation.status &&
            existingReport.status !== "waiting_decision";
          const reportClaimsSuccess =
            existingReport.status === "passed" || existingReport.deliveryEligible;
          let canReturnHistoricalReport = false;
          if (reportBindingValid && reportClaimsSuccess) {
            const terminalSuccess =
              existingAfterValidation.status === "ready_for_delivery" ||
              existingAfterValidation.status === "completed";
            const finalTrace = existingReport.candidates.find(
              (item) => item.candidateId === existingReport.finalCandidateId,
            );
            const inspectOpts = workspaceLeaseToken !== null ? { allowedLeaseToken: workspaceLeaseToken } : undefined;
            const inspection = orchestrator.inspectRecovery(activeTaskId, inspectOpts);
            const recomputed = finalTrace !== undefined
              ? orchestrator.verifyCandidateAuthorization(activeTaskId, finalTrace.candidateId)
              : null;
            const sameEvidenceIds = (left: readonly string[], right: readonly string[]): boolean => {
              const a = [...new Set(left)].sort();
              const b = [...new Set(right)].sort();
              return a.length === b.length && a.every((item, index) => item === b[index]);
            };
            canReturnHistoricalReport =
              terminalSuccess &&
              existingReport.status === "passed" &&
              existingReport.deliveryEligible === true &&
              existingReport.finalAuthorization?.authorized === true &&
              finalTrace !== undefined &&
              finalTrace.authorization.authorized === true &&
              recomputed !== null &&
              recomputed.authorized === true &&
              sameEvidenceIds(existingReport.finalAuthorization.matchedEvidenceIds, recomputed.matchedEvidenceIds) &&
              sameEvidenceIds(finalTrace.authorization.matchedEvidenceIds, recomputed.matchedEvidenceIds) &&
              existingReport.finalAuthorization.taskId === activeTaskId &&
              existingReport.finalAuthorization.candidateId === recomputed.candidateId &&
              existingReport.finalAuthorization.candidateDigest === recomputed.candidateDigest &&
              existingReport.finalAuthorization.requirementVersion === recomputed.requirementVersion &&
              existingReport.finalAuthorization.verificationPlanVersion === recomputed.verificationPlanVersion &&
              existingReport.requestedIndependencePolicy === effectiveIndependencePolicy &&
              inspection.verdict === "already_terminal" &&
              inspection.blockers.length === 0 &&
              inspection.evidenceFailures.length === 0;
          } else if (reportBindingValid && !reportClaimsSuccess) {
            const inspectOpts = workspaceLeaseToken !== null ? { allowedLeaseToken: workspaceLeaseToken } : undefined;
            const inspection = orchestrator.inspectRecovery(activeTaskId, inspectOpts);
            const noCandidateClaimsAuthorization = existingReport.candidates.every(
              (item) => item.authorization.authorized === false,
            );
            canReturnHistoricalReport =
              inspection.evidenceFailures.length === 0 &&
              inspection.verdict !== "needs_inspection" &&
              existingAfterValidation.failureCode === existingReport.failureCode &&
              noCandidateClaimsAuthorization;
          }
          if (canReturnHistoricalReport) {
            return {
              taskId: activeTaskId,
              stateDbPath,
              evidenceDir: reportEvidenceBaseDir,
              paused: false,
              waitingForDecision: false,
              resumed: true,
              report: existingReport,
              detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
            };
          }
        } catch {
          // Invalid terminal report is never replaced here; recovery below will emit a preserved diagnostic.
        }
      }
      const recovery = orchestrator.inspectRecovery(
        activeTaskId,
        workspaceLeaseToken !== null ? { allowedLeaseToken: workspaceLeaseToken } : undefined,
      );
      // A peer can cancel between lease reservation and the first abort poll.
      // The owner must confirm idle/exit while it still holds the lease.
      if (recovery.taskStatus === "cancelling" && workspaceLeaseToken !== null &&
          recovery.workspaceLease?.leaseToken === workspaceLeaseToken && recovery.workspaceLease.status === "active") {
        return await finalizeCancellation("Cancellation requested before resumed dispatch.");
      }
      if (recovery.verdict === "waiting_decision") {
        const activePending = store
          .listV02CDecisions(activeTaskId)
          .some((item) => item.status === "pending");
        return await finalizeReport({
          status: activePending ? "waiting_decision" : "blocked",
          deliveryEligible: false,
          failureCode: recovery.failureCodes[0] ?? "decision_pending",
          stopReason: recovery.summary,
          orchestratorDecision: activePending
            ? "Waiting for local human adjudication; resumed invocation did not acquire a compute lease or query any model."
            : "Decision expired without automatic approval; task remains waiting for an explicit fresh decision or cancellation.",
          writeReport: true,
        });
      }
      if (!recovery.canResume) {
        const cancelledRecovery =
          recovery.verdict === "cancelled" || recovery.taskStatus === "cancelled";
        return await finalizeReport({
          status: recovery.taskStatus === "failed" ? "failed" : recovery.taskStatus === "cancelled" ? "cancelled" : "blocked",
          deliveryEligible: false,
          failureCode: cancelledRecovery
            ? "cancelled"
            : (recovery.failureCodes[0] ?? "preflight_failed"),
          stopReason: recovery.summary,
          orchestratorDecision: cancelledRecovery
            ? `Task cancellation confirmed and preserved: ${recovery.summary}`
            : `Resume refused by recovery audit (${recovery.verdict}).`,
          writeReport: recovery.verdict !== "blocked_active_writer",
        });
      }
      if (effectiveTempWorkspaceParent !== undefined) {
        const currentTempRoot = canonicalSafetyPath(os.tmpdir());
        const frozenWorkspaceRoot = canonicalSafetyPath(effectiveTempWorkspaceParent);
        const rootMatchesOriginalEnvironment = effectiveTempWorkspaceRoot === undefined ||
          currentTempRoot === canonicalSafetyPath(effectiveTempWorkspaceRoot);
        const matchesCurrentEnvironment = rootMatchesOriginalEnvironment && isPathWithin(currentTempRoot, frozenWorkspaceRoot);
        if (!matchesCurrentEnvironment) {
          const reason = `Persisted temporary workspace ${effectiveTempWorkspaceParent} is outside the current TMPDIR safety boundary ${os.tmpdir()}; historical records remain readable, but resume cannot execute under a changed temporary environment.`;
          orchestrator.markStopped(activeTaskId, "blocked", reason, "temp_workspace_environment_changed");
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "temp_workspace_environment_changed",
            stopReason: reason,
            orchestratorDecision: "Temporary workspace environment changed; blocked before any role or verifier dispatch.",
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }
      if (isolatedProjectConfig !== null) {
        const repoCheck = await isolatedScenario.checkProject(stateDbPath, isolatedProjectConfig, executionAbort.signal);
        if (!repoCheck.ok) {
          orchestrator.markStopped(activeTaskId, "blocked", repoCheck.reason, repoCheck.failureCode);
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: repoCheck.failureCode,
            stopReason: repoCheck.reason,
            orchestratorDecision: "Isolated project registration, permissions, repository identity, branch, or baseline HEAD drifted; blocked before any role or verifier dispatch.",
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }
    }

    if (workspaceLeaseToken !== null) {
      const existingLease = store.getWorkspaceLease(effectiveWorkspaceKey);
      const validPreAcquired = ownsWorkspaceLease(existingLease, activeTaskId, workspaceLeaseToken);
      if (!validPreAcquired) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode:
            existingLease?.status === "blocked_unconfirmed_exit"
              ? "writer_lease_blocked"
              : "writer_lease_busy",
          stopReason:
            existingLease !== null
              ? `Pre-acquired workspace lease for "${effectiveWorkspaceKey}" is no longer active for task ${activeTaskId} (status=${existingLease.status}, owner=${existingLease.taskId}).`
              : `Pre-acquired workspace lease for "${effectiveWorkspaceKey}" was released or missing before dispatch.`,
          orchestratorDecision: "Blocked because pre-acquired workspace single-writer lease was no longer valid before dispatch.",
          writeReport: false,
        });
      }
    } else {
      const leaseRes = orchestrator.acquireWorkspaceLease({
        workspaceKey: effectiveWorkspaceKey,
        taskId: activeTaskId,
        reason: `Task ${activeTaskId} holds single-writer V02-C orchestration lease.`,
      });
      if (!leaseRes.acquired) {
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: leaseRes.failureCode,
          stopReason: leaseRes.reason,
          orchestratorDecision: "Blocked by workspace single-writer lease before any role dispatch.",
          writeReport: false,
        });
      }
      workspaceLeaseToken = leaseRes.lease.leaseToken;
    }

    const { settleStage, timeoutIfPlannedExceeds } = createStageBudget({
      orchestrator, activeTaskId, clock, finalizeReport,
      unconfirmedTimeout: effectiveFaults.unconfirmedTimeout === true,
      onUnconfirmedExit: () => { unconfirmedExitOccurred = true; },
    });

    const assertNotCancelled = (stage: string): void => {
      const latest = store.getTask(activeTaskId);
      if (
        executionAbort.signal.aborted ||
        latest?.status === "cancelling" ||
        latest?.status === "cancelled"
      ) {
        const reason = executionAbort.signal.aborted
          ? (executionAbort.signal.reason instanceof Error
              ? executionAbort.signal.reason.message
              : "Cancellation requested.")
          : (latest?.statusReason ?? "Task cancelled via state store.");
        throw new V02CRunCancelled(`Cancellation observed before ${stage}: ${reason}`);
      }
    };

    const blockOwnedLease = (attemptId: string, reason: string): void => {
      store.runInTransaction(() => {
        const lease = store.getWorkspaceLease(effectiveWorkspaceKey);
        if (lease && workspaceLeaseToken && ownsWorkspaceLease(lease, activeTaskId, workspaceLeaseToken) &&
            lease.attemptId === attemptId) store.forceMarkWorkspaceLeaseBlocked(effectiveWorkspaceKey, reason);
      });
    };

    const abortStageForCancellation = async (
      node: ExecutionNodeRecord,
      attempt: ExecutionAttemptRecord,
      startedClockMs: number,
      message: string,
      cancelOpts?: { readonly confirmedNotStarted?: boolean },
    ): Promise<V02CRunResult> => {
      const liveAttempt = store.getAttempt(attempt.attemptId);
      if (liveAttempt?.status === "running") {
        const confirmedNotStarted =
          cancelOpts?.confirmedNotStarted === true &&
          liveAttempt.childPid === null &&
          (liveAttempt.cliLaunchCount === null || liveAttempt.cliLaunchCount === 0);
        const elapsedMs = confirmedNotStarted ? 0 : Math.max(0, clock.now() - startedClockMs);
        try {
          orchestrator.abortAttempt({
            taskId: activeTaskId,
            nodeId: node.nodeId,
            attemptId: attempt.attemptId,
            leaseToken: attempt.leaseToken,
            outcome: "cancelled",
            failureCode: "cancelled",
            errorSummary: message,
            resultSummary: confirmedNotStarted
              ? "Cancelled before process launch; reservation released and CLI launches recorded as 0."
              : "Cancelled before completion artifact/state commit; no candidate or evidence was sealed.",
            exitConfirmed: true,
            artifactSealed: false,
            elapsedMs,
            ...(confirmedNotStarted
              ? {
                  telemetry: {
                    cliLaunchCount: 0,
                    modelApiRequests: 0,
                    releaseReservation: true,
                  },
                }
              : {}),
          });
        } catch {
          unconfirmedExitOccurred = true;
          blockOwnedLease(attempt.attemptId, "Cancellation could not confirm attempt exit.");
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: "writer_blocked_unconfirmed_exit",
            stopReason: "cancellation_unconfirmed_exit",
            orchestratorDecision: message,
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }
      return await finalizeCancellation(message);
    };

    const detectUnconfirmedVerifierEvidenceAnomaly = async (
      node: ExecutionNodeRecord,
      candidate: CandidateRecord,
    ): Promise<string> => {
      const anomalies: string[] = [];
      const currentPlan = orchestrator.latestPlanArtifacts(
        activeTaskId,
        node.requirementVersion,
      );
      if (currentPlan === null) {
        anomalies.push(
          "business evidence anomaly: the current sealed test plan is missing, unbound, or failed disk integrity validation",
        );
      }
      try {
        const diffText = await readFile(
          path.join(reportEvidenceBaseDir, candidate.diffPath),
          "utf8",
        );
        if (computeBufferSha256(diffText) !== candidate.diffSha256) {
          anomalies.push(
            `business evidence anomaly: candidate diff digest mismatch (${candidate.diffPath})`,
          );
        }
      } catch (error: unknown) {
        const message = sanitizeThrownError(error).message;
        anomalies.push(
          `business evidence anomaly: candidate diff is missing or unreadable (${candidate.diffPath}): ${message}`,
        );
      }
      return anomalies.join("; ");
    };

    const finalizeUnconfirmedVerifierExit = async (params: {
      readonly node: ExecutionNodeRecord;
      readonly attempt: ExecutionAttemptRecord;
      readonly elapsedMs: number;
      readonly originalReason: string;
      readonly evidenceAnomaly: string;
    }): Promise<V02CRunResult> => {
      pendingUnconfirmedVerifierReason = null;
      unconfirmedExitOccurred = true;
      const combinedReason = params.evidenceAnomaly.length > 0
        ? `${params.originalReason} ${params.evidenceAnomaly}`
        : params.originalReason;
      try {
        orchestrator.recordUnconfirmedAttemptExit({
          taskId: activeTaskId,
          nodeId: params.node.nodeId,
          attemptId: params.attempt.attemptId,
          leaseToken: params.attempt.leaseToken,
          elapsedMs: params.elapsedMs,
          reason: combinedReason,
        });
      } catch (lifecycleError: unknown) {
        const lifecycleMessage = sanitizeThrownError(lifecycleError).message;
        try {
          blockOwnedLease(
            params.attempt.attemptId,
            `Verifier exit unconfirmed and lifecycle close failed: ${lifecycleMessage}`,
          );
        } catch {
          // The original workspace lease remains in place if even the emergency block could not be persisted.
        }
        return await finalizeReport({
          status: "blocked",
          deliveryEligible: false,
          failureCode: "writer_blocked_unconfirmed_exit",
          stopReason: "unconfirmed_exit_lifecycle_persist_failed",
          orchestratorDecision: `Verifier exit is unconfirmed; lifecycle persistence also failed without falling back to confirmed cancellation: ${lifecycleMessage}. Evidence anomaly: ${params.evidenceAnomaly || "(none)"}`,
          sanitizedError: combinedReason,
          writeReport: true,
          preserveTaskReportPointer: true,
        });
      }
      return await finalizeReport({
        status: "blocked",
        deliveryEligible: false,
        failureCode: "exit_unconfirmed",
        stopReason: "verifier_exit_unconfirmed",
        orchestratorDecision: `Verifier process exit could not be confirmed. Lifecycle state was persisted independently of business evidence approval; no candidate, verification evidence, approval, or authorization was advanced. ${params.evidenceAnomaly}`.trim(),
        sanitizedError: params.evidenceAnomaly.length > 0 ? params.evidenceAnomaly : params.originalReason,
        writeReport: true,
      });
    };

    const maxStages = options.maxStagesToExecute ?? 30;
    stagesExecuted = 0;
    while (stagesExecuted < maxStages) {
      if (executionAbort.signal.aborted) {
        return await finalizeCancellation(
          executionAbort.signal.reason instanceof Error
            ? executionAbort.signal.reason.message
            : "Cancellation requested before next stage dispatch.",
        );
      }
      const taskBefore = store.getTask(activeTaskId);
      if (taskBefore === null) throw new Error(`Persisted task disappeared: ${activeTaskId}`);
      if (taskBefore.status === "cancelling" || taskBefore.status === "cancelled") {
        return await finalizeCancellation(taskBefore.statusReason ?? "Cancelled.");
      }
      if (taskBefore.status === "waiting_decision") {
        return await finalizeReport({ status: "waiting_decision", deliveryEligible: false, failureCode: "decision_pending", stopReason: "waiting_for_local_human_decision", orchestratorDecision: "No model or programmatic role is running while waiting for a local human decision.", writeReport: true });
      }
      if (taskBefore.status === "needs_inspection" || taskBefore.status === "blocked" || taskBefore.status === "failed") {
        return await finalizeReport({
          status: taskBefore.status === "needs_inspection" ? "blocked" : taskBefore.status,
          deliveryEligible: false,
          failureCode: taskBefore.failureCode ?? "workflow_stopped",
          stopReason: taskBefore.statusReason ?? `Task stopped in ${taskBefore.status}.`,
          orchestratorDecision: taskBefore.statusReason ?? `Task stopped in ${taskBefore.status}.`,
          writeReport: true,
        });
      }
      if (taskBefore.status === "ready_for_delivery") {
        const candidate = store.listCandidates(activeTaskId).filter((c) => c.requirementVersion === taskBefore.currentRequirementVersion).at(-1);
        const auth = candidate !== undefined ? orchestrator.verifyCandidateAuthorization(activeTaskId, candidate.candidateId) : null;
        if (auth?.authorized === true) {
          return await finalizeReport({
            status: "passed",
            deliveryEligible: true,
            failureCode: null,
            stopReason: "local_delivery_authorized",
            orchestratorDecision: auth.reason,
            writeReport: true,
          });
        }
        orchestrator.markStopped(activeTaskId, "needs_inspection", auth?.reason ?? "No candidate available for local authorization.", auth?.failureCode ?? "candidate_not_authorized");
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: auth?.failureCode ?? "candidate_not_authorized", stopReason: auth?.reason ?? "Authorization denied.", orchestratorDecision: auth?.reason ?? "Authorization denied.", writeReport: true });
      }
      const readyNode = pickNextReadyNode(store.listNodes(activeTaskId), taskBefore.currentRequirementVersion);
      if (readyNode === undefined) {
        const current = store.getTask(activeTaskId);
        return await finalizeReport({
          status: current?.status === "ready_for_delivery" ? "passed" : "failed",
          deliveryEligible: false,
          failureCode: "workflow_stalled",
          stopReason: `No ready V02-C node remains for task ${activeTaskId} (status=${current?.status ?? "missing"}).`,
          orchestratorDecision: "Orchestrator halted because no valid next node exists.",
          writeReport: true,
        });
      }

      const justBeforeDispatch = store.getTask(activeTaskId);
      if (
        executionAbort.signal.aborted ||
        justBeforeDispatch?.status === "cancelling" ||
        justBeforeDispatch?.status === "cancelled"
      ) {
        return await finalizeCancellation(
          justBeforeDispatch?.statusReason ?? "Cancellation requested immediately before role dispatch.",
        );
      }
      if (isolatedProjectConfig !== null) {
        const liveRepoCheck = await isolatedScenario.checkProject(stateDbPath, isolatedProjectConfig, executionAbort.signal);
        if (!liveRepoCheck.ok) {
          orchestrator.markStopped(activeTaskId, "blocked", liveRepoCheck.reason, liveRepoCheck.failureCode);
          return await finalizeReport({
            status: "blocked",
            deliveryEligible: false,
            failureCode: liveRepoCheck.failureCode,
            stopReason: liveRepoCheck.reason,
            orchestratorDecision: `Live isolated project check failed before dispatching ${readyNode.nodeKey}; blocked while preserving historical evidence.`,
            writeReport: true,
            preserveTaskReportPointer: true,
          });
        }
      }

      if (supervisedRun && !supervisedRun.isAuthorized()) {
        const code = "supervised_delivery_authorization_revoked";
        orchestrator.markStopped(activeTaskId, "blocked", "可信宿主已撤销执行授权，停止后续调度。", code);
        return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: code,
          stopReason: code, orchestratorDecision: "Authorization revoked before next stage.", writeReport: true });
      }

      const stageTelemetryOverride =
        readyNode.nodeType !== "verify"
          ? effectiveFaults.stageTelemetry?.[readyNode.nodeType]
          : undefined;
      const stageCommitTelemetry = toAttemptTelemetry(stageTelemetryOverride);
      const startRes = orchestrator.startAttempt({
        taskId: activeTaskId,
        nodeId: readyNode.nodeId,
        executorKind:
          readyNode.role === "verifier"
            ? "programmatic_verifier"
            : effectiveExternal?.profiles[readyNode.role].tool.kind ??
              supervisedRun?.roles[readyNode.role].toolKind ??
              "mock",
        executionMode: readyNode.role === "verifier" ? "programmatic" : mode,
        workspaceLeaseToken,
        ...(stageTelemetryOverride?.requestedModel !== undefined ? { requestedModel: stageTelemetryOverride.requestedModel } : {}),
        ...(stageTelemetryOverride?.billingMode !== undefined ? { billingMode: stageTelemetryOverride.billingMode } : {}),
        ...(stageTelemetryOverride?.estimatedReserveCostUsd !== undefined ? { estimatedReserveCostUsd: stageTelemetryOverride.estimatedReserveCostUsd } : {}),
      });
      if (!startRes.started) {
        const timeLimitDenied = startRes.quotaDenied && startRes.failureCode === "task_time_limit";
        if (startRes.quotaDenied) {
          orchestrator.markStopped(
            activeTaskId,
            timeLimitDenied ? "failed" : "blocked",
            startRes.reason,
            startRes.failureCode,
          );
        }
        const taskAfterDeny = store.getTask(activeTaskId);
        return await finalizeReport({
          status: timeLimitDenied ? "timed_out" : (startRes.quotaDenied || taskAfterDeny?.status === "needs_inspection") ? "blocked" : "failed",
          deliveryEligible: false,
          failureCode: startRes.failureCode,
          stopReason: timeLimitDenied ? "task_execution_time_exhausted" : startRes.reason,
          orchestratorDecision: startRes.quotaDenied
            ? `Quota gate rejected dispatch of ${readyNode.nodeKey} before any role or program started.`
            : `Dispatch of ${readyNode.nodeKey} failed cleanly before execution.`,
          writeReport: true,
        });
      }
      const { node, attempt } = startRes;
      const stageHookInfo = {
        taskId: activeTaskId,
        nodeId: node.nodeId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        round: node.round,
        requirementVersion: node.requirementVersion,
        attemptId: attempt.attemptId,
      } as const;
      const policy = orchestrator.getPolicy(activeTaskId);
      const usageSnapshot = orchestrator.getUsage(activeTaskId);
      const remainingBefore = Math.max(0, policy.maxTaskMs - usageSnapshot.elapsedExecutionMs);
      const availableMs = Math.min(policy.maxStageMs, remainingBefore);
      const plannedMs = effectiveFaults.stageDurationsMs?.[node.nodeType] ?? null;
      const startedClockMs = clock.now();
      pendingUnconfirmedVerifierReason = null;
      let processConfirmedNotStarted = true;
      const runRole = async (payload: unknown, root?: string) => {
        if (!runtime || node.role === "verifier") throw new Error("Invalid external role dispatch.");
        if (executionAbort.signal.aborted) throw new RoleFailure("cancelled", "Cancelled before external role launch.", false, true);
        const beforeLaunch = (): number => {
          assertSupervisedAuthorization(supervisedRun);
          assertBudgetIntegrity();
          const remaining = availableMs - (clock.now() - startedClockMs);
          if (remaining <= 0) throw new RoleFailure("stage_timeout", "Stage budget exhausted.");
          processConfirmedNotStarted = false;
          return remaining;
        };
        return runtime.execute(node.role, attempt.attemptId, store, beforeLaunch, payload, root);
      };
      const recordSupervisedFakeCliParticipant = (
        role: AgentRole,
        attemptId: string,
      ): { readonly participant: RoleParticipantSummary; readonly telemetry: V02CAttemptTelemetry } | null => {
        if (supervisedRoleProvider === undefined || supervisedRun === undefined) return null;
        const roleSnap: SupervisedRepositoryRoleSnapshot = supervisedRun.roles[role];
        const participant: RoleParticipantSummary = {
          role,
          runId: attemptId,
          adapterName: roleSnap.toolKind,
          cliVersion: "fake-cli-standin-0.5d",
          executionMode: "fake_cli",
          isAi: false,
          connectionName: "supervised-fake-cli-standin",
          connectionProvider: "offline_standin",
          authType: "none",
          billingMode: "unknown",
          model: {
            requestedModel: roleSnap.requestedModel,
            returnedModel: null,
            verifiedUpstreamModel: null,
            expectedModelFamily: null,
            verificationStatus: "simulated_unverified",
            verificationReason: "Supervised temp-bare-repo execution used honest fake_cli role stand-in; no real CLI or paid model was invoked.",
          },
          retrySummary: null,
          canonicalModelFamily: null,
          usage: {
            cliLaunchCount: 0,
            conversationTurns: 1,
            apiRequestCount: 0,
            inputTokens: null,
            outputTokens: null,
            cacheReadInputTokens: null,
            cacheCreationInputTokens: null,
            totalTokens: null,
            source: "simulated_fake_cli",
          },
          cost: {
            totalUsd: null,
            currency: "USD",
            source: "simulated_fake_cli",
            costBasis: "simulated",
            billingMode: "unknown",
            cliReportedUsd: null,
            budgetCapUsd: null,
            hardCapEnforced: false,
          },
          durationMs: 1,
        };
        store.updateAttempt({
          attemptId,
          cliVersion: participant.cliVersion,
          requestedModel: participant.model.requestedModel,
          returnedModel: null,
          verifiedUpstreamModel: null,
          modelVerificationStatus: "simulated_unverified",
          billingMode: "unknown",
          usageSource: "simulated_fake_cli",
          cliLaunchCount: 0,
          totalTokens: null,
          costUsd: null,
          artifactRefs: { participant: JSON.stringify(participant) },
        });
        const telemetry: V02CAttemptTelemetry = {
          cliVersion: participant.cliVersion,
          requestedModel: participant.model.requestedModel,
          returnedModel: null,
          verifiedUpstreamModel: null,
          modelVerificationStatus: "simulated_unverified",
          cliLaunchCount: 0,
          modelApiRequests: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheCreationTokens: null,
          totalTokens: null,
          usageSource: "simulated_fake_cli",
          billingMode: "unknown",
          costSource: "simulated",
          costUsd: null,
        };
        return { participant, telemetry };
      };

      try {
        await options.testHooks?.onStageStarted?.(stageHookInfo);
        assertNotCancelled(`${node.nodeType} pre-launch`);
        const realRoleDelayMs =
          node.nodeType === "verify"
            ? 0
            : (effectiveFaults.roleDelaysMs?.[node.nodeType] ?? 0);
        if (realRoleDelayMs > 0) {
          await new Promise<void>((resolve) => {
            let timer: NodeJS.Timeout | undefined;
            const finish = (): void => {
              if (timer !== undefined) clearTimeout(timer);
              executionAbort.signal.removeEventListener("abort", finish);
              resolve();
            };
            timer = setTimeout(finish, realRoleDelayMs);
            if (executionAbort.signal.aborted) {
              finish();
            } else {
              executionAbort.signal.addEventListener("abort", finish, { once: true });
            }
          });
          assertNotCancelled(`${node.nodeType} real execution delay`);
        }
        if (!runtime) {
          processConfirmedNotStarted = false;
        }
        const hasResolvedDecisionForIssue = (issueKey: string, requirementVersion: number): boolean =>
          store
            .listV02CDecisions(activeTaskId)
            .some(
              (item) =>
                item.status === "resolved" &&
                item.issueKey === issueKey &&
                item.requirementVersion === requirementVersion &&
                item.resultingRequirementVersion === requirementVersion,
            );
        const effectiveResolvedDecisions = (requirementVersion: number): readonly V02CResolvedDecisionConclusion[] =>
          store
            .listV02CDecisions(activeTaskId)
            .filter(
              (item) =>
                item.status === "resolved" &&
                item.chosenOption !== null &&
                item.resultingRequirementVersion === requirementVersion,
            )
            .map((item) => {
              const chosen = item.options.find((opt) => opt.option === item.chosenOption);
              if (!chosen) throw new Error("Resolved decision is missing its offered option.");
              // Only project the bound choice. Free-form audit fields stay in local storage.
              return {
                decisionId: item.decisionId,
                issueKey: item.issueKey,
                sourceRole: item.sourceRole,
                stageType: item.stageType,
                round: item.round,
                requirementVersion: item.requirementVersion,
                resultingRequirementVersion: item.resultingRequirementVersion,
                chosenOption: chosen.option,
                chosenLabel: chosen.label,
                chosenImpact: chosen.impact,
                requirementUpgraded: chosen.requirementChange !== undefined,
              };
            });
        const finalizeDecisionPause = async (
          pauseAction: V02CDecisionPauseAction,
          waiting: { readonly stopReason: string; readonly orchestratorDecision: (decisionId: string) => string },
        ) => {
          switch (pauseAction.kind) {
            case "waiting_decision":
              stagesExecuted += 1;
              return await finalizeReport({
                status: "waiting_decision",
                deliveryEligible: false,
                failureCode: "decision_pending",
                stopReason: waiting.stopReason,
                orchestratorDecision: waiting.orchestratorDecision(pauseAction.decision.decisionId),
                writeReport: true,
              });
            case "stopped": {
              const current = store.getTask(activeTaskId);
              return await finalizeReport({
                status: current?.status === "failed" ? "failed" : "blocked",
                deliveryEligible: false,
                failureCode: pauseAction.failureCode,
                stopReason: pauseAction.reason,
                orchestratorDecision: pauseAction.reason,
                writeReport: true,
              });
            }
            default: {
              const exhaustivePause: never = pauseAction;
              throw new Error(`Unhandled decision pause action: ${String(exhaustivePause)}`);
            }
          }
        };
        const latestDesignEvidence = (requirementVersion: number) =>
          store
            .listEvidences(activeTaskId)
            .filter((ev) => ev.evidenceType === "design_report" && ev.requirementVersion === requirementVersion && ev.valid)
            .at(-1);
        const resolveIsolatedStageMeta = (reqRecord: ReturnType<typeof store.getRequirementVersion>) => {
          if (isolatedProjectConfig === null || reqRecord === null) return null;
          const persistenceRes = isolatedScenario.resolvePersistence(reqRecord, store.listV02CDecisions(activeTaskId));
          if (persistenceRes.kind !== "resolved") return null;
          const designEv = latestDesignEvidence(reqRecord.version);
          const entryFileRaw = designEv?.summary["entryFile"];
          const entryFile =
            typeof entryFileRaw === "string" && entryFileRaw.length > 0
              ? entryFileRaw
              : (isolatedProjectConfig.allowedPaths[0] ?? "web/src/App.vue");
          return { persistence: persistenceRes.mode, entryFile, designEv };
        };
        const context: StageContext = {
          node, store, activeTaskId, taskBefore, projectProfileBinding, attempt, startedClockMs,
          plannedMs, availableMs, clock, stageCommitTelemetry, activeProfileRoleProvider, supervisedRun,
          recordSupervisedFakeCliParticipant, runtime, runRole, reportEvidenceBaseDir, source,
          assertNotCancelled, orchestrator, mode, isolatedProjectConfig, effectiveTempWorkspaceParent,
          executionAbort, finalizeReport, options, stageHookInfo, finalizeDecisionPause,
          hasResolvedDecisionForIssue, effectiveScenario, effectiveFaults, latestDesignEvidence,
          resolveIsolatedStageMeta, supervisedRoleProvider, effectiveTimeoutMs,
          detectUnconfirmedVerifierEvidenceAnomaly, finalizeUnconfirmedVerifierExit,
          effectiveResolvedDecisions, effectiveIndependencePolicy, finalizeCancellation, stateDbPath,
          settleStage, timeoutIfPlannedExceeds,
          markExitUnconfirmed: () => { unconfirmedExitOccurred = true; },
          isExitUnconfirmed: () => unconfirmedExitOccurred,
          recordVerifierExit: reason => { pendingUnconfirmedVerifierReason = reason; },
        };
        const outcome = await stages[node.nodeType](context);
        if (outcome !== undefined) return outcome;
        stagesExecuted += 1;
        await options.testHooks?.afterStageCommitted?.(stageHookInfo);
        if (options.maxStagesToExecute !== undefined && stagesExecuted >= options.maxStagesToExecute) {
          const currentTask = store.getTask(activeTaskId);
          const remainingReady = currentTask !== null && currentTask.status !== "waiting_decision"
            ? store.listNodes(activeTaskId).some((item) => item.requirementVersion === currentTask.currentRequirementVersion && item.status === "ready")
            : false;
          if (remainingReady) {
            return {
              taskId: activeTaskId, stateDbPath, evidenceDir: reportEvidenceBaseDir, paused: true, waitingForDecision: false, resumed, report: null, detail: orchestrator.getBaseOrchestrator().getTaskDetail(activeTaskId),
            };
          }
        }
      } catch (stageErr: unknown) {
        if (stageErr instanceof BudgetLedgerMismatchError || stageErr instanceof InvalidUsageRowError ||
            stageErr instanceof BudgetPolicyUnavailableError) throw stageErr;
        const safe = sanitizeThrownError(stageErr);
        if (stageErr instanceof RoleFailure && stageErr.unconfirmed) {
          unconfirmedExitOccurred = true;
          orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId,
            leaseToken: attempt.leaseToken, outcome: "unconfirmed_exit", failureCode: "exit_unconfirmed",
            errorSummary: safe.message, resultSummary: safe.message, exitConfirmed: false, artifactSealed: false,
            elapsedMs: Math.max(0, clock.now() - startedClockMs) });
          return await finalizeReport({ status: "blocked", deliveryEligible: false, failureCode: "exit_unconfirmed",
            stopReason: safe.message, orchestratorDecision: "Unconfirmed CLI exit; inspection required.", writeReport: true });
        }
        if (pendingUnconfirmedVerifierReason !== null) {
          return await finalizeUnconfirmedVerifierExit({
            node,
            attempt,
            elapsedMs: Math.max(0, clock.now() - startedClockMs),
            originalReason: pendingUnconfirmedVerifierReason,
            evidenceAnomaly: `unexpected error after verifier reported exitConfirmed=false: ${safe.message}`,
          });
        }
        if (stageErr instanceof RoleFailure && stageErr.code === "cancelled") {
          return await abortStageForCancellation(node, attempt, startedClockMs, safe.message, {
            confirmedNotStarted: stageErr.preLaunch || processConfirmedNotStarted,
          });
        }
        if (stageErr instanceof V02CRunCancelled) {
          return await abortStageForCancellation(node, attempt, startedClockMs, safe.message, {
            confirmedNotStarted: processConfirmedNotStarted,
          });
        }
        const taskDuringError = store.getTask(activeTaskId);
        if (
          executionAbort.signal.aborted ||
          taskDuringError?.status === "cancelling" ||
          taskDuringError?.status === "cancelled"
        ) {
          return await abortStageForCancellation(
            node,
            attempt,
            startedClockMs,
            `Cancellation observed while handling stage error: ${safe.message}`,
            { confirmedNotStarted: processConfirmedNotStarted },
          );
        }
        const timedOut = stageErr instanceof RoleFailure && stageErr.code === "stage_timeout";
        const stageCode = timedOut && remainingBefore < policy.maxStageMs && clock.now() - startedClockMs >= remainingBefore
          ? "task_time_limit" : stageErr instanceof RoleFailure ? stageErr.code : "verifier_error";
        const liveAttempt = store.getAttempt(attempt.attemptId);
        if (liveAttempt?.status === "running") {
          const confirmedNotStarted = node.role !== "verifier" && runtime !== undefined &&
            (processConfirmedNotStarted || (stageErr instanceof RoleFailure && stageErr.preLaunch));
          const budget = await settleStage({
            node, attempt, startedClockMs, availableMs, plannedMs: null, confirmedNotStarted,
            authenticationFailed: stageErr instanceof RoleFailure && stageErr.code === "authentication_failed",
          });
          if (budget.timedOut) return budget.result;
          orchestrator.abortAttempt({ taskId: activeTaskId, nodeId: node.nodeId, attemptId: attempt.attemptId, leaseToken: attempt.leaseToken, outcome: timedOut ? "timed_out" : "failed", confirmedNotStarted, failureCode: stageCode, errorSummary: safe.message, resultSummary: safe.message, exitConfirmed: true, artifactSealed: false, elapsedMs: Math.max(0, clock.now() - startedClockMs) });
        }
        orchestrator.markStopped(activeTaskId, "failed", `Unexpected V02-C stage error: ${safe.message}`, stageCode);
        return await finalizeReport({ status: timedOut ? "timed_out" : "failed", deliveryEligible: false, failureCode: stageCode, stopReason: stageCode, orchestratorDecision: `Unexpected stage error contained; no blind retry was issued: ${safe.message}`, sanitizedError: safe.message, writeReport: true });
      }
    }
    return await finalizeReport({ status: "failed", deliveryEligible: false, failureCode: "workflow_stalled", stopReason: "stage_budget_loop_ended", orchestratorDecision: "Invocation reached max stage iterations.", writeReport: true });
  } catch (err: unknown) {
    if ((err instanceof BudgetLedgerMismatchError || err instanceof InvalidUsageRowError ||
        err instanceof BudgetPolicyUnavailableError) && taskPersisted) {
      orchestrator.markNeedsInspection(activeTaskId, err.message, "budget_ledger_mismatch");
      return await finalizeReport({
        status: "blocked", deliveryEligible: false, failureCode: "budget_ledger_mismatch",
        stopReason: err.message, orchestratorDecision: "Settlement rejected. Inspect the usage ledger before continuing.",
        writeReport: true, preserveTaskReportPointer: true,
      });
    }
    const safe = sanitizeThrownError(err);
    return await finalizeReport({ status: "failed", deliveryEligible: false, failureCode: "verifier_error", stopReason: "unexpected_runner_error", orchestratorDecision: "Unexpected V02-C runner error was contained and reported as structured failure.", sanitizedError: safe.message, writeReport: taskPersisted });
  } finally {
    clearInterval(cancelPollTimer);
    if (options.signal !== undefined) options.signal.removeEventListener("abort", onCallerAbort);
    if (workspaceLeaseToken !== null && !unconfirmedExitOccurred) {
      const cur = taskPersisted ? store.getTask(activeTaskId) : null;
      const releaseWorkspaceKey = cur?.workspaceKey ?? effectiveWorkspaceKey;
      const lease = store.getWorkspaceLease(releaseWorkspaceKey);
      if (
        ownsWorkspaceLease(lease, activeTaskId, workspaceLeaseToken) &&
        cur?.status !== "waiting_decision"
      ) {
        try {
          orchestrator.releaseWorkspaceLease(releaseWorkspaceKey, workspaceLeaseToken, activeTaskId);
        } catch {
          // Cleanup release failure is surfaced by the next recovery audit as a stale lease.
        }
      }
    }
    store.close();
  }
}
