import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildSanitizedConfigSnapshot,
  resumePersistentCollabTask,
  runPersistentCollabTask,
  type PersistentCollabResult,
} from "./orchestration/collabRunner.js";
import {
  applyExecutionProfileOverrides,
  createDefaultMockRoleProfile,
  loadExecutionProfileFromFile,
  type ExecutionProfile,
} from "./config/executionConfig.js";
import { rejectRealRepositoryPath } from "./scenarios/fixture.js";
import { isPidAlive } from "./adapters/processExecutor.js";
import { redactText } from "./security/redaction.js";
import { getDefaultStateDbPath, SqliteStateStore } from "./storage/stateStore.js";
import {
  isTaskStatus,
  isWorkflowMode,
  type CandidateAuthorizationResult,
  type OrchestrationEventRecord,
  type RecoveryInspectionResult,
  type TaskDetailSnapshot,
  type TaskRecord,
  type TaskStatus,
  type WorkflowMode,
} from "./storage/stateTypes.js";
import {
  DEFAULT_WORKSPACE_KEY,
  TaskOrchestrator,
} from "./orchestration/taskOrchestrator.js";
import { isRecord, type IndependencePolicy, type MockScenario } from "./types.js";
import {
  computeDeliveryRecordsBaselineRef,
  validateV02BFixedRequirement,
  V02B_DEFAULT_RAW_REQUIREMENT,
} from "./orchestration/sealedPlan/fixture.js";
import {
  buildV02BConfigSnapshot,
  resumeV02BFourRoleTask,
  runV02BFourRoleTask,
  type V02BFourRoleReport,
  type V02BRunResult,
} from "./orchestration/sealedPlan/runner.js";
import { formatV02CFourRoleReportHuman, runV02COfflineDemo, type V02CDemoSummary } from "./orchestration/fourRole/demo.js";
import { V02COrchestrator } from "./orchestration/fourRole/orchestrator.js";
import { resolveV02CScenarioProfile } from "./orchestration/fourRole/policies.js";
import {
  buildV02CConfigSnapshot,
  resumeV02CFourRoleTask,
  runV02CFourRoleTask,
} from "./orchestration/fourRole/runner.js";
import type { V02CLimits, V02CRunResult, V02CScenario } from "./orchestration/fourRole/types.js";

import { loadV02RealRoleProfiles } from "./orchestration/realExecution.js";

async function externalRoleOptions(flags: TaskCliFlags, task: TaskRecord | null) {
  const { designerConfigPath: designer, testerConfigPath: tester, developerConfigPath: developer, reviewerConfigPath: reviewer } = flags;
  if (!designer && !tester && !developer && !reviewer && !flags.allowRealExecution && !task?.configSnapshot["sourceMode"]) return {};
  if (!designer || !tester || !developer || !reviewer || !flags.allowRealExecution)
    throw new Error("V02 external run/resume requires all four role configs and renewed --allow-real-execution.");
  if (!task && !flags.acceptCountAndTimeLimits)
    throw new Error("count_and_time_acceptance_required: new external tasks require --accept-count-and-time-limits.");
  if (flags.guidelines || flags.v02cScenario || flags.repoPath) throw new Error("External fixture only: no overrides.");
  const profiles = await loadV02RealRoleProfiles({ designer, tester, developer, reviewer },
    flags.timeoutMs !== undefined ? { timeoutMsOverride: flags.timeoutMs } : {});
  return {
    external: { profiles, authorized: true },
    ...(!task ? { budgetPolicy: { countAndTimeLimitsAccepted: flags.acceptCountAndTimeLimits === true } } : {}),
  };
}

export interface TaskCliFlags {
  readonly testerConfigPath?: string;
  readonly subcommand?: string;
  readonly positional: readonly string[];
  readonly stateDbPath?: string;
  readonly evidenceBaseDir: string;
  readonly evidenceBaseDirExplicit?: boolean;
  readonly taskId?: string;
  readonly workspaceKey?: string;
  readonly workspaceKeyExplicit?: boolean;
  readonly workflowMode?: WorkflowMode;
  readonly v02cScenario?: V02CScenario;
  readonly decisionId?: string;
  readonly decisionOption?: string;
  readonly decisionNote?: string;
  readonly maxStageMs?: number;
  readonly maxTaskMs?: number;
  readonly maxReworkRounds?: number;
  readonly maxRoleStarts?: number;
  readonly maxSafeRetries?: number;
  readonly decisionTtlMs?: number;
  readonly requirement?: string;
  readonly guidelines?: string;
  readonly designerConfigPath?: string;
  readonly developerConfigPath?: string;
  readonly reviewerConfigPath?: string;
  readonly independencePolicy: IndependencePolicy;
  readonly independencePolicyExplicit?: boolean;
  readonly acceptCountAndTimeLimits?: boolean;
  readonly allowRealExecution: boolean;
  readonly scenario: MockScenario;
  readonly timeoutMs?: number;
  readonly maxStages?: number;
  readonly afterSeq?: number;
  readonly statusFilter?: TaskStatus;
  readonly reason?: string;
  readonly repoPath?: string;
  readonly json: boolean;
  readonly signal?: AbortSignal;
}

export interface V02ADemoSummary {
  readonly demoMode: "v02a_offline_persistence";
  readonly evidenceDir: string;
  readonly stateDbPath: string;
  readonly schemaVersion: number;
  readonly taskId: string;
  readonly phase1PausedAfterDesign: {
    readonly paused: boolean;
    readonly taskStatus: TaskStatus;
    readonly frozenRequirementVersion: number;
    readonly readyNextNodeKeys: readonly string[];
  };
  readonly phase2RestartRecovery: {
    readonly verdict: RecoveryInspectionResult["verdict"];
    readonly canResume: boolean;
    readonly nextReadyNodeIds: readonly string[];
  };
  readonly phase3ResumedCompletion: {
    readonly taskStatus: TaskStatus;
    readonly collabStatus: string;
    readonly deliveryEligible: boolean;
    readonly totalAttempts: number;
    readonly totalCandidates: number;
    readonly totalEvidences: number;
    readonly totalEvents: number;
  };
  readonly phase4ReopenedVerification: {
    readonly allEvidenceIntegrityValid: boolean;
    readonly duplicateEventRejectedCode: string | null;
    readonly candidateAuthorization: CandidateAuthorizationResult | null;
  };
}

function resolveDbPath(flags: TaskCliFlags): string {
  return path.resolve(flags.stateDbPath ?? getDefaultStateDbPath(flags.evidenceBaseDir));
}

function readV02CLimitOverrides(flags: TaskCliFlags): Partial<V02CLimits> {
  return {
    ...(flags.maxStageMs !== undefined ? { maxStageMs: flags.maxStageMs } : {}),
    ...(flags.maxTaskMs !== undefined ? { maxTaskMs: flags.maxTaskMs } : {}),
    ...(flags.maxReworkRounds !== undefined ? { maxReworkRounds: flags.maxReworkRounds } : {}),
    ...(flags.maxRoleStarts !== undefined ? { maxRoleStarts: flags.maxRoleStarts } : {}),
    ...(flags.maxSafeRetries !== undefined ? { maxSafeRetries: flags.maxSafeRetries } : {}),
    ...(flags.decisionTtlMs !== undefined ? { decisionTtlMs: flags.decisionTtlMs } : {}),
  };
}

function hasV02CLimitOverrides(flags: TaskCliFlags): boolean {
  return Object.keys(readV02CLimitOverrides(flags)).length > 0;
}

function readPersistedTaskIfExists(dbPath: string, taskId: string): TaskRecord | null {
  if (!existsSync(dbPath)) {
    return null;
  }
  const store = new SqliteStateStore({ dbPath });
  try {
    return store.getTask(taskId);
  } finally {
    store.close();
  }
}

