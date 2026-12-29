import type { createStageBudget, FinalReportInput } from "../stageBudget.js";
import { type prepareRoles, RoleFailure } from "../../roles/executor.js";
import type { SqliteStateStore } from "../../storage/stateStore.js";
import type {
  CandidateRecord, ExecutionAttemptRecord, ExecutionNodeRecord, EvidenceRecord, TaskRecord,
  RequirementVersionRecord,
} from "../../storage/stateTypes.js";
import { type V02COrchestrator, type V02CAttemptTelemetry, type V02CDecisionPauseAction } from "./orchestrator.js";
import type {
  SupervisedRepositoryRunInput, V02CClock, V02CFaults, V02CResolvedDecisionConclusion,
  V02CRunOptions, V02CRunResult, V02CScenario, V02CStageHookInfo,
} from "./types.js";
import { type AgentRole, type IndependencePolicy, type RoleParticipantSummary } from "../../types.js";
import { type V03CIsolatedProjectConfig } from "../../workspace/isolatedWorkspace.js";
import { type ProjectProfileTaskBinding } from "../../verification/projectProfileVerifier.js";
import type { isolatedScenario } from "../../scenarios/isolated.js";

import type { ProjectProfileOfflineRoleProvider } from "../../verification/projectProfileVerifier.js";
export class V02CRunCancelled extends Error {}

export function assertSupervisedAuthorization(run: SupervisedRepositoryRunInput | null | undefined): void {
  if (run && (!run.hostAuthorized || !run.isAuthorized())) {
    throw new RoleFailure("supervised_delivery_authorization_revoked", "受控执行授权已撤销，停止后续调度。", false, true);
  }
}

interface RunContext {
  readonly clock: V02CClock;
  readonly store: SqliteStateStore;
  readonly activeTaskId: string;
  readonly orchestrator: V02COrchestrator;
  readonly reportEvidenceBaseDir: string;
  readonly options: V02CRunOptions;
  readonly stateDbPath: string;
  readonly supervisedRun: SupervisedRepositoryRunInput | undefined;
  readonly mode: "real_cli" | "fake_cli" | "mock";
  readonly source: { readonly executionMode: RunContext["mode"]; readonly simulated: boolean };
  readonly effectiveScenario: V02CScenario;
  readonly effectiveIndependencePolicy: IndependencePolicy;
}

export interface ReportContext extends RunContext {
  readonly taskPersisted: boolean;
  readonly assertBudgetIntegrity: () => void;
  readonly workspaceLeaseToken: string | null;
  readonly resumed: boolean;
  readonly collabId: string;
  readonly startedAt: string;
  readonly startedAtMs: number;
  readonly effectiveWorkspaceKey: string;
}

export interface StageContext extends RunContext, ReturnType<typeof createStageBudget> {
  readonly node: ExecutionNodeRecord;
  readonly taskBefore: TaskRecord;
  readonly projectProfileBinding: ProjectProfileTaskBinding | null;
  readonly attempt: ExecutionAttemptRecord;
  readonly startedClockMs: number;
  readonly plannedMs: number | null;
  readonly availableMs: number;
  readonly stageCommitTelemetry: V02CAttemptTelemetry | undefined;
  readonly activeProfileRoleProvider: ProjectProfileOfflineRoleProvider | undefined;
  readonly recordSupervisedFakeCliParticipant: (role: AgentRole, attemptId: string) => { readonly participant: RoleParticipantSummary; readonly telemetry: V02CAttemptTelemetry; } | null;
  readonly runtime: Awaited<ReturnType<typeof prepareRoles>> | undefined;
  readonly runRole: (payload: unknown, root?: string) => ReturnType<NonNullable<StageContext["runtime"]>["execute"]>;
  readonly assertNotCancelled: (stage: string) => void;
  readonly isolatedProjectConfig: V03CIsolatedProjectConfig | null;
  readonly effectiveTempWorkspaceParent: string | undefined;
  readonly executionAbort: AbortController;
  readonly finalizeReport: (params: FinalReportInput) => Promise<V02CRunResult>;
  readonly stageHookInfo: V02CStageHookInfo;
  readonly finalizeDecisionPause: (pauseAction: V02CDecisionPauseAction, waiting: { readonly stopReason: string; readonly orchestratorDecision: (decisionId: string) => string; }) => Promise<V02CRunResult>;
  readonly hasResolvedDecisionForIssue: (issueKey: string, requirementVersion: number) => boolean;
  readonly effectiveFaults: V02CFaults;
  readonly latestDesignEvidence: (version: number) => EvidenceRecord | undefined;
  readonly resolveIsolatedStageMeta: (requirement: RequirementVersionRecord | null) => {
    persistence: Extract<ReturnType<typeof isolatedScenario.resolvePersistence>, { kind: "resolved" }>["mode"];
    entryFile: string;
    designEv: EvidenceRecord | undefined;
  } | null;
  readonly supervisedRoleProvider: ProjectProfileOfflineRoleProvider | undefined;
  readonly effectiveTimeoutMs: number;
  readonly detectUnconfirmedVerifierEvidenceAnomaly: (node: ExecutionNodeRecord, candidate: CandidateRecord) => Promise<string>;
  readonly finalizeUnconfirmedVerifierExit: (params: { readonly node: ExecutionNodeRecord; readonly attempt: ExecutionAttemptRecord; readonly elapsedMs: number; readonly originalReason: string; readonly evidenceAnomaly: string; }) => Promise<V02CRunResult>;
  readonly effectiveResolvedDecisions: (requirementVersion: number) => readonly V02CResolvedDecisionConclusion[];
  readonly finalizeCancellation: (reason: string) => Promise<V02CRunResult>;
  readonly markExitUnconfirmed: () => void;
  readonly isExitUnconfirmed: () => boolean;
  readonly recordVerifierExit: (reason: string) => void;
}
