import type {
  BudgetGuardrailSummary,
  BudgetPolicyConfig,
  MonetaryBudgetSummary,
  UsageAttemptDetail,
  UsageCompleteness,
  UsageRoleBreakdown,
  UsageTokenTotals,
  V02CLimits,
} from "./budget.js";
import type {
  DeliveryCredentialStatusView,
  DeliveryHostAuthorizationView,
  DeliveryPolicyMode,
} from "./delivery.js";
import type { AgentRole, IndependencePolicy, RoleConfigPatch, RoleResolution } from "./configuration.js";

export interface TaskProjectBinding {
  id: string;
  name: string;
  path: string;
  rootPath: string;
  configVersion: number;
  branch: string | null;
  headSha: string;
  detachedHead: boolean;
  dirty: boolean;
  changedFileCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  commands: { typecheck: string | null; test: string | null; build: string | null };
  allowedPaths: string[];
  forbiddenPaths: string[];
  hardLimits: {
    allowOutboundRepoContent: boolean;
    allowDependencyInstall: false;
    allowRepositoryScriptExecution: boolean;
    protectedPaths: string[];
  };
  repositoryIdentity: unknown;
}

export interface TaskBudgets {
  limits: V02CLimits;
  roleMaxLaunches: Record<AgentRole, number>;
  guardrail?: BudgetGuardrailSummary;
  accounting: {
    cliLaunches: { value: number | null; source: string; note: string };
    modelApiRequests: { value: number | null; source: string; note: string };
    tokenUsage: { value: null; source: string; note: string };
    cost: { totalUsd: null; currency: "USD"; source: string; note: string };
    programmaticVerifications: { source: string; note: string };
  };
}

export const V03B1_EXECUTION_MODE = "offline_mock_fixture" as const;
export const V03C_ISOLATED_PROJECT_MODE = "isolated_project_practice" as const;
export const V05A_SUPERVISED_DELIVERY_MODE = "supervised_delivery" as const;
export type TaskExecutionMode =
  | typeof V03B1_EXECUTION_MODE
  | typeof V03C_ISOLATED_PROJECT_MODE
  | typeof V05A_SUPERVISED_DELIVERY_MODE;

export interface TaskExecutionRemoteCheck {
  remoteName: string;
  remoteUrlDisplay: string | null;
  remoteFingerprint: string | null;
  remoteAllowedByPolicy: boolean;
  diagnostic: string | null;
}

export interface TaskExecutionDisclosure {
  mode: TaskExecutionMode;
  label: string;
  fixtureKind: "fictional_delivery_records" | "isolated_project_workspace" | "supervised_repository_workspace";
  fixtureRequirement: string;
  touchesRegisteredRepository: false;
  startsRealCli: boolean;
  callsRealModel: boolean;
  realDeliveryAuthorized: boolean;
  hostAuthorization?: DeliveryHostAuthorizationView;
  remoteCheck?: TaskExecutionRemoteCheck;
  credentialStatus?: DeliveryCredentialStatusView;
  repositoryScriptExecutionAuthorized?: boolean;
  localVerificationToolchain?: string;
  unverifiedItems?: string[];
  description: string;
}

export interface WorkbenchCapabilitiesView {
  schemaVersion: "v05d.workbench-capabilities.1";
  supervisedDelivery: {
    enabled: boolean;
    revoked: boolean;
    authorizedBy: string | null;
    authorizedAt: string | null;
    revocationReason: string | null;
    allowedProjectIds: string[];
    deliveryPolicyMode: DeliveryPolicyMode;
    allowedRemoteFingerprintCount: number;
    credential: DeliveryCredentialStatusView;
  };
}

export interface TaskPreview {
  schemaVersion: "v03b1.task-preview.1";
  previewDigest: string;
  project: TaskProjectBinding;
  request: { title: string; requirement: string; constraints: string | null };
  configuration: RoleResolution;
  budgets: TaskBudgets;
  execution: TaskExecutionDisclosure;
  checks: { canCreate: boolean; blockers: string[]; warnings: string[] };
}

export interface TaskBinding {
  schemaVersion: "v03b1.offline-task-binding.1";
  taskId: string;
  title: string;
  requirement: string;
  requirementDigest: string;
  constraints: string | null;
  executionMode: TaskExecutionMode;
  fixture: {
    kind: "fictional_delivery_records" | "isolated_project_workspace" | "supervised_repository_workspace" | "project_profile_offline_drill";
    rawRequirement: string;
    baselineRef: string;
    acceptanceCriteria: { id: string; description: string; verificationMethod?: string }[];
  };
  project: TaskProjectBinding;
  configuration: {
    snapshotId: string;
    snapshotHash: string;
    previewDigest: string;
    independencePolicy: IndependencePolicy;
  };
  budgets: {
    limits: TaskBudgets["limits"];
    roleMaxLaunches: Record<AgentRole, number>;
    policy?: BudgetPolicyConfig;
  };
  idempotency: { keyHash: string; requestDigest: string };
  authorization: {
    offlineFixtureExecution: boolean;
    isolatedProjectPractice?: true;
    realExecution: boolean;
    registeredRepositoryModification: false;
    repositoryScriptExecution?: boolean;
    realDelivery: boolean;
  };
}