function inheritSavedMockProfilePolicy(
  baseProfile: ExecutionProfile,
  persistedTask: TaskRecord | null,
  roleName: "designer" | "developer" | "reviewer",
  explicitTimeoutMs: number | undefined,
): ExecutionProfile {
  if (persistedTask === null) {
    return baseProfile;
  }
  const rawRoles = persistedTask.configSnapshot["roles"];
  if (!isRecord(rawRoles)) {
    return baseProfile;
  }
  const saved = rawRoles[roleName];
  if (!isRecord(saved) || saved["toolKind"] !== "mock") {
    return baseProfile;
  }
  const savedTimeoutMs =
    explicitTimeoutMs === undefined &&
    typeof saved["timeoutMs"] === "number" &&
    Number.isFinite(saved["timeoutMs"]) &&
    saved["timeoutMs"] > 0
      ? saved["timeoutMs"]
      : baseProfile.policy.timeoutMs;
  const savedKillGraceMs =
    typeof saved["killGraceMs"] === "number" &&
    Number.isFinite(saved["killGraceMs"]) &&
    saved["killGraceMs"] > 0
      ? saved["killGraceMs"]
      : baseProfile.policy.killGraceMs;
  const savedConfirmExitTimeoutMs =
    typeof saved["confirmExitTimeoutMs"] === "number" &&
    Number.isFinite(saved["confirmExitTimeoutMs"]) &&
    saved["confirmExitTimeoutMs"] > 0
      ? saved["confirmExitTimeoutMs"]
      : baseProfile.policy.confirmExitTimeoutMs;
  const savedMaxOutputBytes =
    typeof saved["maxOutputBytes"] === "number" &&
    Number.isFinite(saved["maxOutputBytes"]) &&
    saved["maxOutputBytes"] > 0
      ? saved["maxOutputBytes"]
      : baseProfile.policy.maxOutputBytes;
  const savedMaxCliLaunches =
    typeof saved["maxCliLaunches"] === "number" &&
    Number.isFinite(saved["maxCliLaunches"]) &&
    saved["maxCliLaunches"] > 0
      ? saved["maxCliLaunches"]
      : baseProfile.policy.maxCliLaunches;
  const savedMaxBudgetUsd =
    saved["maxBudgetUsd"] === null ||
    (typeof saved["maxBudgetUsd"] === "number" &&
      Number.isFinite(saved["maxBudgetUsd"]) &&
      saved["maxBudgetUsd"] >= 0)
      ? saved["maxBudgetUsd"]
      : baseProfile.policy.maxBudgetUsd;
  const savedAllowedTools =
    Array.isArray(saved["allowedTools"]) &&
    saved["allowedTools"].every((item): item is string => typeof item === "string")
      ? [...saved["allowedTools"]]
      : baseProfile.policy.allowedTools;
  const savedDisallowedTools =
    Array.isArray(saved["disallowedTools"]) &&
    saved["disallowedTools"].every((item): item is string => typeof item === "string")
      ? [...saved["disallowedTools"]]
      : baseProfile.policy.disallowedTools;
  const savedPermissionMode =
    saved["permissionMode"] === "plan" ||
    saved["permissionMode"] === "acceptEdits" ||
    saved["permissionMode"] === "dontAsk"
      ? saved["permissionMode"]
      : baseProfile.policy.permissionMode;
  const savedIsolationMode =
    saved["isolationMode"] === "strict_isolated" ||
    saved["isolationMode"] === "supervised_degraded"
      ? saved["isolationMode"]
      : baseProfile.policy.isolationMode;

  return {
    ...baseProfile,
    policy: {
      ...baseProfile.policy,
      timeoutMs: savedTimeoutMs,
      killGraceMs: savedKillGraceMs,
      confirmExitTimeoutMs: savedConfirmExitTimeoutMs,
      maxOutputBytes: savedMaxOutputBytes,
      maxCliLaunches: savedMaxCliLaunches,
      maxBudgetUsd: savedMaxBudgetUsd,
      allowedTools: savedAllowedTools,
      disallowedTools: savedDisallowedTools,
      permissionMode: savedPermissionMode,
      isolationMode: savedIsolationMode,
    },
  };
}

async function resolveTaskRoleProfiles(
  flags: TaskCliFlags,
  persistedTask: TaskRecord | null = null,
): Promise<{
  readonly designerProfile: ExecutionProfile;
  readonly developerProfile: ExecutionProfile;
  readonly reviewerProfile: ExecutionProfile;
  readonly effectiveIndependencePolicy: IndependencePolicy;
}> {
  const anyCustomConfig =
    flags.designerConfigPath !== undefined ||
    flags.developerConfigPath !== undefined ||
    flags.reviewerConfigPath !== undefined;
  const overrides = {
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  };
  // P1-4: NEVER auto-downgrade an explicitly specified --independence-policy (e.g., strict_cross_model on Mock).
  const effectiveIndependencePolicy: IndependencePolicy =
    flags.independencePolicyExplicit === true
      ? flags.independencePolicy
      : anyCustomConfig
        ? flags.independencePolicy
        : "independent_session";
  const buildDefaultMock = (roleName: "designer" | "developer" | "reviewer"): ExecutionProfile =>
    inheritSavedMockProfilePolicy(
      createDefaultMockRoleProfile(roleName, overrides),
      persistedTask,
      roleName,
      flags.timeoutMs,
    );
  if (!anyCustomConfig) {
    return {
      designerProfile: buildDefaultMock("designer"),
      developerProfile: buildDefaultMock("developer"),
      reviewerProfile: buildDefaultMock("reviewer"),
      effectiveIndependencePolicy,
    };
  }
  const designerProfile =
    flags.designerConfigPath !== undefined
      ? applyExecutionProfileOverrides(
          await loadExecutionProfileFromFile(flags.designerConfigPath),
          overrides,
        )
      : buildDefaultMock("designer");
  const developerProfile =
    flags.developerConfigPath !== undefined
      ? applyExecutionProfileOverrides(
          await loadExecutionProfileFromFile(flags.developerConfigPath),
          overrides,
        )
      : buildDefaultMock("developer");
  const reviewerProfile =
    flags.reviewerConfigPath !== undefined
      ? applyExecutionProfileOverrides(
          await loadExecutionProfileFromFile(flags.reviewerConfigPath),
          overrides,
        )
      : buildDefaultMock("reviewer");
  return {
    designerProfile,
    developerProfile,
    reviewerProfile,
    effectiveIndependencePolicy,
  };
}

export function formatTaskListHuman(tasks: readonly TaskRecord[]): string {
  if (tasks.length === 0) {
    return "No persisted tasks recorded.\n";
  }
  const lines: string[] = [];
  for (const task of tasks) {
    lines.push(
      `${task.taskId}  status=${task.status}  req=v${String(task.currentRequirementVersion)}  stateVer=${String(task.stateVersion)}  mode=${task.workflowMode}  updated=${task.updatedAt}${task.failureCode !== null ? `  failure=${task.failureCode}` : ""}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatTaskDetailHuman(detail: TaskDetailSnapshot): string {
  const t = detail.task;
  const lines: string[] = [
    `Task ID:       ${t.taskId}`,
    `Collab ID:     ${t.collabId ?? "(none)"}`,
    `Workflow:      ${t.workflowMode}`,
    `Workspace:     ${t.workspaceKey}`,
    `Baseline:      ${t.baselineRef}`,
    `Status:        ${t.status} (stateVersion=${String(t.stateVersion)}, reqVersion=v${String(t.currentRequirementVersion)})`,
    ...(t.failureCode !== null ? [`Failure Code:  ${t.failureCode}`] : []),
    ...(t.statusReason !== null ? [`Status Reason: ${redactText(t.statusReason)}`] : []),
    `Evidence Dir:  ${t.evidenceDir}`,
    `Updated At:    ${t.updatedAt}`,
    `Lease:         ${detail.workspaceLease !== null ? `${detail.workspaceLease.status} (pid=${String(detail.workspaceLease.holderPid)}, task=${detail.workspaceLease.taskId})` : "(none)"}`,
    "",
    `--- Requirement Versions (${String(detail.requirementVersions.length)}) ---`,
  ];
  for (const rv of detail.requirementVersions) {
    lines.push(
      `- v${String(rv.version)} [${rv.status}] criteria=${String(rv.acceptanceCriteria.length)} designId=${rv.sourceDesignId ?? "(none)"} digest=${rv.requirementDigest?.slice(0, 12) ?? "(none)"}`,
    );
  }
  lines.push("", `--- Execution Nodes (${String(detail.nodes.length)}) ---`);
  for (const node of detail.nodes) {
    const deps = detail.dependencies
      .filter((d) => d.nodeId === node.nodeId)
      .map((d) => `${d.dependencyType}:${d.dependsOnNodeId}`)
      .join(", ");
    lines.push(
      `- ${node.nodeId} [${node.nodeKey}] type=${node.nodeType} role=${node.role} req=v${String(node.requirementVersion)} r${String(node.round)} status=${node.status} attempts=${String(node.latestAttemptNo)}${node.candidateId !== null ? ` cand=${node.candidateId}` : ""}${node.verificationPlanVersion !== null ? ` plan=${node.verificationPlanVersion}` : ""}${deps.length > 0 ? ` deps=[${deps}]` : ""}`,
    );
  }
  lines.push("", `--- Execution Attempts (${String(detail.attempts.length)}) ---`);
  for (const att of detail.attempts) {
    lines.push(
      `- ${att.attemptId} node=${att.nodeId} #${String(att.attemptNo)} role=${att.role} mode=${att.executionMode} status=${att.status} lease=${att.leaseStatus} sealed=${String(att.artifactSealed)} exitConfirmed=${String(att.exitConfirmed)} modelVerify=${att.modelVerificationStatus ?? "n/a"} usage=${att.usageSource ?? "n/a"}${att.failureCode !== null ? ` fail=${att.failureCode}` : ""}`,
    );
  }
  lines.push("", `--- Candidates (${String(detail.candidates.length)}) ---`);
  for (const cand of detail.candidates) {
    lines.push(
      `- ${cand.candidateId} req=v${String(cand.requirementVersion)} r${String(cand.round)} status=${cand.status} digest=${cand.candidateDigest.slice(0, 16)} (${cand.candidateDigestVersion}) run=${cand.sourceRunId} diff=${cand.diffPath}`,
    );
  }
  lines.push("", `--- Evidences (${String(detail.evidences.length)}) ---`);
  const integrityMap = new Map(detail.evidenceIntegrity.map((c) => [c.evidenceId, c]));
  for (const ev of detail.evidences) {
    const check = integrityMap.get(ev.evidenceId);
    lines.push(
      `- ${ev.evidenceId} type=${ev.evidenceType} req=v${String(ev.requirementVersion)} valid=${String(ev.valid)} diskOk=${String(check?.valid ?? false)} sha256=${ev.contentSha256.slice(0, 12)} path=${ev.filePath}${ev.candidateId !== null ? ` cand=${ev.candidateId}` : ""}`,
    );
  }
  lines.push("", `--- Events (${String(detail.events.length)}) ---`);
  for (const evt of detail.events) {
    lines.push(
      `- #${String(evt.seq)} ${evt.eventType} [${evt.processingResult}] id=${evt.eventId}${evt.nodeId !== null ? ` node=${evt.nodeId}` : ""}${evt.rejectionReason !== null ? ` reason=${redactText(evt.rejectionReason)}` : ""}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatEventsHuman(events: readonly OrchestrationEventRecord[]): string {
  if (events.length === 0) {
    return "No events recorded.\n";
  }
  return (
    events
      .map(
        (evt) =>
          `#${String(evt.seq)} ${evt.createdAt} ${evt.eventType} [${evt.processingResult}] eventId=${evt.eventId} req=v${String(evt.requirementVersion)}${evt.nodeId !== null ? ` node=${evt.nodeId}` : ""}${evt.attemptId !== null ? ` attempt=${evt.attemptId}` : ""}${evt.rejectionReason !== null ? ` reason=${redactText(evt.rejectionReason)}` : ""}`,
      )
      .join("\n") + "\n"
  );
}

export function formatRecoveryHuman(inspection: RecoveryInspectionResult): string {
  const lines: string[] = [
    `Task ID:            ${inspection.taskId}`,
    `Recovery Verdict:   ${inspection.verdict}`,
    `Can Resume:         ${String(inspection.canResume)}`,
    `Task Status:        ${inspection.taskStatus}`,
    `Needs Paid Auth:    ${String(inspection.requiresExplicitPaidAuthorization)}`,
    `Ready Nodes:        [${inspection.nextReadyNodeIds.join(", ")}]`,
    `Writer Lock:        ${inspection.writerLockPresent ? (inspection.writerLockStatus ?? "present") : "none"}`,
    `Summary:            ${redactText(inspection.summary)}`,
  ];
  for (const blocker of inspection.blockers) {
    lines.push(`Blocker:            ${redactText(blocker)}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function runV02AOfflineDemo(options?: {
  readonly evidenceDir?: string;
  readonly stateDbPath?: string;
}): Promise<V02ADemoSummary> {
  const evidenceDir =
    options?.evidenceDir !== undefined
      ? path.resolve(options.evidenceDir)
      : await mkdtemp(path.join(os.tmpdir(), "soloforge-v02a-demo-"));
  const stateDbPath = path.resolve(options?.stateDbPath ?? getDefaultStateDbPath(evidenceDir));
  const designerProfile = createDefaultMockRoleProfile("designer");
  const developerProfile = createDefaultMockRoleProfile("developer");
  const reviewerProfile = createDefaultMockRoleProfile("reviewer");

  // Phase 1: Start persisted offline task and stop after Designer freezes Requirement v1.
  const phase1 = await runPersistentCollabTask({
    designerProfile,
    developerProfile,
    reviewerProfile,
    independencePolicy: "independent_session",
    evidenceBaseDir: evidenceDir,
    stateDbPath,
    maxStagesToExecute: 1,
  });

  const phase1TaskStatus = phase1.detail?.task.status ?? "failed";
  const phase1ReadyNodes = (phase1.detail?.nodes ?? [])
    .filter((n) => n.status === "ready")
    .map((n) => n.nodeKey);

  // Phase 2: Simulate process restart — reopen fresh SQLite connection & inspect recovery.
  const inspectStore = new SqliteStateStore({ dbPath: stateDbPath });
  let recovery: RecoveryInspectionResult;
  try {
    const inspectOrch = new TaskOrchestrator(inspectStore, evidenceDir);
    recovery = await inspectOrch.inspectTaskRecovery(phase1.taskId);
  } finally {
    inspectStore.close();
  }

  // Phase 3: Resume task from persisted SQLite state (runs Developer -> Reviewer without re-running Designer).
  const phase3 = await runPersistentCollabTask({
    taskId: phase1.taskId,
    designerProfile,
    developerProfile,
    reviewerProfile,
    independencePolicy: "independent_session",
    evidenceBaseDir: evidenceDir,
    stateDbPath,
  });

  // Phase 4: Reopen SQLite again after completion to verify persistence, disk SHA-256 integrity, idempotency, and candidate auth.
  const verifyStore = new SqliteStateStore({ dbPath: stateDbPath });
  try {
    const schemaVersion = verifyStore.getSchemaVersion();
    const verifyOrch = new TaskOrchestrator(verifyStore, evidenceDir);
    const finalDetail = verifyOrch.getTaskDetail(phase1.taskId);
    if (finalDetail === null) {
      throw new Error(`Demo task ${phase1.taskId} missing after reopening SQLite.`);
    }
    const allIntegrityValid =
      finalDetail.evidenceIntegrity.length > 0 &&
      finalDetail.evidenceIntegrity.every((check) => check.valid);

    // Replay an already-applied completion event ID to prove persistent deduplication across restarts.
    const appliedAttemptEvent = finalDetail.events.find(
      (e) => e.eventType === "attempt_completed" && e.processingResult === "applied",
    );
    let dupCode: string | null = null;
    if (appliedAttemptEvent !== undefined && appliedAttemptEvent.nodeId !== null && appliedAttemptEvent.attemptId !== null) {
      const dupRes = verifyOrch.submitAttemptCompletion({
        eventId: appliedAttemptEvent.eventId,
        taskId: phase1.taskId,
        requirementVersion: appliedAttemptEvent.requirementVersion,
        nodeId: appliedAttemptEvent.nodeId,
        round: appliedAttemptEvent.round ?? 1,
        attemptId: appliedAttemptEvent.attemptId,
        attemptNo: appliedAttemptEvent.attemptNo ?? 1,
        leaseToken: appliedAttemptEvent.leaseToken ?? "replayed",
        outcome: "completed",
      });
      dupCode = dupRes.failureCode;
    }

    const latestCandidate = finalDetail.candidates[finalDetail.candidates.length - 1];
    const candAuth =
      latestCandidate !== undefined
        ? verifyOrch.verifyCandidateAuthorization(phase1.taskId, latestCandidate.candidateId, {
            requireReviewPass: true,
          })
        : null;

    return {
      demoMode: "v02a_offline_persistence",
      evidenceDir,
      stateDbPath,
      schemaVersion,
      taskId: phase1.taskId,
      phase1PausedAfterDesign: {
        paused: phase1.paused,
        taskStatus: phase1TaskStatus,
        frozenRequirementVersion: finalDetail.task.currentRequirementVersion,
        readyNextNodeKeys: phase1ReadyNodes,
      },
      phase2RestartRecovery: {
        verdict: recovery.verdict,
        canResume: recovery.canResume,
        nextReadyNodeIds: recovery.nextReadyNodeIds,
      },
      phase3ResumedCompletion: {
        taskStatus: finalDetail.task.status,
        collabStatus: phase3.report?.status ?? "paused",
        deliveryEligible: phase3.report?.deliveryEligible ?? false,
        totalAttempts: finalDetail.attempts.length,
        totalCandidates: finalDetail.candidates.length,
        totalEvidences: finalDetail.evidences.length,
        totalEvents: finalDetail.events.length,
      },
      phase4ReopenedVerification: {
        allEvidenceIntegrityValid: allIntegrityValid,
        duplicateEventRejectedCode: dupCode,
        candidateAuthorization: candAuth,
      },
    };
  } finally {
    verifyStore.close();
  }
}

export interface V02BDemoSummary {
  readonly demoMode: "v02b_offline_four_role_loop";
  readonly simulated: true;
  readonly executionMode: "mock";
  readonly verifierIsAgent: false;
  readonly evidenceDir: string;
  readonly stateDbPath: string;
  readonly schemaVersion: number;
  readonly taskId: string;
  readonly report: V02BFourRoleReport;
  readonly reopenedVerification: {
    readonly taskStatus: TaskStatus;
    readonly allEvidenceIntegrityValid: boolean;
    readonly candidateAAuthorized: boolean;
    readonly candidateBAuthorized: boolean;
    readonly duplicateFailureEventCode: string | null;
    readonly round2DevelopNodeCount: number;
    readonly totalAttempts: number;
    readonly totalCandidates: number;
    readonly totalEvidences: number;
    readonly totalEvents: number;
  };
}

export function formatV02BFourRoleReportHuman(report: V02BFourRoleReport): string {
  const lines: string[] = [
    "=== SoloForge V02-B Offline Four-Role Loop Report (SIMULATED / MOCK) ===",
    `Task ID:            ${report.taskId}`,
    `Collab Report ID:   ${report.collabId} (${report.reportPath})`,
    `Workflow / Source:  ${report.workflowMode} | simulated=${String(report.simulated)} | executionMode=${report.executionMode} | verifierIsAgent=${String(report.verifierIsAgent)}`,
    `SQLite DB:          ${report.stateDbPath}`,
    `Evidence Dir:       ${report.evidenceDir}`,
    `Status:             ${report.status} (taskStatus=${report.taskStatus}, localDeliveryEligible=${String(report.deliveryEligible)}${report.failureCode !== null ? `, failureCode=${report.failureCode}` : ""})`,
    `Independence:       policy=${report.requestedIndependencePolicy} level=${report.independence?.effectiveLevel ?? "n/a"} passed=${String(report.independence?.passed ?? false)}`,
    `Requirement / Plan: req=v${String(report.requirementVersion)} baseline=${report.baselineRef} design=${report.designReportPath ?? "(none)"} testPlan=${report.testPlanPath ?? "(none)"} (${report.verificationPlanVersion ?? "n/a"})`,
    `Decision:           ${redactText(report.orchestratorDecision)}`,
  ];
  if (report.reworkHandoff !== null) {
    lines.push(
      "",
      "--- Controlled Rework Handoff (Round 1 -> Round 2) ---",
      `Previous Candidate: ${report.reworkHandoff.previousCandidateId} (digest=${report.reworkHandoff.previousCandidateDigest.slice(0, 12)})`,
      `Failed Criteria:    [${report.reworkHandoff.failedCriteria.join(", ")}] | includesTestSourceCode=${String(report.reworkHandoff.includesTestSourceCode)}`,
      `Minimal Repro:      ${report.reworkHandoff.minimalRepro}`,
      `Expected:           ${report.reworkHandoff.expected}`,
      `Actual:             ${report.reworkHandoff.actual}`,
      `Evidence Refs:      [${report.reworkHandoff.evidenceRefs.join(", ")}]`,
    );
  }
  lines.push("", `--- Candidates (${String(report.candidates.length)}) ---`);
  for (const cand of report.candidates) {
    lines.push(
      `- Round ${String(cand.round)} ${cand.candidateId} status=${cand.status} digest=${cand.candidateDigest.slice(0, 12)} verifyPassed=${String(cand.verificationPassed)} (${cand.verificationTestsSummary ?? "not_run"}) authorized=${String(cand.authorization.authorized)}${cand.failedCriteria.length > 0 ? ` failed=[${cand.failedCriteria.join(", ")}]` : ""}`,
      `    diff=${cand.diffPath} dev=${cand.developerReportPath} verify=${cand.verificationReportPath ?? "(none)"} review=${cand.reviewReportPath ?? "(none)"}`,
    );
  }
  if (report.sanitizedError !== null) {
    lines.push(`Sanitized Error:    ${redactText(report.sanitizedError)}`);
  }
  const diagnostics = [...new Set(report.candidates.flatMap((cand) => cand.diagnostics ?? []))];
  if (diagnostics.length > 0) {
    lines.push("", "--- Diagnostics: Structured Failure Reasons ---");
    for (const diagnostic of diagnostics) {
      lines.push(`- ${redactText(diagnostic)}`);
    }
  }
  if (report.criteriaResults.length > 0) {
    lines.push("", "--- Independent Reviewer Per-Criterion Verdict ---");
    for (const cr of report.criteriaResults) {
      lines.push(`- ${cr.id}: ${cr.status} — ${redactText(cr.evidence)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function runV02BOfflineDemo(options?: {
  readonly evidenceDir?: string;
  readonly stateDbPath?: string;
  readonly independencePolicy?: IndependencePolicy;
  readonly independencePolicyExplicit?: boolean;
}): Promise<V02BDemoSummary> {
  const evidenceDir =
    options?.evidenceDir !== undefined
      ? path.resolve(options.evidenceDir)
      : await mkdtemp(path.join(os.tmpdir(), "soloforge-v02b-demo-"));
  const stateDbPath = path.resolve(options?.stateDbPath ?? getDefaultStateDbPath(evidenceDir));

  const runRes = await runV02BFourRoleTask({
    evidenceBaseDir: evidenceDir,
    evidenceBaseDirExplicit: true,
    stateDbPath,
    independencePolicy: options?.independencePolicy ?? "independent_session",
    independencePolicyExplicit: options?.independencePolicyExplicit === true,
  });
  if (runRes.report === null) {
    throw new Error(`V02-B demo unexpectedly paused without finalizing report (taskId=${runRes.taskId}).`);
  }

  // Reopen SQLite independently to verify persistence, disk SHA-256 integrity, authorization isolation, and replay idempotency.
  const verifyStore = new SqliteStateStore({ dbPath: stateDbPath });
  try {
    const schemaVersion = verifyStore.getSchemaVersion();
    const verifyOrch = new TaskOrchestrator(verifyStore, evidenceDir);
    const detail = verifyOrch.getTaskDetail(runRes.taskId);
    if (detail === null) {
      throw new Error(`V02-B demo task ${runRes.taskId} missing after reopening SQLite.`);
    }
    const allEvidenceIntegrityValid =
      detail.evidenceIntegrity.length > 0 &&
      detail.evidenceIntegrity.every((check) => check.valid);

    const candA = detail.candidates.find((c) => c.round === 1);
    const candB = detail.candidates.find((c) => c.round === 2);
    const authA =
      candA !== undefined
        ? verifyOrch.verifyCandidateAuthorization(runRes.taskId, candA.candidateId, {
            requireVerificationAndReview: true,
          }).authorized
        : false;
    const authB =
      candB !== undefined
        ? verifyOrch.verifyCandidateAuthorization(runRes.taskId, candB.candidateId, {
            requireVerificationAndReview: true,
          }).authorized
        : false;

    // Replay round-1 verify failure event to prove no duplicate round-2 rework node is created.
    const r1VerifyEvent = detail.events.find(
      (e) =>
        e.eventType === "attempt_completed" &&
        e.processingResult === "applied" &&
        e.round === 1 &&
        e.payload["nodeType"] === "verify",
    );
    let dupCode: string | null = null;
    if (
      r1VerifyEvent !== undefined &&
      r1VerifyEvent.nodeId !== null &&
      r1VerifyEvent.attemptId !== null
    ) {
      const replayRes = verifyOrch.submitAttemptCompletion({
        eventId: r1VerifyEvent.eventId,
        taskId: runRes.taskId,
        requirementVersion: r1VerifyEvent.requirementVersion,
        nodeId: r1VerifyEvent.nodeId,
        round: 1,
        attemptId: r1VerifyEvent.attemptId,
        attemptNo: r1VerifyEvent.attemptNo ?? 1,
        leaseToken: r1VerifyEvent.leaseToken ?? "replayed",
        outcome: "completed",
      });
      dupCode = replayRes.failureCode;
    }
    const round2DevelopNodeCount = verifyStore
      .listNodes(runRes.taskId)
      .filter((n) => n.nodeType === "develop" && n.round === 2).length;

    return {
      demoMode: "v02b_offline_four_role_loop",
      simulated: true,
      executionMode: "mock",
      verifierIsAgent: false,
      evidenceDir,
      stateDbPath,
      schemaVersion,
      taskId: runRes.taskId,
      report: runRes.report,
      reopenedVerification: {
        taskStatus: detail.task.status,
        allEvidenceIntegrityValid,
        candidateAAuthorized: authA,
        candidateBAuthorized: authB,
        duplicateFailureEventCode: dupCode,
        round2DevelopNodeCount,
        totalAttempts: detail.attempts.length,
        totalCandidates: detail.candidates.length,
        totalEvidences: detail.evidences.length,
        totalEvents: detail.events.length,
      },
    };
  } finally {
    verifyStore.close();
  }
}

export async function handleTaskCliCommand(flags: TaskCliFlags): Promise<number> {
  const sub = flags.subcommand;
  if (sub === undefined || sub === "--help" || sub === "-h") {
    process.stdout.write(
      [
        "SoloForge V02-A / V02-B / V02-C Persistent Task Orchestration CLI",
        "",
        "Usage:",
        "  node dist/src/cli.js task demo [--evidence-dir <dir>] [--state-db <file>] [--json]",
        "  node dist/src/cli.js task demo-v02b [--evidence-dir <dir>] [--state-db <file>] [--json]",
        "  node dist/src/cli.js task demo-v02c [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task create [--requirement <text>] [--workflow-mode collab_v01|fan_in_verify|four_role_v02b|four_role_v02c] [--scenario <v02c-scenario>] [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task run [--task-id <id>] [--workflow-mode collab_v01|four_role_v02b|four_role_v02c] [--v02c-scenario <name>] [--limit-stage-ms <ms>] [--limit-task-ms <ms>] [--limit-rework <n>] [--max-role-starts <n>] [--limit-safe-retries <n>] [--max-stages <n>] [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task list [--status <status>] [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task show <taskId> [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task events <taskId> [--after-seq <n>] [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task inspect <taskId> [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task resume <taskId> [--max-stages <n>] [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task cancel <taskId> [--reason <text>] [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task decisions <taskId> [--state-db <file>] [--evidence-dir <dir>] [--json]",
        "  node dist/src/cli.js task decide <taskId> --decision-id <id> --option <option> [--state-db <file>] [--evidence-dir <dir>] [--json]",
      ].join("\n") + "\n",
    );
    return 0;
  }

  if (sub === "demo-v02b") {
    const summary = await runV02BOfflineDemo({
      ...(flags.evidenceBaseDirExplicit === true ? { evidenceDir: flags.evidenceBaseDir } : {}),
      ...(flags.stateDbPath !== undefined ? { stateDbPath: flags.stateDbPath } : {}),
      ...(flags.independencePolicyExplicit === true
        ? { independencePolicy: flags.independencePolicy, independencePolicyExplicit: true }
        : {}),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(formatV02BFourRoleReportHuman(summary.report));
      process.stdout.write(
        [
          "",
          "--- Reopened SQLite Independent Check ---",
          `Schema Version:     v${String(summary.schemaVersion)} | taskStatus=${summary.reopenedVerification.taskStatus}`,
          `Disk Integrity:     allEvidenceIntegrityValid=${String(summary.reopenedVerification.allEvidenceIntegrityValid)}`,
          `Candidate Auth:     A=${String(summary.reopenedVerification.candidateAAuthorized)} (must be false), B=${String(summary.reopenedVerification.candidateBAuthorized)} (must be true)`,
          `Idempotent Replay:  dupEventCode=${String(summary.reopenedVerification.duplicateFailureEventCode)} round2DevelopNodes=${String(summary.reopenedVerification.round2DevelopNodeCount)}`,
          `Persisted Counts:   attempts=${String(summary.reopenedVerification.totalAttempts)} candidates=${String(summary.reopenedVerification.totalCandidates)} evidences=${String(summary.reopenedVerification.totalEvidences)} events=${String(summary.reopenedVerification.totalEvents)}`,
          "",
        ].join("\n"),
      );
    }
    const ok =
      summary.report.status === "passed" &&
      summary.report.deliveryEligible === true &&
      summary.reopenedVerification.taskStatus === "ready_for_delivery" &&
      summary.reopenedVerification.allEvidenceIntegrityValid === true &&
      summary.reopenedVerification.candidateAAuthorized === false &&
      summary.reopenedVerification.candidateBAuthorized === true &&
      summary.reopenedVerification.duplicateFailureEventCode === "duplicate_event_id" &&
      summary.reopenedVerification.round2DevelopNodeCount === 1;
    return ok ? 0 : 1;
  }

  if (sub === "demo-v02c") {
    const summary: V02CDemoSummary = await runV02COfflineDemo({
      ...(flags.evidenceBaseDirExplicit === true ? { evidenceDir: flags.evidenceBaseDir } : {}),
      ...(flags.stateDbPath !== undefined ? { stateDbPath: flags.stateDbPath } : {}),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          "=== SoloForge V02-C Offline Demo (disagreements, local decisions, execution limits) ===",
          `Evidence Dir:     ${summary.evidenceDir}`,
          `Schema Version:   v${String(summary.schemaVersion)} + V02-C addon v${String(summary.addonSchemaVersion)}`,
          `Source:           simulated=${String(summary.simulated)} mode=${summary.executionMode} verifierIsAgent=${String(summary.verifierIsAgent)}`,
          `Progress Queries: ${String(summary.progressQueryCount)}`,
          "",
          ...summary.scenarios.map(
            (item) =>
              `- ${item.scenario}: status=${item.status} task=${item.taskStatus} failure=${item.failureCode ?? "(none)"} delivery=${String(item.deliveryEligible)} roles=${String(item.roleStarts)} rework=${String(item.developerReworkRounds)} verifyRuns=${String(item.programmaticVerifications)} retries=${String(item.safeRetryAttempts)} elapsedMs=${String(item.elapsedExecutionMs)}`,
          ),
          "",
          `Reopened SQLite:  taskStatus=${summary.reopenedVerification.taskStatus} evidenceIntegrity=${String(summary.reopenedVerification.allEvidenceIntegrityValid)} finalAuthorized=${String(summary.reopenedVerification.finalCandidateAuthorized)} oldEvidenceInvalidated=${String(summary.reopenedVerification.oldVersionEvidenceInvalidated)} decisionResolved=${String(summary.reopenedVerification.pendingDecisionResolved)}`,
          `All Expected:     ${String(summary.allExpectedBehaviorsObserved)}`,
        ].join("\n") + "\n",
      );
    }
    return summary.allExpectedBehaviorsObserved ? 0 : 1;
  }

  if (sub === "demo") {
    const summary = await runV02AOfflineDemo({
      ...(flags.evidenceBaseDir !== path.resolve(process.cwd(), ".soloforge", "runs")
        ? { evidenceDir: flags.evidenceBaseDir }
        : {}),
      ...(flags.stateDbPath !== undefined ? { stateDbPath: flags.stateDbPath } : {}),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      const lines = [
        "=== SoloForge V02-A Offline Persistence & Reliable Handoff Demo ===",
        `Task ID:              ${summary.taskId}`,
        `SQLite DB:            ${summary.stateDbPath} (schema v${String(summary.schemaVersion)})`,
        `Evidence Dir:         ${summary.evidenceDir}`,
        `Phase 1 (Design):     paused=${String(summary.phase1PausedAfterDesign.paused)} taskStatus=${summary.phase1PausedAfterDesign.taskStatus} nextReady=[${summary.phase1PausedAfterDesign.readyNextNodeKeys.join(", ")}]`,
        `Phase 2 (Restart):    verdict=${summary.phase2RestartRecovery.verdict} canResume=${String(summary.phase2RestartRecovery.canResume)} readyNodes=${String(summary.phase2RestartRecovery.nextReadyNodeIds.length)}`,
        `Phase 3 (Resume):     taskStatus=${summary.phase3ResumedCompletion.taskStatus} collab=${summary.phase3ResumedCompletion.collabStatus} deliveryEligible=${String(summary.phase3ResumedCompletion.deliveryEligible)}`,
        `Persisted Counts:     attempts=${String(summary.phase3ResumedCompletion.totalAttempts)} candidates=${String(summary.phase3ResumedCompletion.totalCandidates)} evidences=${String(summary.phase3ResumedCompletion.totalEvidences)} events=${String(summary.phase3ResumedCompletion.totalEvents)}`,
        `Phase 4 (Re-verify):  diskIntegrityOk=${String(summary.phase4ReopenedVerification.allEvidenceIntegrityValid)} dupEventCode=${String(summary.phase4ReopenedVerification.duplicateEventRejectedCode)} candidateAuthorized=${String(summary.phase4ReopenedVerification.candidateAuthorization?.authorized ?? false)}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    const ok =
      summary.phase1PausedAfterDesign.paused &&
      summary.phase2RestartRecovery.canResume &&
      summary.phase3ResumedCompletion.taskStatus === "ready_for_delivery" &&
      summary.phase3ResumedCompletion.deliveryEligible &&
      summary.phase4ReopenedVerification.allEvidenceIntegrityValid &&
      summary.phase4ReopenedVerification.duplicateEventRejectedCode === "duplicate_event_id" &&
      summary.phase4ReopenedVerification.candidateAuthorization?.authorized === true;
    return ok ? 0 : 1;
  }

  const dbPath = resolveDbPath(flags);

  if (sub === "create") {
    const workflowMode = flags.workflowMode ?? "collab_v01";
    if (!isWorkflowMode(workflowMode)) {
      throw new Error(`Invalid --workflow-mode: ${String(workflowMode)}`);
    }
    if (workflowMode === "four_role_v02b") {
      const fixedRequirementCheck = validateV02BFixedRequirement(
        flags.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT,
      );
      if (!fixedRequirementCheck.ok) {
        throw new Error(fixedRequirementCheck.reason);
      }
    }
    if (workflowMode === "four_role_v02c") {
      const rawRequirement = flags.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT;
      const fixedRequirementCheck = validateV02BFixedRequirement(rawRequirement);
      if (!fixedRequirementCheck.ok) throw new Error(fixedRequirementCheck.reason);
      const scenario: V02CScenario = flags.v02cScenario ?? "normal";
      const profileRes = resolveV02CScenarioProfile({
        scenario,
        limits: readV02CLimitOverrides(flags),
      });
      if (!profileRes.ok) throw new Error(profileRes.reason);
      const workspaceKey = flags.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
      const resolvedEvidenceDir = path.resolve(flags.evidenceBaseDir);
      const independencePolicy: IndependencePolicy =
        flags.independencePolicyExplicit === true
          ? flags.independencePolicy
          : scenario === "strict_independence"
            ? "strict_cross_model"
            : "independent_session";
      const baselineRef = computeDeliveryRecordsBaselineRef();
      const configSnapshot = buildV02CConfigSnapshot({
        customTaskId: flags.taskId !== undefined,
        workspaceKey,
        evidenceDir: resolvedEvidenceDir,
        independencePolicy,
        timeoutMs: flags.timeoutMs ?? 15_000,
        baselineRef,
        scenario,
        limits: profileRes.limits,
        faults: profileRes.faults,
      });
      const resolvedDbPath = path.resolve(flags.stateDbPath ?? getDefaultStateDbPath(resolvedEvidenceDir));
      const store = new SqliteStateStore({ dbPath: resolvedDbPath });
      try {
        const orchestrator = new V02COrchestrator(store, resolvedEvidenceDir);
        const created = orchestrator.createTask({
          taskId: flags.taskId ?? `task-v02c-${randomUUID().slice(0, 12)}`,
          workspaceKey,
          baselineRef,
          rawRequirement,
          configSnapshot,
          evidenceDir: resolvedEvidenceDir,
          limits: profileRes.limits,
        });
        const payload = { stateDbPath: resolvedDbPath, ...created };
        if (flags.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        else {
          process.stdout.write(
            `Created V02-C task ${created.task.taskId} (status=${created.task.status}, scenario=${scenario}, db=${resolvedDbPath}, initialNodes=${created.initialNodes.map((node) => node.nodeKey).join(", ")})\n`,
          );
        }
        return 0;
      } finally {
        store.close();
      }
    }
    const workspaceKey = flags.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
    const resolvedEvidenceDir = path.resolve(flags.evidenceBaseDir);
    const store = new SqliteStateStore({ dbPath });
    try {
      const orchestrator = new TaskOrchestrator(store, flags.evidenceBaseDir);
      let configSnapshot: Readonly<Record<string, unknown>>;
      let baselineRef: string | undefined;
      let defaultReq =
        "Fix removeEmptyTags(tags) in src/tags.mjs so empty/whitespace tags are removed while preserving order and duplicates.";
      if (workflowMode === "four_role_v02b") {
        baselineRef = computeDeliveryRecordsBaselineRef();
        defaultReq = V02B_DEFAULT_RAW_REQUIREMENT;
        const effectivePolicy: IndependencePolicy =
          flags.independencePolicyExplicit === true
            ? flags.independencePolicy
            : "independent_session";
        configSnapshot = buildV02BConfigSnapshot({
          workspaceKey,
          evidenceDir: resolvedEvidenceDir,
          independencePolicy: effectivePolicy,
          timeoutMs: flags.timeoutMs ?? 15_000,
          baselineRef,
        });
      } else {
        const { designerProfile, developerProfile, reviewerProfile, effectiveIndependencePolicy } =
          await resolveTaskRoleProfiles(flags);
        configSnapshot = buildSanitizedConfigSnapshot({
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: effectiveIndependencePolicy,
          workflowMode,
          workspaceKey,
          evidenceDir: resolvedEvidenceDir,
          ...(flags.guidelines !== undefined ? { projectGuidelines: flags.guidelines } : {}),
        });
      }
      const created = orchestrator.createTask({
        ...(flags.taskId !== undefined ? { taskId: flags.taskId } : {}),
        collabId: null,
        workflowMode,
        workspaceKey,
        ...(baselineRef !== undefined ? { baselineRef } : {}),
        rawRequirement: flags.requirement ?? defaultReq,
        configSnapshot,
        evidenceDir: resolvedEvidenceDir,
      });
      const payload = { stateDbPath: dbPath, ...created };
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Created task ${created.task.taskId} (status=${created.task.status}, db=${dbPath}, initialNodes=${created.initialNodes.map((n) => n.nodeKey).join(", ")})\n`,
        );
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === "resume") {
    const targetTaskId = flags.positional[0] ?? flags.taskId;
    if (targetTaskId === undefined || targetTaskId.trim().length === 0) {
      throw new Error("Missing <taskId> argument for task resume command.");
    }
    const persistedTask = readPersistedTaskIfExists(dbPath, targetTaskId);
    const effectiveEvidenceDir =
      flags.evidenceBaseDirExplicit === true
        ? flags.evidenceBaseDir
        : (persistedTask?.evidenceDir ?? flags.evidenceBaseDir);
    if (flags.testerConfigPath && persistedTask?.workflowMode !== "four_role_v02c")
      throw new Error("--tester-config requires a four_role_v02c task.");
    if (persistedTask?.workflowMode === "four_role_v02c") {
      if (flags.workflowMode !== undefined && flags.workflowMode !== "four_role_v02c") {
        throw new Error(
          `Resume --workflow-mode (${flags.workflowMode}) conflicts with persisted task workflowMode (four_role_v02c).`,
        );
      }
      const limitOverrides = readV02CLimitOverrides(flags);
      const result: V02CRunResult = await resumeV02CFourRoleTask({
        ...await externalRoleOptions(flags, persistedTask),
        taskId: targetTaskId,
        evidenceBaseDir: effectiveEvidenceDir,
        evidenceBaseDirExplicit: flags.evidenceBaseDirExplicit === true,
        stateDbPath: dbPath,
        ...(flags.v02cScenario !== undefined ? { scenario: flags.v02cScenario } : {}),
        ...(hasV02CLimitOverrides(flags) ? { limits: limitOverrides } : {}),
        ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
        workspaceKeyExplicit: flags.workspaceKeyExplicit === true,
        ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
        ...(flags.independencePolicyExplicit === true
          ? { independencePolicy: flags.independencePolicy, independencePolicyExplicit: true }
          : {}),
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs, timeoutMsExplicit: true } : {}),
        ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        ...(flags.signal !== undefined ? { signal: flags.signal } : {}),
      });
      if (flags.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.report !== null) process.stdout.write(formatV02CFourRoleReportHuman(result.report));
      else if (result.detail !== null) process.stdout.write(formatTaskDetailHuman(result.detail));
      else process.stdout.write(`Task ${result.taskId}: paused\n`);
      if (result.paused) return 0;
      return result.report !== null && result.report.status === "passed" && result.report.deliveryEligible ? 0 : 1;
    }
    if (persistedTask?.workflowMode === "four_role_v02b") {
      if (flags.workflowMode !== undefined && flags.workflowMode !== "four_role_v02b") {
        throw new Error(
          `Resume --workflow-mode (${flags.workflowMode}) conflicts with persisted task workflowMode (four_role_v02b).`,
        );
      }
      const result: V02BRunResult = await resumeV02BFourRoleTask({
        taskId: targetTaskId,
        evidenceBaseDir: effectiveEvidenceDir,
        evidenceBaseDirExplicit: flags.evidenceBaseDirExplicit === true,
        stateDbPath: dbPath,
        ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
        workspaceKeyExplicit: flags.workspaceKeyExplicit === true,
        ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
        ...(flags.independencePolicyExplicit === true
          ? { independencePolicy: flags.independencePolicy, independencePolicyExplicit: true }
          : {}),
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs, timeoutMsExplicit: true } : {}),
        ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        ...(flags.signal !== undefined ? { signal: flags.signal } : {}),
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.report !== null) {
        process.stdout.write(formatV02BFourRoleReportHuman(result.report));
      } else if (result.detail !== null) {
        process.stdout.write(formatTaskDetailHuman(result.detail));
      } else {
        process.stdout.write(`Task ${result.taskId}: paused\n`);
      }
      if (result.paused) {
        return 0;
      }
      return result.report !== null && result.report.status === "passed" && result.report.deliveryEligible ? 0 : 1;
    }
    const { designerProfile, developerProfile, reviewerProfile, effectiveIndependencePolicy } =
      await resolveTaskRoleProfiles(flags, persistedTask);
    const result: PersistentCollabResult = await resumePersistentCollabTask({
      taskId: targetTaskId,
      designerProfile,
      developerProfile,
      reviewerProfile,
      independencePolicy: effectiveIndependencePolicy,
      independencePolicyExplicit: flags.independencePolicyExplicit === true,
      evidenceBaseDir: effectiveEvidenceDir,
      evidenceBaseDirExplicit: flags.evidenceBaseDirExplicit === true,
      stateDbPath: dbPath,
      ...(flags.workflowMode !== undefined ? { workflowMode: flags.workflowMode } : {}),
      ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
      workspaceKeyExplicit: flags.workspaceKeyExplicit === true,
      ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
      ...(flags.guidelines !== undefined ? { projectGuidelines: flags.guidelines } : {}),
      ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
      developerMockScenario: flags.scenario,
      ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
      explicitRealExecutionAuthorized: flags.allowRealExecution,
      ...(flags.signal !== undefined ? { signal: flags.signal } : {}),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.detail !== null) {
      process.stdout.write(formatTaskDetailHuman(result.detail));
    } else {
      process.stdout.write(`Task ${result.taskId}: status=${result.report?.status ?? "paused"}\n`);
    }
    if (result.paused) {
      return 0;
    }
    return result.report !== null && result.report.status === "passed" && result.report.deliveryEligible ? 0 : 1;
  }

  if (sub === "run") {
    if (flags.workflowMode !== undefined) {
      if (!isWorkflowMode(flags.workflowMode)) {
        throw new Error(`Invalid --workflow-mode: ${String(flags.workflowMode)}`);
      }
      if (
        flags.workflowMode !== "collab_v01" &&
        flags.workflowMode !== "four_role_v02b" &&
        flags.workflowMode !== "four_role_v02c"
      ) {
        throw new Error(
          `Workflow mode "${flags.workflowMode}" is not executable by "task run" (role_not_implemented; test_plan/verify executors are not yet implemented). Refusing to silently switch to "collab_v01".`,
        );
      }
    }
    const persistedTask =
      flags.taskId !== undefined ? readPersistedTaskIfExists(dbPath, flags.taskId) : null;
    const effectiveEvidenceDir =
      flags.evidenceBaseDirExplicit === true
        ? flags.evidenceBaseDir
        : (persistedTask?.evidenceDir ?? flags.evidenceBaseDir);
    const isFourRoleV02C =
      flags.workflowMode === "four_role_v02c" ||
      (flags.workflowMode === undefined && persistedTask?.workflowMode === "four_role_v02c");
    if (flags.testerConfigPath && !isFourRoleV02C)
      throw new Error("--tester-config requires --workflow-mode four_role_v02c.");
    if (isFourRoleV02C) {
      const limitOverrides = readV02CLimitOverrides(flags);
      const result: V02CRunResult = await runV02CFourRoleTask({
        ...await externalRoleOptions(flags, persistedTask),
        ...(flags.taskId !== undefined ? { taskId: flags.taskId } : {}),
        evidenceBaseDir: effectiveEvidenceDir,
        evidenceBaseDirExplicit: flags.evidenceBaseDirExplicit === true,
        stateDbPath: dbPath,
        ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
        workspaceKeyExplicit: flags.workspaceKeyExplicit === true,
        ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
        ...(flags.v02cScenario !== undefined ? { scenario: flags.v02cScenario } : {}),
        ...(flags.independencePolicyExplicit === true
          ? { independencePolicy: flags.independencePolicy, independencePolicyExplicit: true }
          : {}),
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs, timeoutMsExplicit: true } : {}),
        ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
        ...(hasV02CLimitOverrides(flags) ? { limits: limitOverrides } : {}),
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        ...(flags.signal !== undefined ? { signal: flags.signal } : {}),
      });
      if (flags.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.report !== null) process.stdout.write(formatV02CFourRoleReportHuman(result.report));
      else if (result.detail !== null) process.stdout.write(formatTaskDetailHuman(result.detail));
      else process.stdout.write(`Task ${result.taskId}: paused\n`);
      if (result.paused) return 0;
      return result.report !== null && result.report.status === "passed" && result.report.deliveryEligible ? 0 : 1;
    }
    const isFourRoleV02B =
      flags.workflowMode === "four_role_v02b" ||
      (flags.workflowMode === undefined && persistedTask?.workflowMode === "four_role_v02b");
    if (isFourRoleV02B) {
      const result: V02BRunResult = await runV02BFourRoleTask({
        ...(flags.taskId !== undefined ? { taskId: flags.taskId } : {}),
        evidenceBaseDir: effectiveEvidenceDir,
        evidenceBaseDirExplicit: flags.evidenceBaseDirExplicit === true,
        stateDbPath: dbPath,
        ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
        workspaceKeyExplicit: flags.workspaceKeyExplicit === true,
        ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
        independencePolicy:
          flags.independencePolicyExplicit === true
            ? flags.independencePolicy
            : "independent_session",
        independencePolicyExplicit: flags.independencePolicyExplicit === true,
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs, timeoutMsExplicit: true } : {}),
        ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        ...(flags.signal !== undefined ? { signal: flags.signal } : {}),
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.report !== null) {
        process.stdout.write(formatV02BFourRoleReportHuman(result.report));
      } else if (result.detail !== null) {
        process.stdout.write(formatTaskDetailHuman(result.detail));
      } else {
        process.stdout.write(`Task ${result.taskId}: paused\n`);
      }
      if (result.paused) {
        return 0;
      }
      return result.report !== null && result.report.status === "passed" && result.report.deliveryEligible ? 0 : 1;
    }
    const { designerProfile, developerProfile, reviewerProfile, effectiveIndependencePolicy } =
      await resolveTaskRoleProfiles(flags, persistedTask);
    const result: PersistentCollabResult = await runPersistentCollabTask({
      ...(flags.taskId !== undefined ? { taskId: flags.taskId } : {}),
      designerProfile,
      developerProfile,
      reviewerProfile,
      independencePolicy: effectiveIndependencePolicy,
      independencePolicyExplicit: flags.independencePolicyExplicit === true,
      evidenceBaseDir: effectiveEvidenceDir,
      evidenceBaseDirExplicit: flags.evidenceBaseDirExplicit === true,
      stateDbPath: dbPath,
      ...(flags.workflowMode !== undefined ? { workflowMode: flags.workflowMode } : {}),
      ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
      workspaceKeyExplicit: flags.workspaceKeyExplicit === true,
      ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
      ...(flags.guidelines !== undefined ? { projectGuidelines: flags.guidelines } : {}),
      ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
      developerMockScenario: flags.scenario,
      ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
      explicitRealExecutionAuthorized: flags.allowRealExecution,
      ...(flags.signal !== undefined ? { signal: flags.signal } : {}),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.detail !== null) {
      process.stdout.write(formatTaskDetailHuman(result.detail));
    } else {
      process.stdout.write(`Task ${result.taskId}: status=${result.report?.status ?? "paused"}\n`);
    }
    if (result.paused) {
      return 0;
    }
    return result.report !== null && result.report.status === "passed" && result.report.deliveryEligible ? 0 : 1;
  }

  if (sub === "list") {
    if (!existsSync(dbPath)) {
      if (flags.json) {
        process.stdout.write("[]\n");
      } else {
        process.stdout.write(formatTaskListHuman([]));
      }
      return 0;
    }
    const store = new SqliteStateStore({ dbPath });
    try {
      const orchestrator = new TaskOrchestrator(store, flags.evidenceBaseDir);
      if (flags.statusFilter !== undefined && !isTaskStatus(flags.statusFilter)) {
        throw new Error(`Invalid --status value: ${String(flags.statusFilter)}`);
      }
      const tasks = orchestrator.listTasks({
        ...(flags.statusFilter !== undefined ? { status: flags.statusFilter } : {}),
        ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(tasks, null, 2)}\n`);
      } else {
        process.stdout.write(formatTaskListHuman(tasks));
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === "show") {
    const taskId = flags.positional[0] ?? flags.taskId;
    if (taskId === undefined) {
      throw new Error("Missing <taskId> argument for task show command.");
    }
    if (!existsSync(dbPath)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const store = new SqliteStateStore({ dbPath });
    try {
      const task = store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (
        flags.evidenceBaseDirExplicit === true &&
        path.resolve(flags.evidenceBaseDir) !== path.resolve(task.evidenceDir)
      ) {
        throw new Error(
          `Show --evidence-dir (${path.resolve(flags.evidenceBaseDir)}) conflicts with persisted task evidenceDir (${path.resolve(task.evidenceDir)}).`,
        );
      }
      const orchestrator = new TaskOrchestrator(store, path.resolve(task.evidenceDir));
      const detail = orchestrator.getTaskDetail(taskId);
      if (detail === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
      } else {
        process.stdout.write(formatTaskDetailHuman(detail));
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === "events") {
    const taskId = flags.positional[0] ?? flags.taskId;
    if (taskId === undefined) {
      throw new Error("Missing <taskId> argument for task events command.");
    }
    if (!existsSync(dbPath)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const store = new SqliteStateStore({ dbPath });
    try {
      const orchestrator = new TaskOrchestrator(store, flags.evidenceBaseDir);
      if (store.getTask(taskId) === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const events = orchestrator.listEvents(taskId, flags.afterSeq ?? 0);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(events, null, 2)}\n`);
      } else {
        process.stdout.write(formatEventsHuman(events));
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === "inspect") {
    const taskId = flags.positional[0] ?? flags.taskId;
    if (taskId === undefined) {
      throw new Error("Missing <taskId> argument for task inspect command.");
    }
    rejectRealRepositoryPath(flags.repoPath);
    if (!existsSync(dbPath)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const store = new SqliteStateStore({ dbPath });
    try {
      const task = store.getTask(taskId);
      if (task === null) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (
        flags.evidenceBaseDirExplicit === true &&
        path.resolve(flags.evidenceBaseDir) !== path.resolve(task.evidenceDir)
      ) {
        throw new Error(
          `Inspect --evidence-dir (${path.resolve(flags.evidenceBaseDir)}) conflicts with persisted task evidenceDir (${path.resolve(task.evidenceDir)}); refusing to inspect with mismatched directory.`,
        );
      }
      if (
        flags.workspaceKeyExplicit === true &&
        flags.workspaceKey !== undefined &&
        flags.workspaceKey !== task.workspaceKey
      ) {
        throw new Error(
          `Inspect --workspace-key (${flags.workspaceKey}) conflicts with persisted task workspaceKey (${task.workspaceKey}); refusing to inspect with mismatched workspace.`,
        );
      }
      const inspection = task.workflowMode === "four_role_v02c"
        ? new V02COrchestrator(store, path.resolve(task.evidenceDir)).inspectRecovery(taskId)
        : await new TaskOrchestrator(store, path.resolve(task.evidenceDir)).inspectTaskRecovery(taskId);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`);
      } else {
        process.stdout.write(formatRecoveryHuman(inspection));
      }
      return inspection.canResume || inspection.verdict === "already_terminal" ? 0 : 1;
    } finally {
      store.close();
    }
  }

  if (sub === "decisions") {
    const taskId = flags.positional[0] ?? flags.taskId;
    if (taskId === undefined) throw new Error("Missing <taskId> argument for task decisions command.");
    if (!existsSync(dbPath)) throw new Error(`Task not found: ${taskId}`);
    const store = new SqliteStateStore({ dbPath });
    try {
      const task = store.getTask(taskId);
      if (task === null) throw new Error(`Task not found: ${taskId}`);
      const orchestrator = new V02COrchestrator(store, path.resolve(task.evidenceDir));
      const decisions = orchestrator.refreshDecisions(taskId);
      const pending = decisions.filter((item) => item.status === "pending").at(-1) ?? null;
      const payload = {
        taskId,
        taskStatus: store.getTask(taskId)?.status ?? task.status,
        checkedAt: new Date().toISOString(),
        pendingDecisionId: pending?.decisionId ?? null,
        decisions,
      };
      if (flags.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      else {
        const lines = [`Task ${taskId}: ${String(decisions.length)} decision(s), pending=${pending?.decisionId ?? "(none)"}`];
        for (const item of decisions) {
          const sourceMeta = [item.sourceRole, item.stageType, item.round !== null ? `r${String(item.round)}` : null]
            .filter((part): part is string => part !== null)
            .join("/");
          lines.push(
            `- ${item.decisionId} [${item.status}]${sourceMeta.length > 0 ? ` source=${sourceMeta}` : ""} req=v${String(item.requirementVersion)} candidate=${item.candidateId ?? "(none)"} expires=${item.expiresAt} chosen=${item.chosenOption ?? "(none)"} resultingReq=${item.resultingRequirementVersion === null ? "(none)" : `v${String(item.resultingRequirementVersion)}`}${item.userNote !== null ? ` note=${redactText(item.userNote)}` : ""}`,
          );
          if (item.status === "pending") {
            lines.push(`  Q: ${redactText(item.question)}`);
            for (const option of item.options) {
              lines.push(`  - ${option.option}${option.recommended ? " (recommended)" : ""}: ${redactText(option.label)} | ${redactText(option.impact)}`);
            }
          }
        }
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === "decide") {
    const taskId = flags.positional[0] ?? flags.taskId;
    if (taskId === undefined) throw new Error("Missing <taskId> argument for task decide command.");
    if (flags.decisionId === undefined || flags.decisionOption === undefined) {
      throw new Error("task decide requires both --decision-id <id> and --option <option>.");
    }
    if (!existsSync(dbPath)) throw new Error(`Task not found: ${taskId}`);
    const store = new SqliteStateStore({ dbPath });
    try {
      const task = store.getTask(taskId);
      const evidenceDir = task !== null ? path.resolve(task.evidenceDir) : path.resolve(flags.evidenceBaseDir);
      const orchestrator = new V02COrchestrator(store, evidenceDir);
      const result = orchestrator.decide({
        taskId,
        decisionId: flags.decisionId,
        option: flags.decisionOption,
        ...(flags.decisionNote !== undefined ? { note: flags.decisionNote } : {}),
      });
      if (flags.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else {
        process.stdout.write(
          `Decision ${flags.decisionId} on task ${taskId}: accepted=${String(result.accepted)} idempotent=${String(result.idempotent)}${result.failureCode !== null ? ` failureCode=${result.failureCode}` : ""} resultingRequirementVersion=${result.resultingRequirementVersion === null ? "(none)" : `v${String(result.resultingRequirementVersion)}`}\n${redactText(result.reason)}\n`,
        );
      }
      return result.accepted ? 0 : 1;
    } finally {
      store.close();
    }
  }

  if (sub === "cancel") {
    const taskId = flags.positional[0] ?? flags.taskId;
    if (taskId === undefined) {
      throw new Error("Missing <taskId> argument for task cancel command.");
    }
    if (!existsSync(dbPath)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const store = new SqliteStateStore({ dbPath });
    try {
      const persistedTask = store.getTask(taskId);
      if (persistedTask?.workflowMode === "four_role_v02c") {
        const orchestrator = new V02COrchestrator(store, path.resolve(persistedTask.evidenceDir));
        const cancelReason = flags.reason ?? "Cancelled via CLI.";
        let result = orchestrator.cancelTask(taskId, cancelReason);
        if (result.cancellationState === "cancelling") {
          const deadline = Date.now() + (flags.timeoutMs ?? 15_000);
          while (Date.now() < deadline && !flags.signal?.aborted) {
            await new Promise<void>((resolve) => setTimeout(resolve, 50));
            const latest = store.getTask(taskId);
            if (latest === null) break;
            if (latest.status === "cancelled") {
              result = {
                ...result,
                cancelled: true,
                cancellationState: "cancelled",
                task: latest,
                reason: latest.statusReason ?? cancelReason,
                preservedEvidenceCount: store.listEvidences(taskId).length,
              };
              break;
            }
            if (latest.status === "needs_inspection") {
              result = {
                ...result,
                cancelled: false,
                cancellationState: "needs_inspection",
                task: latest,
                reason: latest.statusReason ?? "Cancellation exit was not confirmed; inspection required.",
                preservedEvidenceCount: store.listEvidences(taskId).length,
              };
              break;
            }
          }
        }
        const payload = { ...result, task: result.task };
        if (flags.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        else process.stdout.write(`Cancel task ${taskId} (state=${result.cancellationState}, preservedEvidences=${String(result.preservedEvidenceCount)}): ${redactText(result.reason)}\n`);
        return result.cancellationState === "cancelled" ? 0 : 1;
      }
      const orchestrator = new TaskOrchestrator(store, flags.evidenceBaseDir);
      const cancelReason = flags.reason ?? "Cancelled via CLI.";
      let result = orchestrator.cancelTask(taskId, cancelReason);

      // P1-2: Wait for remote executor process to reap child group, confirm exit, and finalize cancellation.
      if (result.cancellationState === "cancelling") {
        const waitTimeoutMs = flags.timeoutMs ?? 15_000;
        const deadline = Date.now() + waitTimeoutMs;
        while (Date.now() < deadline && !flags.signal?.aborted) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          const latestTask = store.getTask(taskId);
          if (latestTask === null) {
            break;
          }
          const preservedEvidenceCount = store.listEvidences(taskId).length;
          if (latestTask.status === "cancelled") {
            result = {
              cancelled: true,
              alreadyCancelled: false,
              cancellationRequested: true,
              cancellationState: "cancelled",
              activeHolderPid: null,
              task: latestTask,
              preservedEvidenceCount,
              reason: latestTask.statusReason ?? cancelReason,
            };
            break;
          }
          if (latestTask.status === "needs_inspection") {
            result = {
              cancelled: false,
              alreadyCancelled: false,
              cancellationRequested: true,
              cancellationState: "needs_inspection",
              activeHolderPid: result.activeHolderPid,
              task: latestTask,
              preservedEvidenceCount,
              reason:
                latestTask.statusReason ??
                "Cancellation ended with unconfirmed process exit; manual inspection required.",
            };
            break;
          }
          if (result.activeHolderPid !== null && !isPidAlive(result.activeHolderPid)) {
            // Re-read the persisted lease and attempts before changing recovery state.
            await orchestrator.inspectTaskRecovery(taskId);
          }
        }
      }

      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Cancel task ${result.task.taskId} (state=${result.cancellationState}, preservedEvidences=${String(result.preservedEvidenceCount)}): ${result.reason}\n`,
        );
      }
      return result.cancellationState === "cancelled" ? 0 : 1;
    } finally {
      store.close();
    }
  }

  throw new Error(`Unknown task subcommand: ${sub}`);
}