// A list entry never authorizes delivery or an action. Fetch the detail first.
export interface TaskListItem {
  taskId: string;
  title: string;
  status: string;
  updatedAt: string;
  stateVersion: number;
  projectName: string | null;
  executionMode: TaskExecutionMode | null;
  bindingIntegrity: TaskView["bindingIntegrity"];
  progress: Omit<TaskView["progress"], "nodes">;
  recovery: { inFlight: boolean };
  result: {
    fixtureDeliveryEligible: false;
    realDeliveryAuthorized: false;
    verification: "unchecked" | "invalid";
    diagnostic: TaskView["result"]["diagnostic"];
  };
}

export interface TaskListPage {
  tasks: TaskListItem[];
  nextCursor: string | null;
}

export interface TaskView {
  taskId: string;
  title: string;
  status: string;
  failureCode: string | null;
  statusReason: string | null;
  createdAt: string;
  updatedAt: string;
  currentRequirementVersion: number;
  stateVersion: number;
  executionMode: TaskExecutionMode;
  bindingIntegrity: "valid" | "missing" | "invalid";
  binding: TaskBinding | null;
  configuration: {
    valid: boolean;
    snapshotId: string | null;
    independencePolicy: IndependencePolicy | "unknown";
    resolution: RoleResolution | null;
    diagnostic: Record<string, unknown> | null;
  };
  progress: {
    totalNodes: number;
    completedNodes: number;
    currentNode: {
      nodeId: string;
      nodeKey: string;
      nodeType: string;
      role: string;
      round: number;
      status: string;
    } | null;
    nodes: {
      nodeId: string;
      nodeKey: string;
      nodeType: string;
      role: string;
      round: number;
      status: string;
      resultSummary: string | null;
      failureCode: string | null;
    }[];
  };
  usage: {
    roleStarts: number;
    roleStartsByRole: Record<string, number>;
    roleLaunchLimits: Record<string, number | null>;
    remainingRoleLaunches: Record<string, number | null>;
    developerReworkRounds: number;
    programmaticVerifications: number;
    safeRetryAttempts: number;
    cliLaunches?: number | null;
    modelApiRequests: number | null;
    knownModelApiRequestsSubtotal?: number | null;
    modelApiRequestsCompleteness?: UsageCompleteness;
    elapsedExecutionMs: number;
    tokens?: UsageTokenTotals;
    costUsd: number | null;
    knownCostSubtotalUsd?: number | null;
    costCompleteness?: UsageCompleteness;
    costKnownAttemptCount?: number;
    costUnknownAttemptCount?: number;
    costSources?: readonly string[];
    costBasis: string;
    costNote: string;
    monetary?: MonetaryBudgetSummary;
    byRole?: readonly UsageRoleBreakdown[];
    entries?: readonly UsageAttemptDetail[];
    limits: TaskBudgets["limits"];
    remaining: { taskExecutionMs: number; reworkRounds: number; roleStarts: number; safeRetries: number };
  } | null;
  result: {
    available: boolean;
    integrityValid: boolean;
    simulated: boolean;
    fixtureStatus: string | null;
    fixtureDeliveryEligible: boolean;
    realDeliveryAuthorized: boolean;
    reportEvidenceId: string | null;
    reportPath: string | null;
    diagnostic: {
      code: string;
      message: string;
      failureCode?: string;
    } | null;
  };
  evidence: {
    total: number;
    valid: number;
    invalid: number;
    diagnostics: { evidenceId: string; evidenceType: string; filePath: string; reason: string }[];
  };
  pendingDecisionCount: number;
  controls: TaskControlsView;
  recovery: TaskRecoveryView;
}

export type TaskRecoveryVerdict =
  | "resumable"
  | "waiting_decision"
  | "needs_inspection"
  | "cancelled"
  | "already_terminal"
  | "blocked_active_writer";

export interface TaskWorkspaceLeaseView {
  status: "active" | "waiting_decision" | "blocked_unconfirmed_exit";
  taskId: string;
  holderPid: number;
  childPid: number | null;
  reason: string;
  expiresAt: string;
}

export interface TaskControlsView {
  canDecide: boolean;
  canCancel: boolean;
  cancelDisabledReason: string | null;
  canResume: boolean;
  resumeDisabledReason: string | null;
}

export interface TaskRecoveryView {
  inFlight: boolean;
  viewOnlyAfterRestart: boolean;
  notice: string | null;
  verdict: TaskRecoveryVerdict | null;
  canResume: boolean;
  blockers: string[];
  failureCodes: string[];
  nextReadyNodeIds: string[];
  unsealedAttemptIds: string[];
  evidenceFailureCount: number;
  workspaceLease: TaskWorkspaceLeaseView | null;
  summary: string | null;
}

export interface TaskDecisionActionResult<TTask = TaskView> {
  accepted: boolean;
  idempotent: boolean;
  decisionId: string;
  selectedOption: string;
  userNote: string | null;
  resultingRequirementVersion: number | null;
  requirementUpgraded: boolean;
  reason: string;
  autoResumed: boolean;
  resumeError: { code: string; message: string } | null;
  task: TTask;
}

export interface TaskCancelActionResult<TTask = TaskView> {
  cancelled: boolean;
  alreadyCancelled: boolean;
  cancellationRequested: boolean;
  cancellationState: "cancelled" | "cancelling" | "needs_inspection";
  activeHolderPid: number | null;
  preservedEvidenceCount: number;
  reason: string;
  task: TTask;
}

export interface TaskResumeActionResult<TTask = TaskView> {
  started: boolean;
  alreadyRunning: boolean;
  idempotent: boolean;
  verdict: TaskRecoveryVerdict;
  nextReadyNodeIds: string[];
  reason: string;
  task: TTask;
}

export type TaskOverrideDraft = Partial<Record<AgentRole, RoleConfigPatch>>;
