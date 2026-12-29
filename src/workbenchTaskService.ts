import type * as Task from "../shared/contracts/task.js";
import type { TaskView } from "../shared/contracts/task.js";
import type { ReadonlyDto } from "../shared/contracts/readonly.js";
import { canonicalJson } from "../shared/canonicalJson.js";
import { V03B1_EXECUTION_MODE, V05A_SUPERVISED_DELIVERY_MODE } from "../shared/contracts/task.js";
export { V03B1_EXECUTION_MODE, V05A_SUPERVISED_DELIVERY_MODE };
import { getPushedGitDelivery, recoverInterruptedGitDeliveriesOnStartup, validatePersistedDeliveryRecord } from "./delivery/deliveryStore.js";
import {
  evaluateSupervisedHostAuthorization,
  hasMatchingFakeCliScope,
  supervisedConstraintError,
  supervisedGrantVersion,
  supervisedTaskPolicyError,
  requiresSupervisedGrant,
  supervisedBareRootDigest,
  V05D_SUPERVISED_HOST_AUTH_SCHEMA,
  validateDeliveryCredentialRef,
  type SupervisedDeliveryHostOptions,
  type SupervisedHostAuthEvaluation,
} from "./delivery/deliveryAuth.js";
import { inspectGitRemote, type InspectedRemote } from "./delivery/gitPrimitives.js";
import type { GitDelivererPolicyOptions } from "./delivery/types.js";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { matchesInitialProfileCriteria, parseProjectProfileBinding, type ProjectProfileTaskBinding } from "./projectProfileVerifier.js";
import { buildV02CConfigSnapshot, resumeV02CFourRoleTask, runV02CFourRoleTask } from "./v02cRunner.js";
import { ownsWorkspaceLease, validLeaseTime } from "./orchestration/taskPrimitives.js";
import { MAX_DECISION_NOTE_LENGTH, normalizeDecisionNote, V02COrchestrator } from "./v02cOrchestrator.js";
import { matchesWorkbenchExecutionProfile } from "./taskOrchestrator.js";
import {
  buildBudgetGuardrailSummary,
  MAX_BUDGET_USD_CEILING,
  resolveV02CBudgetPolicy,
  resolveV02CLimits,
  roundUsd,
} from "./v02cPolicies.js";
import {
  BUDGET_ENFORCEMENT_MODES,
  V02C_LIMIT_DEFAULTS,
  V02C_SCENARIOS,
  type BudgetEnforcementMode,
  type BudgetGuardrailSummary,
  type BudgetPolicyConfig,
  type SupervisedRepositoryRoleSnapshot,
  type SupervisedRepositoryRunInput,
  type V02CBudgetPolicyInput,
  type V02CDecisionRecord,
  type V02CLimits,
  type V02CRunTestHooks,
  type V02CScenario,
  type V02CTaskPolicy,
  type V02CUsageSummary,
} from "./v02cTypes.js";
import { prepareRoles } from "./v02Roles.js";
import { isPidAlive } from "./processExecutor.js";
import {
  computeDeliveryRecordsBaselineRef,
  V02B_FROZEN_ACCEPTANCE_CRITERIA,
  V02B_DEFAULT_RAW_REQUIREMENT,
} from "./v02bFixture.js";
import { RoleConfigError, type ConfigurationSnapshotRecord, type RoleConfigurationResolution } from "./roleConfigTypes.js";
import type { RoleConfigService } from "./roleConfigService.js";
import { insertSnapshotRecord } from "./roleConfigStore.js";
import { TaskRowError, type SqliteStateStore } from "./stateStore.js";
import {
  canTransitionTask,
  type EvidenceRecord,
  type ExecutionNodeRecord,
  type RecoveryInspectionResult,
  type TaskDetailSnapshot,
  type TaskRecord,
} from "./stateTypes.js";
import type { AgentRole } from "./types.js";
import { isRecord, type NumberedAcceptanceCriterion } from "./types.js";
import type {
  ProjectCommands,
  ProjectRecord,
  RepositoryIdentity,
  RepositoryInspection,
  WorkbenchStore,
} from "./workbench.js";
import { redactText, redactUnknown, sanitizeThrownError } from "./redaction.js";
import {
  auditTaskEvidences,
  createEvidenceValidationContext,
  type TaskEvidenceAudit,
} from "./workbenchEvidenceValidator.js";
import { applyConstraintsToPathPolicy } from "./pathPolicy.js";
import {
  V03C_ISOLATED_PROJECT_MODE,
  V03C_LOCAL_TOOLCHAIN_ID,
  parseIsolatedProjectConfig,
  verifyIsolatedProjectLiveSync,
  verifyRegisteredProjectMatch,
  type V03CIsolatedProjectConfig,
} from "./isolatedWorkspace.js";
import { normalizeTaskOptionalText, normalizeTaskRequiredText } from "../shared/taskIntent.js";

export const V03B1_TASK_SCHEMA = "v03b1.offline-task-binding.1" as const;
export const V03B1_PREVIEW_SCHEMA = "v03b1.task-preview.1" as const;
export const V03C_EXECUTION_MODE = V03C_ISOLATED_PROJECT_MODE;
export type WorkbenchOfflineTaskExecutionMode = typeof V03B1_EXECUTION_MODE | typeof V03C_EXECUTION_MODE;
export type WorkbenchTaskExecutionMode = Task.TaskExecutionMode;
const V03B1_BINDING_DIGEST_SCHEMA = "v03b1.task-binding-digest.1" as const;

const ROLE_KEYS: readonly AgentRole[] = ["designer", "developer", "tester", "reviewer"];
const SENSITIVE_FIELD_PATTERN = /(api.?key|token|secret|cookie|password|authorization|credentialvalue)/i;
const DEFAULT_BUDGETS: V02CLimits = { ...V02C_LIMIT_DEFAULTS };

export class WorkbenchTaskError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export interface StartupTaskReconciliationEntry {
  readonly taskId: string;
  readonly previousStatus: string | null;
  readonly status: string;
  readonly outcome:
    | "clean_resumable"
    | "waiting_decision"
    | "waiting_decision_expired"
    | "blocked_active_writer"
    | "marked_needs_inspection"
    | "already_needs_inspection"
    | "terminal"
    | "cancelled"
    | "corrupt_row";
  readonly blockers: readonly string[];
  readonly failureCodes: readonly string[];
  readonly remainingBudget: {
    readonly roleStarts: number;
    readonly reworkRounds: number;
    readonly taskExecutionMs: number;
    readonly safeRetries: number;
  } | null;
}

export interface StartupReconciliationReport {
  readonly checkedAt: string;
  readonly totalTasks: number;
  readonly inspectedCount: number;
  readonly corruptRowCount: number;
  readonly activeWriterCount: number;
  readonly resumableCount: number;
  readonly waitingDecisionCount: number;
  readonly markedNeedsInspectionCount: number;
  readonly entries: readonly StartupTaskReconciliationEntry[];
}

export interface WorkbenchTaskServiceOptions {
  readonly store: WorkbenchStore;
  readonly roleConfigService: RoleConfigService;
  readonly stateStore: SqliteStateStore;
  readonly stateDbPath: string;
  readonly evidenceBaseDir: string;
  readonly inspectProject: (projectPath: string) => Promise<RepositoryInspection>;
  readonly feishuDispatchPolicy?: import("./notifications/types.js").FeishuNotificationDispatchPolicy;
  /** Trusted host authorization scope & execution backend for supervised_delivery (default OFF). */
  readonly supervisedDelivery?: SupervisedDeliveryHostOptions;
  /** Delivery policy shared with GitDeliverer for read-only pre-flight checks. */
  readonly deliveryPolicy?: GitDelivererPolicyOptions;
  /** Optional controllable clock (defaults to Date.now) used for decision deadlines & orchestration. */
  readonly now?: () => number;
  readonly testHooks?: V02CRunTestHooks & {
    readonly afterSnapshotInserted?: () => void;
  };
}

interface RuntimePathIsolationIssue {
  readonly runtimeLabel: string;
  readonly runtimePath: string;
  readonly repositoryPath: string;
}

interface TaskRequestInput {
  readonly projectId: string;
  readonly title: string;
  readonly requirement: string;
  readonly constraints: string | null;
  readonly expectedProjectConfigVersion?: number;
  readonly expectedProjectHeadSha?: string;
  readonly expectedRepositoryIdentity?: RepositoryIdentity;
  readonly overrides: Readonly<Partial<Record<AgentRole, Readonly<Record<string, unknown>>>>>;
  readonly budgets: V02CLimits;
  readonly budgetPolicy?: V02CBudgetPolicyInput;
  readonly executionMode: WorkbenchTaskExecutionMode;
  readonly expectedPreviewDigest?: string;
}

interface ProjectBindingView {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly rootPath: string;
  readonly configVersion: number;
  readonly branch: string | null;
  readonly headSha: string;
  readonly detachedHead: boolean;
  readonly dirty: boolean;
  readonly changedFileCount: number;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly changedFiles: readonly string[];
  readonly commands: ProjectCommands;
  readonly allowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly hardLimits: ReturnType<WorkbenchStore["supervisedHardLimits"]>;
  readonly repositoryIdentity: RepositoryIdentity;
}

interface TaskPreview {
  readonly schemaVersion: typeof V03B1_PREVIEW_SCHEMA;
  readonly previewDigest: string;
  readonly project: ProjectBindingView;
  readonly request: {
    readonly title: string;
    readonly requirement: string;
    readonly constraints: string | null;
  };
  readonly configuration: RoleConfigurationResolution;
  readonly budgets: ReturnType<typeof budgetProjection>;
  readonly execution: ReturnType<typeof executionProjection>;
  readonly checks: {
    readonly canCreate: boolean;
    readonly blockers: readonly string[];
    readonly warnings: readonly string[];
  };
}

interface Evaluation {
  readonly input: TaskRequestInput;
  readonly project: ProjectBindingView;
  readonly resolution: RoleConfigurationResolution;
  readonly budgetGuardrail: BudgetGuardrailSummary;
  readonly budgetPolicy: BudgetPolicyConfig;
  readonly previewDigest: string;
  readonly canCreate: boolean;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly pathIsolationIssues: readonly RuntimePathIsolationIssue[];
  readonly supervisedHostAuth?: SupervisedHostAuthEvaluation;
  readonly supervisedRemote?: InspectedRemote;
  readonly supervisedSourceMode?: "fake_cli" | "real_cli";
  readonly supervisedRoles?: Readonly<Record<AgentRole, SupervisedRepositoryRoleSnapshot>>;
}

export type TaskResultDiagnostic = NonNullable<WorkbenchTaskView["result"]["diagnostic"]>;

export interface StoredTaskBinding {
  readonly schemaVersion: typeof V03B1_TASK_SCHEMA;
  readonly taskId: string;
  readonly title: string;
  readonly requirement: string;
  readonly requirementDigest: string;
  readonly constraints: string | null;
  readonly executionMode: WorkbenchTaskExecutionMode;
  readonly fixture: {
    readonly kind: "fictional_delivery_records" | "isolated_project_workspace" | "supervised_repository_workspace" | "project_profile_offline_drill";
    readonly rawRequirement: string;
    readonly baselineRef: string;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  };
  readonly project: ProjectBindingView;
  readonly configuration: {
    readonly snapshotId: string;
    readonly snapshotHash: string;
    readonly previewDigest: string;
    readonly independencePolicy: "independent_session";
  };
  readonly budgets: {
    readonly limits: V02CLimits;
    readonly roleMaxLaunches: Readonly<Record<AgentRole, number>>;
    readonly policy?: BudgetPolicyConfig;
  };
  readonly idempotency: {
    readonly keyHash: string;
    readonly requestDigest: string;
  };
  readonly authorization: {
    readonly offlineFixtureExecution: boolean;
    readonly isolatedProjectPractice?: true;
    readonly realExecution: boolean;
    readonly registeredRepositoryModification: false;
    readonly repositoryScriptExecution?: boolean;
    readonly realDelivery: boolean;
  };
}

export interface WorkbenchTaskView {
  readonly taskId: string;
  readonly title: string;
  readonly status: TaskRecord["status"];
  readonly failureCode: string | null;
  readonly statusReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly currentRequirementVersion: number;
  readonly stateVersion: number;
  readonly executionMode: WorkbenchTaskExecutionMode;
  readonly bindingIntegrity: "valid" | "missing" | "invalid";
  readonly binding: StoredTaskBinding | null;
  readonly configuration: {
    readonly valid: boolean;
    readonly snapshotId: string | null;
    readonly independencePolicy: "independent_session" | "unknown";
    readonly resolution: RoleConfigurationResolution | null;
    readonly diagnostic: Readonly<Record<string, unknown>> | null;
  };
  readonly progress: ReadonlyDto<TaskView["progress"]>;
  readonly usage: V02CUsageSummary | null;
  readonly result: ReadonlyDto<TaskView["result"]>;
  readonly evidence: ReadonlyDto<TaskView["evidence"]>;
  readonly pendingDecisionCount: number;
  readonly controls: ReadonlyDto<TaskView["controls"]>;
  readonly recovery: ReadonlyDto<TaskView["recovery"]>;
}

export type TaskDecisionActionResult = ReadonlyDto<Task.TaskDecisionActionResult<WorkbenchTaskView>>;
export type TaskCancelActionResult = ReadonlyDto<Task.TaskCancelActionResult<WorkbenchTaskView>>;
export type TaskResumeActionResult = ReadonlyDto<Task.TaskResumeActionResult<WorkbenchTaskView>>;

interface InFlightTaskEntry {
  readonly promise: Promise<void>;
  readonly abortController: AbortController;
  readonly mode: "initial" | "resume";
  readonly startedAt: string;
}

interface CleanDecisionActionInput {
  readonly option: string;
  readonly note: string | null;
  readonly expectedStateVersion?: number;
  readonly expectedRequirementVersion?: number;
  readonly autoResume: boolean;
}

interface CleanCancelActionInput {
  readonly reason: string;
  readonly expectedStateVersion?: number;
  readonly waitForExitMs: number;
}

interface CleanResumeActionInput {
  readonly expectedStateVersion?: number;
}

const DECISION_ACTION_KEYS = new Set([
  "option",
  "note",
  "expectedStateVersion",
  "expectedRequirementVersion",
  "autoResume",
]);
const CANCEL_ACTION_KEYS = new Set(["reason", "expectedStateVersion", "waitForExitMs"]);
const RESUME_ACTION_KEYS = new Set(["expectedStateVersion"]);

function parseOptionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000_000_000) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 必须是正整数。`);
  }
  return value;
}

function cleanDecisionActionInput(raw: unknown): CleanDecisionActionInput {
  if (!isRecord(raw)) {
    throw new WorkbenchTaskError(400, "validation_error", "裁决请求必须是 JSON 对象。");
  }
  for (const key of Object.keys(raw)) {
    if (!DECISION_ACTION_KEYS.has(key)) {
      throw new WorkbenchTaskError(400, "validation_error", `裁决请求包含不支持的字段：${key}`);
    }
  }
  const rawOption = raw["option"];
  if (typeof rawOption !== "string") {
    throw new WorkbenchTaskError(400, "validation_error", "option 必须是字符串。");
  }
  const option = rawOption.trim();
  if (option.length === 0 || option.length > 80 || /[\u0000-\u001f\u007f]/.test(option)) {
    throw new WorkbenchTaskError(400, "validation_error", "option 必须是 1-80 位有效选项标识。");
  }
  const rawNote = raw["note"];
  if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") {
    throw new WorkbenchTaskError(400, "validation_error", "note 必须是字符串或 null。");
  }
  const noteCheck = normalizeDecisionNote(rawNote);
  if (!noteCheck.ok) {
    throw new WorkbenchTaskError(
      400,
      "validation_error",
      `补充说明无效（最多 ${String(MAX_DECISION_NOTE_LENGTH)} 字符，禁止控制字符）：${noteCheck.reason}`,
    );
  }
  const expectedStateVersion = parseOptionalPositiveInt(raw["expectedStateVersion"], "expectedStateVersion");
  const expectedRequirementVersion = parseOptionalPositiveInt(raw["expectedRequirementVersion"], "expectedRequirementVersion");
  const rawAutoResume = raw["autoResume"];
  if (rawAutoResume !== undefined && typeof rawAutoResume !== "boolean") {
    throw new WorkbenchTaskError(400, "validation_error", "autoResume 必须是布尔值。");
  }
  return {
    option,
    note: noteCheck.value,
    autoResume: rawAutoResume === true,
    ...(expectedStateVersion !== undefined ? { expectedStateVersion } : {}),
    ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
  };
}

function cleanCancelActionInput(raw: unknown): CleanCancelActionInput {
  if (raw === undefined || raw === null) {
    return { reason: "用户在本地工作台请求取消任务。", waitForExitMs: 1500 };
  }
  if (!isRecord(raw)) {
    throw new WorkbenchTaskError(400, "validation_error", "取消请求必须是 JSON 对象。");
  }
  for (const key of Object.keys(raw)) {
    if (!CANCEL_ACTION_KEYS.has(key)) {
      throw new WorkbenchTaskError(400, "validation_error", `取消请求包含不支持的字段：${key}`);
    }
  }
  let reason = "用户在本地工作台请求取消任务。";
  if (raw["reason"] !== undefined) {
    if (typeof raw["reason"] !== "string") {
      throw new WorkbenchTaskError(400, "validation_error", "reason 必须是字符串。");
    }
    const trimmed = raw["reason"].trim();
    if (trimmed.length > 300 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
      throw new WorkbenchTaskError(400, "validation_error", "reason 不能超过 300 个字符或包含非法控制字符。");
    }
    if (trimmed.length > 0) reason = trimmed;
  }
  const expectedStateVersion = parseOptionalPositiveInt(raw["expectedStateVersion"], "expectedStateVersion");
  let waitForExitMs = 1500;
  if (raw["waitForExitMs"] !== undefined) {
    const rawWait = raw["waitForExitMs"];
    if (typeof rawWait !== "number" || !Number.isInteger(rawWait) || rawWait < 0 || rawWait > 5000) {
      throw new WorkbenchTaskError(400, "validation_error", "waitForExitMs 必须是 0 到 5000 之间的整数。");
    }
    waitForExitMs = rawWait;
  }
  return {
    reason,
    waitForExitMs,
    ...(expectedStateVersion !== undefined ? { expectedStateVersion } : {}),
  };
}

function cleanResumeActionInput(raw: unknown): CleanResumeActionInput {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    throw new WorkbenchTaskError(400, "validation_error", "恢复请求必须是 JSON 对象。");
  }
  for (const key of Object.keys(raw)) {
    if (!RESUME_ACTION_KEYS.has(key)) {
      throw new WorkbenchTaskError(400, "validation_error", `恢复请求包含不支持的字段：${key}`);
    }
  }
  const expectedStateVersion = parseOptionalPositiveInt(raw["expectedStateVersion"], "expectedStateVersion");
  return {
    ...(expectedStateVersion !== undefined ? { expectedStateVersion } : {}),
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function computeStoredBindingDigest(value: unknown): string {
  return sha256(canonicalJson({ schemaVersion: V03B1_BINDING_DIGEST_SCHEMA, binding: value }));
}

function canonicalFilesystemPath(input: string): string {
  let current = path.resolve(input);
  const missingSuffix: string[] = [];
  for (let hops = 0; hops < 64; hops += 1) {
    try {
      return path.join(realpathSync(current), ...missingSuffix);
    } catch {
      // The path may not exist yet, may be a dangling symlink, or may contain an
      // unresolved symlink in one of its ancestors. Resolve each part manually.
    }
    try {
      if (lstatSync(current).isSymbolicLink()) {
        const target = readlinkSync(current);
        current = path.resolve(path.dirname(current), target);
        continue;
      }
    } catch {
      // Missing leaf: keep the suffix and continue from its nearest existing parent.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missingSuffix.unshift(path.basename(current));
    current = parent;
  }
  return path.resolve(input);
}

function comparableFilesystemPath(input: string): string {
  const canonical = canonicalFilesystemPath(input);
  return process.platform === "darwin" || process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function comparableStoredPath(input: string): string {
  const resolved = path.resolve(input);
  return process.platform === "darwin" || process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathContains(parentPath: string, childPath: string): boolean {
  const parent = comparableFilesystemPath(parentPath);
  const relative = path.relative(parent, comparableFilesystemPath(childPath));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function pathsOverlap(left: string, right: string): boolean {
  return pathContains(left, right) || pathContains(right, left);
}

function taskWorkspaceParent(taskId: string): string {
  return path.join(os.tmpdir(), "soloforge-v03b1-workspaces", taskId);
}

function cleanRequiredText(value: unknown, field: string, max: number, allowNewlines = false): string {
  if (typeof value !== "string") {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 必须是字符串。`);
  }
  const normalized = normalizeTaskRequiredText(value);
  if (normalized.length === 0 || normalized.length > max) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 不能为空且不能超过 ${String(max)} 个字符。`);
  }
  const controlPattern = allowNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (controlPattern.test(normalized)) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 包含非法控制字符。`);
  }
  return normalized;
}

function cleanOptionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 必须是字符串或 null。`);
  }
  const normalized = normalizeTaskOptionalText(value);
  if (normalized === null) return null;
  if (normalized.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 超过长度限制或包含非法控制字符。`);
  }
  return normalized;
}

function cleanPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new WorkbenchTaskError(400, "validation_error", `${field} 必须是正整数。`);
  }
  return value;
}

function cleanRepositoryIdentity(value: unknown): RepositoryIdentity | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || value["schemaVersion"] !== 1) {
    throw new WorkbenchTaskError(400, "validation_error", "expectedRepositoryIdentity 无效。");
  }
  const parseEntry = (entry: unknown): RepositoryIdentity["worktreeRoot"] | null => {
    if (!isRecord(entry)) return null;
    const pathValue = entry["path"];
    const device = entry["device"];
    const inode = entry["inode"];
    const birthtimeNs = entry["birthtimeNs"];
    if (
      typeof pathValue !== "string" || pathValue.length === 0 || pathValue.length > 4096 ||
      typeof device !== "string" || !/^\d+$/.test(device) ||
      typeof inode !== "string" || !/^\d+$/.test(inode) ||
      typeof birthtimeNs !== "string" || !/^\d+$/.test(birthtimeNs)
    ) return null;
    return { path: pathValue, device, inode, birthtimeNs };
  };
  const worktreeRoot = parseEntry(value["worktreeRoot"]);
  const gitDir = parseEntry(value["gitDir"]);
  const commonDir = parseEntry(value["commonDir"]);
  if (worktreeRoot === null || gitDir === null || commonDir === null) {
    throw new WorkbenchTaskError(400, "validation_error", "expectedRepositoryIdentity 结构无效。");
  }
  return { schemaVersion: 1, worktreeRoot, gitDir, commonDir };
}

function sameIdentityEntry(left: RepositoryIdentity["worktreeRoot"], right: RepositoryIdentity["worktreeRoot"]): boolean {
  return left.path === right.path && left.device === right.device && left.inode === right.inode && left.birthtimeNs === right.birthtimeNs;
}

function sameIdentity(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
  return left.schemaVersion === right.schemaVersion &&
    sameIdentityEntry(left.worktreeRoot, right.worktreeRoot) &&
    sameIdentityEntry(left.gitDir, right.gitDir) &&
    sameIdentityEntry(left.commonDir, right.commonDir);
}

const OPTIONAL_BUDGET_POLICY_KEYS = new Set<string>([
  "enforcementMode",
  "maxBudgetUsd",
  "estimatedAttemptCostUsd",
  "acceptCountAndTimeLimits",
]);

function cleanBudgets(value: unknown): {
  readonly limits: V02CLimits;
  readonly budgetPolicy?: V02CBudgetPolicyInput;
} {
  if (value === undefined || value === null) return { limits: { ...DEFAULT_BUDGETS } };
  if (!isRecord(value)) throw new WorkbenchTaskError(400, "validation_error", "budgets 必须是对象。");
  const allowed = new Set([...Object.keys(DEFAULT_BUDGETS), ...OPTIONAL_BUDGET_POLICY_KEYS]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new WorkbenchTaskError(400, "validation_error", `budgets 含未知字段：${key}。`);
  }
  const merged: Record<keyof V02CLimits, number> = { ...DEFAULT_BUDGETS };
  for (const key of Object.keys(DEFAULT_BUDGETS) as (keyof V02CLimits)[]) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
      throw new WorkbenchTaskError(400, "budget_invalid", `预算 ${key} 必须是正整数。`);
    }
    if (raw > DEFAULT_BUDGETS[key]) {
      throw new WorkbenchTaskError(400, "budget_exceeds_default", `预算 ${key} 不能超过默认上限 ${String(DEFAULT_BUDGETS[key])}；任务只能进一步收紧。`);
    }
    merged[key] = raw;
  }
  const resolved = resolveV02CLimits(merged);
  if (!resolved.ok) throw new WorkbenchTaskError(400, "budget_invalid", resolved.reason);

  let hasPolicyFields = false;
  let enforcementMode: BudgetEnforcementMode | undefined;
  if (value["enforcementMode"] !== undefined) {
    hasPolicyFields = true;
    const rawMode = value["enforcementMode"];
    if (typeof rawMode !== "string" || !(BUDGET_ENFORCEMENT_MODES as readonly string[]).includes(rawMode)) {
      throw new WorkbenchTaskError(400, "budget_invalid", "budgets.enforcementMode 仅允许 count_and_time 或 strict_monetary。");
    }
    enforcementMode = rawMode as BudgetEnforcementMode;
  }
  let maxBudgetUsd: number | null | undefined;
  if (value["maxBudgetUsd"] !== undefined) {
    hasPolicyFields = true;
    const rawMax = value["maxBudgetUsd"];
    if (rawMax === null) {
      maxBudgetUsd = null;
    } else if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax <= 0 || rawMax > MAX_BUDGET_USD_CEILING) {
      throw new WorkbenchTaskError(400, "budget_invalid", `budgets.maxBudgetUsd 必须是大于 0 且不超过 ${String(MAX_BUDGET_USD_CEILING)} 的数字或 null。`);
    } else {
      maxBudgetUsd = roundUsd(rawMax);
    }
  }
  let estimatedAttemptCostUsd: number | null | undefined;
  if (value["estimatedAttemptCostUsd"] !== undefined) {
    hasPolicyFields = true;
    const rawEst = value["estimatedAttemptCostUsd"];
    if (rawEst === null) {
      estimatedAttemptCostUsd = null;
    } else if (typeof rawEst !== "number" || !Number.isFinite(rawEst) || rawEst <= 0 || rawEst > MAX_BUDGET_USD_CEILING) {
      throw new WorkbenchTaskError(400, "budget_invalid", `budgets.estimatedAttemptCostUsd 必须是大于 0 且不超过 ${String(MAX_BUDGET_USD_CEILING)} 的数字或 null。`);
    } else {
      estimatedAttemptCostUsd = roundUsd(rawEst);
    }
  }
  if (maxBudgetUsd !== undefined && maxBudgetUsd !== null && estimatedAttemptCostUsd !== undefined && estimatedAttemptCostUsd !== null && estimatedAttemptCostUsd > maxBudgetUsd) {
    throw new WorkbenchTaskError(400, "budget_invalid", "budgets.estimatedAttemptCostUsd 不能超过 budgets.maxBudgetUsd。");
  }
  let countAndTimeLimitsAccepted: boolean | undefined;
  if (value["acceptCountAndTimeLimits"] !== undefined) {
    hasPolicyFields = true;
    const rawAccepted = value["acceptCountAndTimeLimits"];
    if (typeof rawAccepted !== "boolean") {
      throw new WorkbenchTaskError(400, "budget_invalid", "budgets.acceptCountAndTimeLimits 必须是布尔值。");
    }
    countAndTimeLimitsAccepted = rawAccepted;
  }
  return {
    limits: resolved.limits,
    ...(hasPolicyFields
      ? {
          budgetPolicy: {
            ...(enforcementMode !== undefined ? { enforcementMode } : {}),
            ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
            ...(estimatedAttemptCostUsd !== undefined ? { estimatedAttemptCostUsd } : {}),
            ...(countAndTimeLimitsAccepted !== undefined ? { countAndTimeLimitsAccepted } : {}),
          },
        }
      : {}),
  };
}

function cleanOverrides(value: unknown): Readonly<Partial<Record<AgentRole, Readonly<Record<string, unknown>>>>> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new WorkbenchTaskError(400, "validation_error", "overrides 必须是对象。");
  const result: Partial<Record<AgentRole, Readonly<Record<string, unknown>>>> = {};
  for (const [role, patch] of Object.entries(value)) {
    if (!ROLE_KEYS.includes(role as AgentRole)) {
      throw new WorkbenchTaskError(400, "validation_error", `overrides 含未知角色：${role}。`);
    }
    if (!isRecord(patch)) throw new WorkbenchTaskError(400, "validation_error", `overrides.${role} 必须是对象。`);
    result[role as AgentRole] = { ...patch };
  }
  return result;
}

function cleanTaskInput(raw: unknown, requireExpectations: boolean): TaskRequestInput {
  if (!isRecord(raw)) throw new WorkbenchTaskError(400, "validation_error", "任务请求必须是 JSON 对象。");
  const allowed = new Set([
    "projectId", "title", "requirement", "constraints", "projectConfigVersion", "projectHeadSha",
    "repositoryIdentity", "overrides", "budgets", "executionMode", "expectedPreviewDigest",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new WorkbenchTaskError(400, "validation_error", SENSITIVE_FIELD_PATTERN.test(key)
        ? "任务请求不接受凭据、密钥或未知字段。"
        : `任务请求含未知字段：${key}。`);
    }
  }
  const projectId = cleanRequiredText(raw["projectId"], "projectId", 80);
  const title = cleanRequiredText(raw["title"], "title", 120);
  const requirement = cleanRequiredText(raw["requirement"], "requirement", 8000, true);
  const constraints = cleanOptionalText(raw["constraints"], "constraints", 4000);
  const projectConfigVersion = cleanPositiveInteger(raw["projectConfigVersion"], "projectConfigVersion");
  const rawHead = raw["projectHeadSha"];
  let projectHeadSha: string | undefined;
  if (rawHead !== undefined) {
    if (typeof rawHead !== "string" || !/^[0-9a-fA-F]{7,64}$/.test(rawHead)) {
      throw new WorkbenchTaskError(400, "validation_error", "projectHeadSha 无效。");
    }
    projectHeadSha = rawHead.toLowerCase();
  }
  const repositoryIdentity = cleanRepositoryIdentity(raw["repositoryIdentity"]);
  const executionModeValue = raw["executionMode"] ?? V03B1_EXECUTION_MODE;
  if (
    executionModeValue !== V03B1_EXECUTION_MODE &&
    executionModeValue !== V03C_EXECUTION_MODE &&
    executionModeValue !== V05A_SUPERVISED_DELIVERY_MODE
  ) {
    throw new WorkbenchTaskError(
      403,
      "execution_mode_forbidden",
      "仅允许 offline_mock_fixture（固定样例）、isolated_project_practice（隔离项目演练）或受可信宿主明确授权的 supervised_delivery（受控交付）。",
    );
  }
  const executionMode: WorkbenchTaskExecutionMode = executionModeValue;
  const digestValue = raw["expectedPreviewDigest"];
  let expectedPreviewDigest: string | undefined;
  if (digestValue !== undefined) {
    if (typeof digestValue !== "string" || !/^[0-9a-f]{64}$/.test(digestValue)) {
      throw new WorkbenchTaskError(400, "validation_error", "expectedPreviewDigest 无效。");
    }
    expectedPreviewDigest = digestValue;
  }
  if (requireExpectations) {
    if (projectConfigVersion === undefined || projectHeadSha === undefined || repositoryIdentity === undefined || expectedPreviewDigest === undefined) {
      throw new WorkbenchTaskError(400, "preview_required", "启动任务前必须提交当前项目版本、基线、仓库身份及服务端预览摘要。");
    }
  }
  const cleanedBudgets = cleanBudgets(raw["budgets"]);
  return {
    projectId,
    title,
    requirement,
    constraints,
    ...(projectConfigVersion !== undefined ? { expectedProjectConfigVersion: projectConfigVersion } : {}),
    ...(projectHeadSha !== undefined ? { expectedProjectHeadSha: projectHeadSha } : {}),
    ...(repositoryIdentity !== undefined ? { expectedRepositoryIdentity: repositoryIdentity } : {}),
    overrides: cleanOverrides(raw["overrides"]),
    budgets: cleanedBudgets.limits,
    ...(cleanedBudgets.budgetPolicy !== undefined ? { budgetPolicy: cleanedBudgets.budgetPolicy } : {}),
    executionMode,
    ...(expectedPreviewDigest !== undefined ? { expectedPreviewDigest } : {}),
  };
}

function projectBindingFrom(project: ProjectRecord, inspected: RepositoryInspection): ProjectBindingView {
  if (project.repositoryIdentity === null || inspected.git.headSha === null) {
    throw new WorkbenchTaskError(409, "project_baseline_missing", "项目缺少可信仓库身份或基线提交，不能创建任务。");
  }
  return {
    id: project.id,
    name: project.name,
    path: project.path,
    rootPath: inspected.git.rootPath,
    configVersion: project.configVersion,
    branch: inspected.git.branch,
    headSha: inspected.git.headSha,
    detachedHead: inspected.git.detachedHead,
    dirty: inspected.git.dirty,
    changedFileCount: inspected.git.changedFileCount,
    stagedCount: inspected.git.stagedCount,
    unstagedCount: inspected.git.unstagedCount,
    untrackedCount: inspected.git.untrackedCount,
    changedFiles: [...inspected.git.changedFiles],
    commands: { ...project.commands },
    allowedPaths: [...project.allowedPaths],
    forbiddenPaths: [...project.forbiddenPaths],
    hardLimits: { ...project.hardLimits, protectedPaths: [...project.hardLimits.protectedPaths] },
    repositoryIdentity: project.repositoryIdentity,
  };
}

function taskPreviewDigest(
  input: TaskRequestInput,
  project: ProjectBindingView,
  resolution: RoleConfigurationResolution,
  limits: V02CLimits,
  resolvedBudgetPolicy: BudgetPolicyConfig,
): string {
  return sha256(canonicalJson({
    schemaVersion: V03B1_PREVIEW_SCHEMA,
    project,
    request: { title: input.title, requirement: input.requirement, constraints: input.constraints },
    configurationPreviewDigest: resolution.previewDigest,
    independencePolicy: resolution.independencePolicy,
    budgets: limits,
    budgetPolicy: resolvedBudgetPolicy,
    executionMode: input.executionMode,
  }));
}

function taskRequestDigest(input: TaskRequestInput): string {
  return sha256(canonicalJson({ schemaVersion: V03B1_TASK_SCHEMA, request: input }));
}

function evaluateBudgetPolicyForWorkbench(
  input: TaskRequestInput,
  resolution: RoleConfigurationResolution,
): {
  readonly guardrail: BudgetGuardrailSummary;
  readonly resolvedPolicy: BudgetPolicyConfig;
  readonly blocker: string | null;
} {
  // Codex CLI / Claude Code CLI and offline workbench runs do not enforce a trusted provider hard monetary cap.
  const roleKinds = ROLE_KEYS.map((role) => resolution.roles[role].config.toolKind);
  const executorCapability = {
    hardCapEnforced: false,
    verified: false,
    source: "workbench_role_adapters",
    executorKind: [...new Set(roleKinds)].join(","),
    note: "Workbench role adapters cannot enforce a verified provider hard monetary cap.",
  } as const;
  const enforcementMode: BudgetEnforcementMode = input.budgetPolicy?.enforcementMode ?? "count_and_time";
  const maxBudgetUsd = input.budgetPolicy?.maxBudgetUsd ?? null;
  const estimatedAttemptCostUsd = input.budgetPolicy?.estimatedAttemptCostUsd ?? null;
  // Missing or declined explicit acceptance MUST NOT be recorded as accepted.
  const countAndTimeLimitsAccepted = input.budgetPolicy?.countAndTimeLimitsAccepted === true;
  const hardCapEnforced = executorCapability.verified && executorCapability.hardCapEnforced;
  const resolvedPolicy: BudgetPolicyConfig = {
    enforcementMode,
    maxBudgetUsd,
    estimatedAttemptCostUsd,
    hardCapEnforced,
    countAndTimeLimitsAccepted,
  };
  const guardrail = buildBudgetGuardrailSummary(resolvedPolicy);
  const checked = resolveV02CBudgetPolicy(
    {
      enforcementMode,
      maxBudgetUsd,
      estimatedAttemptCostUsd,
      countAndTimeLimitsAccepted,
    },
    executorCapability,
  );
  return {
    guardrail,
    resolvedPolicy,
    blocker: checked.ok ? null : `${checked.failureCode}: ${checked.reason}`,
  };
}

function budgetProjection(
  limits: V02CLimits,
  resolution: RoleConfigurationResolution,
  mode: WorkbenchTaskExecutionMode,
  guardrail: BudgetGuardrailSummary,
  supervisedSourceMode?: "fake_cli" | "real_cli",
) {
  if (mode === V05A_SUPERVISED_DELIVERY_MODE) {
    const isRealCli = supervisedSourceMode === "real_cli";
    return {
      limits,
      roleMaxLaunches: {
        designer: resolution.roles.designer.config.maxLaunches,
        developer: resolution.roles.developer.config.maxLaunches,
        tester: resolution.roles.tester.config.maxLaunches,
        reviewer: resolution.roles.reviewer.config.maxLaunches,
      } satisfies Readonly<Record<AgentRole, number>>,
      guardrail,
      accounting: {
        cliLaunches: {
          value: isRealCli ? null : 0,
          source: isRealCli ? "real_cli" : "supervised_fake_cli_standin",
          note: isRealCli
            ? "受控真实交付执行期间按实际 CLI 启动次数计账，执行前不预估。"
            : "受控临时裸库演练使用 fake_cli 角色替身，不启动真实 Codex/Claude CLI。",
        },
        modelApiRequests: {
          value: isRealCli ? null : 0,
          source: isRealCli ? "real_cli" : "supervised_fake_cli_standin",
          note: isRealCli
            ? "受控真实交付执行期间仅依据真实适配器回报计账，无法确认时保持 unknown。"
            : "受控临时裸库演练使用 fake_cli 角色替身，不调用付费模型 API。",
        },
        tokenUsage: { value: null, source: "unknown" as const, note: "执行前未知，运行后仅依据真实台账记录，不虚构 Token。" },
        cost: { totalUsd: null, currency: "USD" as const, source: "unknown" as const, note: "未知费用保持 unknown，不做金额估算。" },
        programmaticVerifications: { source: "v02c_usage_ledger" as const, note: "程序验证次数单独记录，不计入角色启动或模型 API 请求。" },
      },
    };
  }
  const label = mode === V03C_EXECUTION_MODE ? "隔离项目演练使用离线角色替身，" : "离线 Mock ";
  return {
    limits,
    roleMaxLaunches: {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    } satisfies Readonly<Record<AgentRole, number>>,
    guardrail,
    accounting: {
      cliLaunches: { value: 0, source: mode, note: `${label}不启动真实 Codex/Claude CLI。` },
      modelApiRequests: { value: 0, source: mode, note: `${label}不调用模型或付费 API。` },
      tokenUsage: { value: null, source: "unknown" as const, note: "未发生模型调用，不能虚构或记为零 Token。" },
      cost: { totalUsd: null, currency: "USD" as const, source: "unknown" as const, note: "未知费用保持 unknown，不做金额估算。" },
      programmaticVerifications: { source: "v02c_usage_ledger" as const, note: "程序验证次数单独记录，不计入角色启动或模型 API 请求。" },
    },
  };
}

function executionProjection(
  mode: WorkbenchTaskExecutionMode,
  requirement: string,
  supervised?: {
    readonly hostAuth: SupervisedHostAuthEvaluation;
    readonly canCreate: boolean;
    readonly policy?: GitDelivererPolicyOptions;
    readonly remote?: InspectedRemote;
    readonly sourceMode?: "fake_cli" | "real_cli";
    readonly credentialStatus?: Task.TaskExecutionDisclosure["credentialStatus"];
  },
): Task.TaskExecutionDisclosure {
  if (mode === V05A_SUPERVISED_DELIVERY_MODE) {
    const isRealCli = supervised?.sourceMode === "real_cli";
    const remote = supervised?.remote;
    const hostAuth = supervised?.hostAuth;
    const sourceAllowsRemote = isRealCli || (supervised?.sourceMode === "fake_cli" &&
      supervised.policy?.mode === "local_bare_test_remote" && remote?.remoteKind === "local_bare");
    const realDeliveryAuthorized =
      supervised?.canCreate === true && hostAuth?.authorized === true &&
      remote?.remoteAllowedByPolicy === true &&
      !remote.plaintextCredentialDetected &&
      sourceAllowsRemote;
    const unverifiedItems = isRealCli
      ? [
          "交付推送前仍需人工核对交付快照、基线、候选树与目标分支并手动勾选确认",
          "不修改已登记仓库原工作区，所有实现、验证与提交均在隔离临时副本中执行",
        ]
      : [
          "当前受控交付使用可信宿主配置的 fake_cli 离线角色替身（simulated=true），未调用付费模型",
          "仅允许交付到本地临时裸仓库，严禁推送到网络远端",
          "交付推送前仍需人工核对交付快照、基线、候选树与目标分支并手动勾选确认",
        ];
    return {
      mode: V05A_SUPERVISED_DELIVERY_MODE,
      label: isRealCli
        ? "受控真实交付（可信宿主授权 · 独立交付器）"
        : "受控交付闭环（可信宿主授权 · fake_cli + 临时裸库）",
      fixtureKind: "supervised_repository_workspace",
      fixtureRequirement: requirement,
      touchesRegisteredRepository: false,
      startsRealCli: isRealCli,
      callsRealModel: isRealCli,
      realDeliveryAuthorized,
      ...(hostAuth !== undefined ? { hostAuthorization: hostAuth.view } : {}),
      ...(remote !== undefined
        ? {
            remoteCheck: {
              remoteName: remote.remoteName,
              remoteUrlDisplay: remote.remoteUrlDisplay,
              remoteFingerprint: remote.remoteFingerprint,
              remoteAllowedByPolicy: remote.remoteAllowedByPolicy && !remote.plaintextCredentialDetected && sourceAllowsRemote,
              diagnostic: !sourceAllowsRemote
                ? "替身仅允许使用受限临时裸库策略。"
                : remote.diagnostic,
            },
          }
        : {}),
      ...(supervised?.credentialStatus !== undefined ? { credentialStatus: supervised.credentialStatus } : {}),
      repositoryScriptExecutionAuthorized: supervised?.canCreate === true,
      localVerificationToolchain: "project_profile_verifier",
      unverifiedItems,
      description:
        "需由可信宿主明确开启受控交付授权；任务在隔离临时副本中按登记项目配置执行实现、程序化验证（生成 verifiedCandidateTreeSha）与独立审查，通过后由人工在交付器中核对并确认，才由独立 GitDeliverer 条件创建新任务分支并回写 completed。",
    };
  }
  if (mode === V03C_EXECUTION_MODE) {
    return {
      mode: V03C_EXECUTION_MODE,
      label: "隔离项目端到端演练（离线角色替身 + 受控本地验证）",
      fixtureKind: "isolated_project_workspace" as const,
      fixtureRequirement: requirement,
      touchesRegisteredRepository: false as const,
      startsRealCli: false as const,
      callsRealModel: false as const,
      realDeliveryAuthorized: false as const,
      repositoryScriptExecutionAuthorized: false as const,
      localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
      unverifiedItems: [
        "未执行目标仓库 package.json 脚本（typecheck/test/build）",
        "未调用真实付费模型或外部 CLI",
        "未执行 git commit / push（realDeliveryAuthorized=false）",
      ],
      description: "从冻结基线 HEAD 在受控临时目录创建无远端干净副本；离线角色替身生成真实项目文件差异，由 SoloForge 受控本地 Vite + Playwright 工具链在干净重放副本上运行真实页面断言；不修改登记仓库、不执行目标仓库脚本、不调用真实模型。",
    };
  }
  return {
    mode: V03B1_EXECUTION_MODE,
    label: "离线 Mock 固定样例演练",
    fixtureKind: "fictional_delivery_records" as const,
    fixtureRequirement: V02B_DEFAULT_RAW_REQUIREMENT,
    touchesRegisteredRepository: false as const,
    startsRealCli: false as const,
    callsRealModel: false as const,
    realDeliveryAuthorized: false as const,
    repositoryScriptExecutionAuthorized: false as const,
    localVerificationToolchain: "v02b_fixture_verifier" as const,
    unverifiedItems: [
      "仅运行内置虚构 deliveryFilter 样例，未在登记项目代码上执行",
      "未调用真实付费模型或外部 CLI",
      "未执行 git commit / push（realDeliveryAuthorized=false）",
    ],
    description: "使用临时虚构 deliveryFilter 副本、现有 V02-C 编排器和 SQLite 证据链执行；登记项目只作为档案绑定，不读取或修改其业务文件。",
  };
}

function buildSupervisedRolesSnapshot(
  resolution: RoleConfigurationResolution,
  sourceMode: "fake_cli" | "real_cli",
): Readonly<Record<AgentRole, SupervisedRepositoryRoleSnapshot>> {
  const toEntry = (role: AgentRole): SupervisedRepositoryRoleSnapshot => {
    const resolved = resolution.roles[role];
    const toolKind: "codex_cli" | "claude_code_cli" =
      resolved.config.toolKind === "claude_code_cli" ? "claude_code_cli" : "codex_cli";
    const requestedModel = resolved.display.requestedModel;
    return {
      toolKind,
      executionMode: sourceMode,
      requestedModel,
      fingerprint: sha256(
        canonicalJson({
          role,
          toolKind,
          executionMode: sourceMode,
          requestedModel,
          connectionId: resolved.config.connectionId,
          maxLaunches: resolved.config.maxLaunches,
        }),
      ),
    };
  };
  return {
    designer: toEntry("designer"),
    tester: toEntry("tester"),
    developer: toEntry("developer"),
    reviewer: toEntry("reviewer"),
  };
}

function buildSupervisedProjectProfileBinding(
  project: ProjectBindingView,
  constraints: string | null,
): ProjectProfileTaskBinding {
  return {
    schemaVersion: "v05c-project-profile-binding.1",
    projectId: project.id,
    projectName: project.name,
    rootPath: project.rootPath,
    baselineSha: project.headSha.toLowerCase(),
    allowedPaths: [...project.allowedPaths],
    forbiddenPaths: [...project.forbiddenPaths],
    protectedPaths: [...project.hardLimits.protectedPaths],
    commands: {
      typecheck: project.commands.typecheck,
      test: project.commands.test,
      build: project.commands.build,
    },
    constraints,
    requiresProfileEvidence: true,
  };
}

function errorCodeOf(error: unknown): string | null {
  if (!isRecord(error) && typeof error !== "object") return null;
  const value = Reflect.get(Object(error), "code");
  return typeof value === "string" ? value : null;
}

function parseProjectBinding(value: unknown, supervised: boolean): ProjectBindingView | null {
  if (!isRecord(value)) return null;
  const hardLimits = value["hardLimits"];
  const commands = value["commands"];
  let identity: RepositoryIdentity | undefined;
  try {
    identity = cleanRepositoryIdentity(value["repositoryIdentity"]);
  } catch {
    return null;
  }
  const id = value["id"];
  const name = value["name"];
  const projectPath = value["path"];
  const rootPath = value["rootPath"];
  const headSha = value["headSha"];
  const configVersion = value["configVersion"];
  const allowedPaths = value["allowedPaths"];
  const forbiddenPaths = value["forbiddenPaths"];
  if (
    typeof id !== "string" || typeof name !== "string" || typeof projectPath !== "string" || typeof rootPath !== "string" ||
    typeof headSha !== "string" || typeof configVersion !== "number" || !Number.isSafeInteger(configVersion) ||
    !Array.isArray(allowedPaths) || !allowedPaths.every((item) => typeof item === "string") ||
    !Array.isArray(forbiddenPaths) || !forbiddenPaths.every((item) => typeof item === "string") ||
    !isRecord(commands) || !isRecord(hardLimits) || identity === undefined
  ) return null;
  const nullableCommand = (item: unknown): item is string | null => item === null || typeof item === "string";
  if (!nullableCommand(commands["typecheck"]) || !nullableCommand(commands["test"]) || !nullableCommand(commands["build"])) return null;
  const protectedPaths = hardLimits["protectedPaths"];
  if (
    typeof hardLimits["allowOutboundRepoContent"] !== "boolean" || hardLimits["allowDependencyInstall"] !== false ||
    typeof hardLimits["allowRepositoryScriptExecution"] !== "boolean" ||
    (!supervised && (hardLimits["allowOutboundRepoContent"] || hardLimits["allowRepositoryScriptExecution"])) ||
    !Array.isArray(protectedPaths) || !protectedPaths.every((item) => typeof item === "string")
  ) return null;
  const changedFiles = value["changedFiles"];
  if (!Array.isArray(changedFiles) || !changedFiles.every((item) => typeof item === "string")) return null;
  return {
    id,
    name,
    path: projectPath,
    rootPath,
    configVersion,
    branch: typeof value["branch"] === "string" ? value["branch"] : null,
    headSha,
    detachedHead: value["detachedHead"] === true,
    dirty: value["dirty"] === true,
    changedFileCount: typeof value["changedFileCount"] === "number" ? value["changedFileCount"] : 0,
    stagedCount: typeof value["stagedCount"] === "number" ? value["stagedCount"] : 0,
    unstagedCount: typeof value["unstagedCount"] === "number" ? value["unstagedCount"] : 0,
    untrackedCount: typeof value["untrackedCount"] === "number" ? value["untrackedCount"] : 0,
    changedFiles,
    commands: { typecheck: commands["typecheck"], test: commands["test"], build: commands["build"] },
    allowedPaths,
    forbiddenPaths,
    hardLimits: {
      allowOutboundRepoContent: hardLimits["allowOutboundRepoContent"],
      allowDependencyInstall: false,
      allowRepositoryScriptExecution: hardLimits["allowRepositoryScriptExecution"],
      protectedPaths,
    },
    repositoryIdentity: identity,
  };
}

function parseLimits(value: unknown): V02CLimits | null {
  if (!isRecord(value)) return null;
  const maxStageMs = value["maxStageMs"];
  const maxTaskMs = value["maxTaskMs"];
  const maxReworkRounds = value["maxReworkRounds"];
  const maxRoleStarts = value["maxRoleStarts"];
  const maxSafeRetries = value["maxSafeRetries"];
  const decisionTtlMs = value["decisionTtlMs"];
  if (
    typeof maxStageMs !== "number" || !Number.isSafeInteger(maxStageMs) || maxStageMs <= 0 ||
    typeof maxTaskMs !== "number" || !Number.isSafeInteger(maxTaskMs) || maxTaskMs <= 0 ||
    typeof maxReworkRounds !== "number" || !Number.isSafeInteger(maxReworkRounds) || maxReworkRounds <= 0 ||
    typeof maxRoleStarts !== "number" || !Number.isSafeInteger(maxRoleStarts) || maxRoleStarts <= 0 ||
    typeof maxSafeRetries !== "number" || !Number.isSafeInteger(maxSafeRetries) || maxSafeRetries <= 0 ||
    typeof decisionTtlMs !== "number" || !Number.isSafeInteger(decisionTtlMs) || decisionTtlMs <= 0
  ) return null;
  const limits: V02CLimits = { maxStageMs, maxTaskMs, maxReworkRounds, maxRoleStarts, maxSafeRetries, decisionTtlMs };
  if (!resolveV02CLimits(limits).ok) return null;
  if ((Object.keys(DEFAULT_BUDGETS) as (keyof V02CLimits)[]).some((key) => limits[key] > DEFAULT_BUDGETS[key])) return null;
  return limits;
}

function sameLimits(left: V02CLimits, right: V02CLimits): boolean {
  return left.maxStageMs === right.maxStageMs &&
    left.maxTaskMs === right.maxTaskMs &&
    left.maxReworkRounds === right.maxReworkRounds &&
    left.maxRoleStarts === right.maxRoleStarts &&
    left.maxSafeRetries === right.maxSafeRetries &&
    left.decisionTtlMs === right.decisionTtlMs;
}

function parseStoredBinding(value: unknown, task: TaskRecord, policy: V02CTaskPolicy | null): StoredTaskBinding | null {
  if (!isRecord(value) || value["schemaVersion"] !== V03B1_TASK_SCHEMA || value["taskId"] !== task.taskId) return null;
  const storedDigest = task.configSnapshot["v03b1BindingDigest"];
  if (
    typeof storedDigest !== "string" || !/^[0-9a-f]{64}$/.test(storedDigest) ||
    storedDigest !== computeStoredBindingDigest(value)
  ) return null;
  const rawExecMode = value["executionMode"];
  if (
    rawExecMode !== V03B1_EXECUTION_MODE &&
    rawExecMode !== V03C_EXECUTION_MODE &&
    rawExecMode !== V05A_SUPERVISED_DELIVERY_MODE
  ) return null;
  const executionMode: WorkbenchTaskExecutionMode = rawExecMode;
  const isIsolated = executionMode === V03C_EXECUTION_MODE;
  const isSupervised = executionMode === V05A_SUPERVISED_DELIVERY_MODE;
  const title = value["title"];
  const requirement = value["requirement"];
  const requirementDigest = value["requirementDigest"];
  const constraints = value["constraints"];
  const project = parseProjectBinding(value["project"], isSupervised);
  const fixture = value["fixture"];
  const configuration = value["configuration"];
  const budgets = value["budgets"];
  const idempotency = value["idempotency"];
  const authorization = value["authorization"];
  const isProfileDrill = executionMode === V03B1_EXECUTION_MODE &&
    task.configSnapshot["fixtureKind"] === "project_profile_offline_drill";
  const expectedFixtureKind = isSupervised
    ? "supervised_repository_workspace"
    : isIsolated
      ? "isolated_project_workspace"
      : isProfileDrill ? "project_profile_offline_drill" : "fictional_delivery_records";
  const authValid = isRecord(authorization) &&
    authorization["registeredRepositoryModification"] === false &&
    (isSupervised
      ? authorization["offlineFixtureExecution"] === false &&
        authorization["realExecution"] === true &&
        (authorization["repositoryScriptExecution"] ?? false) === project?.hardLimits.allowRepositoryScriptExecution &&
        authorization["realDelivery"] === true
      : authorization["realExecution"] === false &&
        authorization["realDelivery"] === false &&
        (isIsolated
          ? authorization["offlineFixtureExecution"] === false &&
            authorization["isolatedProjectPractice"] === true &&
            authorization["repositoryScriptExecution"] === false
          : authorization["offlineFixtureExecution"] === true));
  if (
    typeof title !== "string" || title.trim().length === 0 || title.length > 120 || title !== normalizeTaskRequiredText(title) ||
    typeof requirement !== "string" || requirement.trim().length === 0 || requirement.length > 8000 || requirement !== normalizeTaskRequiredText(requirement) ||
    typeof requirementDigest !== "string" || !/^[0-9a-f]{64}$/.test(requirementDigest) ||
    requirementDigest !== sha256(requirement) ||
    (constraints !== null && (typeof constraints !== "string" || constraints.length > 4000 || constraints !== normalizeTaskOptionalText(constraints))) || project === null ||
    !isRecord(fixture) || fixture["kind"] !== expectedFixtureKind || typeof fixture["rawRequirement"] !== "string" ||
    typeof fixture["baselineRef"] !== "string" || !Array.isArray(fixture["acceptanceCriteria"]) ||
    !isRecord(configuration) || typeof configuration["snapshotId"] !== "string" || configuration["snapshotId"].length < 5 ||
    typeof configuration["snapshotHash"] !== "string" || !/^[0-9a-f]{64}$/.test(configuration["snapshotHash"]) ||
    typeof configuration["previewDigest"] !== "string" || !/^[0-9a-f]{64}$/.test(configuration["previewDigest"]) ||
    configuration["independencePolicy"] !== "independent_session" ||
    !isRecord(budgets) || !isRecord(budgets["roleMaxLaunches"]) ||
    !isRecord(idempotency) || typeof idempotency["keyHash"] !== "string" || !/^[0-9a-f]{64}$/.test(idempotency["keyHash"]) ||
    typeof idempotency["requestDigest"] !== "string" || !/^[0-9a-f]{64}$/.test(idempotency["requestDigest"]) ||
    !authValid
  ) return null;
  const rawKeyHash = idempotency["keyHash"];
  if (
    typeof rawKeyHash !== "string" ||
    (isSupervised
      ? task.taskId !== `task-v05a-${rawKeyHash.slice(0, 24)}` && task.taskId !== `task-v03b1-${rawKeyHash.slice(0, 24)}`
      : task.taskId !== `task-v03b1-${rawKeyHash.slice(0, 24)}`)
  ) return null;
  const limits = parseLimits(budgets["limits"]);
  if (limits === null || policy === null || !sameLimits(limits, policy)) return null;
  const rawRoles = budgets["roleMaxLaunches"];
  const roleLaunches = (role: AgentRole): number | null => {
    const item = rawRoles[role];
    return typeof item === "number" && Number.isSafeInteger(item) && item >= 1 && item <= 4 ? item : null;
  };
  const designer = roleLaunches("designer");
  const developer = roleLaunches("developer");
  const tester = roleLaunches("tester");
  const reviewer = roleLaunches("reviewer");
  if (designer === null || developer === null || tester === null || reviewer === null) return null;
  const acceptanceCriteria: NumberedAcceptanceCriterion[] = [];
  for (const item of fixture["acceptanceCriteria"]) {
    if (!isRecord(item) || typeof item["id"] !== "string" || typeof item["description"] !== "string") return null;
    acceptanceCriteria.push({
      id: item["id"],
      description: item["description"],
      ...(typeof item["verificationMethod"] === "string" ? { verificationMethod: item["verificationMethod"] } : {}),
    });
  }
  const rawBudgetPolicy = budgets["policy"];
  let parsedBudgetPolicy: BudgetPolicyConfig | undefined;
  if (rawBudgetPolicy !== undefined) {
    if (!isRecord(rawBudgetPolicy)) return null;
    const enforcementMode = rawBudgetPolicy["enforcementMode"];
    const maxBudgetUsd = rawBudgetPolicy["maxBudgetUsd"];
    const estimatedAttemptCostUsd = rawBudgetPolicy["estimatedAttemptCostUsd"];
    const hardCapEnforced = rawBudgetPolicy["hardCapEnforced"];
    const countAndTimeLimitsAccepted = rawBudgetPolicy["countAndTimeLimitsAccepted"];
    if (
      (enforcementMode !== "count_and_time" && enforcementMode !== "strict_monetary") ||
      (maxBudgetUsd !== null && (typeof maxBudgetUsd !== "number" || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) ||
      (estimatedAttemptCostUsd !== null && (typeof estimatedAttemptCostUsd !== "number" || !Number.isFinite(estimatedAttemptCostUsd) || estimatedAttemptCostUsd <= 0)) ||
      typeof hardCapEnforced !== "boolean" ||
      typeof countAndTimeLimitsAccepted !== "boolean"
    ) return null;
    if (
      policy.budgetMode !== enforcementMode ||
      policy.maxBudgetUsd !== maxBudgetUsd ||
      policy.estimatedAttemptCostUsd !== estimatedAttemptCostUsd ||
      policy.hardCapEnforced !== hardCapEnforced ||
      policy.countAndTimeLimitsAccepted !== countAndTimeLimitsAccepted
    ) return null;
    parsedBudgetPolicy = {
      enforcementMode,
      maxBudgetUsd,
      estimatedAttemptCostUsd,
      hardCapEnforced,
      countAndTimeLimitsAccepted,
    };
  }
  const binding: StoredTaskBinding = {
    schemaVersion: V03B1_TASK_SCHEMA,
    taskId: task.taskId,
    title,
    requirement,
    requirementDigest,
    constraints,
    executionMode,
    fixture: {
      kind: expectedFixtureKind,
      rawRequirement: fixture["rawRequirement"],
      baselineRef: fixture["baselineRef"],
      acceptanceCriteria,
    },
    project,
    configuration: {
      snapshotId: configuration["snapshotId"],
      snapshotHash: configuration["snapshotHash"],
      previewDigest: configuration["previewDigest"],
      independencePolicy: "independent_session",
    },
    budgets: {
      limits,
      roleMaxLaunches: { designer, developer, tester, reviewer },
      ...(parsedBudgetPolicy !== undefined ? { policy: parsedBudgetPolicy } : {}),
    },
    idempotency: { keyHash: idempotency["keyHash"], requestDigest: idempotency["requestDigest"] },
    authorization: isSupervised
      ? {
          offlineFixtureExecution: false,
          realExecution: true,
          ...(authorization["repositoryScriptExecution"] === true ? { repositoryScriptExecution: true } : {}),
          registeredRepositoryModification: false,
          realDelivery: true,
        }
      : isIsolated
        ? {
            offlineFixtureExecution: false,
            isolatedProjectPractice: true,
            realExecution: false,
            registeredRepositoryModification: false,
            repositoryScriptExecution: false,
            realDelivery: false,
          }
        : {
            offlineFixtureExecution: true,
            realExecution: false,
            registeredRepositoryModification: false,
            realDelivery: false,
          },
  };
  if (isSupervised) {
    const profile = parseProjectProfileBinding(task.configSnapshot);
    if (task.configSnapshot["supervisedHostAuth"] !== undefined &&
        (!profile || canonicalJson(profile) !== canonicalJson(buildSupervisedProjectProfileBinding(project, binding.constraints)))) return null;
    if (
      binding.fixture.rawRequirement !== binding.requirement ||
      binding.fixture.baselineRef !== task.baselineRef ||
      binding.fixture.baselineRef.trim().length === 0
    ) return null;
  } else if (isIsolated) {
    const practice = parseIsolatedProjectConfig(task.configSnapshot);
    if (practice === null) return null;
    if (
      binding.fixture.rawRequirement !== binding.requirement ||
      binding.fixture.baselineRef !== binding.project.headSha.toLowerCase() ||
      binding.fixture.baselineRef !== task.baselineRef ||
      practice.headSha !== binding.project.headSha.toLowerCase() ||
      practice.projectId !== binding.project.id ||
      practice.projectConfigVersion !== binding.project.configVersion ||
      comparableStoredPath(practice.sourceRepoPath) !== comparableStoredPath(binding.project.path) ||
      !sameIdentity(practice.repositoryIdentity, binding.project.repositoryIdentity) ||
      canonicalJson(practice.allowedPaths) !== canonicalJson(binding.project.allowedPaths) ||
      canonicalJson(practice.forbiddenPaths) !== canonicalJson(binding.project.forbiddenPaths) ||
      canonicalJson(practice.protectedPaths) !== canonicalJson(binding.project.hardLimits.protectedPaths) ||
      (practice.constraints ?? null) !== binding.constraints
    ) return null;
  } else if (isProfileDrill) {
    const profile = parseProjectProfileBinding(task.configSnapshot);
    if (profile === null || profile.projectId !== project.id ||
        profile.baselineSha !== task.baselineRef || profile.baselineSha !== project.headSha ||
        binding.fixture.baselineRef !== task.baselineRef || binding.fixture.rawRequirement !== requirement ||
        comparableStoredPath(profile.rootPath) !== comparableStoredPath(project.rootPath) ||
        canonicalJson(profile.commands) !== canonicalJson(project.commands) ||
        canonicalJson(profile.allowedPaths) !== canonicalJson(project.allowedPaths) ||
        canonicalJson(profile.forbiddenPaths) !== canonicalJson(project.forbiddenPaths) ||
        canonicalJson(profile.protectedPaths) !== canonicalJson(project.hardLimits.protectedPaths) ||
        profile.constraints !== binding.constraints) return null;
  } else {
    if (binding.fixture.rawRequirement !== V02B_DEFAULT_RAW_REQUIREMENT) return null;
    if (binding.fixture.baselineRef !== computeDeliveryRecordsBaselineRef() || binding.fixture.baselineRef !== task.baselineRef) return null;
    if (canonicalJson(binding.fixture.acceptanceCriteria) !== canonicalJson(V02B_FROZEN_ACCEPTANCE_CRITERIA)) return null;
  }
  if (comparableStoredPath(binding.project.path) !== comparableStoredPath(binding.project.rootPath)) return null;
  if (!/^[0-9a-fA-F]{7,64}$/.test(binding.project.headSha)) return null;

  const expectedWorkspaceKey = isSupervised
    ? `v05a-supervised-${task.taskId}`
    : isIsolated
      ? `v03c-isolated-${task.taskId}`
      : `v03b1-offline-${task.taskId}`;
  const sourceModeValid = isSupervised
    ? (task.configSnapshot["sourceMode"] === "real_cli" && task.configSnapshot["simulated"] === false) ||
      (task.configSnapshot["sourceMode"] === "fake_cli" && task.configSnapshot["simulated"] === true)
    : task.configSnapshot["sourceMode"] === "mock" && task.configSnapshot["simulated"] === true;
  const persistedLimits = parseLimits((isRecord(task.configSnapshot["v02c"]) ? task.configSnapshot["v02c"]["limits"] : null));
  const persistedEvidenceDir = task.configSnapshot["evidenceDir"];
  const persistedBaseline = task.configSnapshot["baselineRef"];
  const persistedWorkspaceKey = task.configSnapshot["workspaceKey"];
  const persistedIndependence = task.configSnapshot["independencePolicy"];
  if (
    task.workflowMode !== "four_role_v02c" || task.workspaceKey !== expectedWorkspaceKey ||
    !sourceModeValid ||
    persistedWorkspaceKey !== expectedWorkspaceKey ||
    typeof persistedEvidenceDir !== "string" || comparableStoredPath(persistedEvidenceDir) !== comparableStoredPath(task.evidenceDir) ||
    persistedBaseline !== binding.fixture.baselineRef || persistedIndependence !== "independent_session" ||
    persistedLimits === null || !sameLimits(persistedLimits, limits)
  ) return null;
  const rawV02c = task.configSnapshot["v02c"];
  const rawScenario = isRecord(rawV02c) ? rawV02c["scenario"] : null;
  if (!isRecord(rawV02c) || typeof rawScenario !== "string" || !(V02C_SCENARIOS as readonly string[]).includes(rawScenario as V02CScenario)) return null;
  if (rawV02c["roleMaxLaunches"] !== undefined) {
    const rawV02cRoleLimits = rawV02c["roleMaxLaunches"];
    if (!isRecord(rawV02cRoleLimits)) return null;
    for (const role of ROLE_KEYS) {
      if (rawV02cRoleLimits[role] !== binding.budgets.roleMaxLaunches[role]) return null;
    }
  }
  const persistedWorkspaceParent = task.configSnapshot["tempWorkspaceParent"];
  if (
    persistedWorkspaceParent !== undefined &&
    (typeof persistedWorkspaceParent !== "string" || persistedWorkspaceParent.length === 0 ||
      persistedWorkspaceParent.length > 4096 || !path.isAbsolute(persistedWorkspaceParent) ||
      /[\u0000-\u001f\u007f]/.test(persistedWorkspaceParent))
  ) return null;
  const persistedTempRoot = task.configSnapshot["tempWorkspaceRoot"];
  if (
    persistedTempRoot !== undefined &&
    (typeof persistedTempRoot !== "string" || persistedTempRoot.length === 0 || persistedTempRoot.length > 4096 ||
      !path.isAbsolute(persistedTempRoot) || /[\u0000-\u001f\u007f]/.test(persistedTempRoot))
  ) return null;
  return binding;
}

function isPathInsideOrEqual(targetPath: string, rootPath: string): boolean {
  const normalizedTarget = comparableFilesystemPath(targetPath);
  const normalizedRoot = comparableFilesystemPath(rootPath);
  if (normalizedTarget === normalizedRoot) return true;
  const rel = path.relative(normalizedRoot, normalizedTarget);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function taskProgress(nodes: readonly ExecutionNodeRecord[]): Task.TaskListItem["progress"] {
  const ordered = [...nodes].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || right.nodeId.localeCompare(left.nodeId));
  const active = ordered.find(node => node.status === "running") ?? ordered[0];
  return {
    totalNodes: nodes.length,
    completedNodes: nodes.filter(node => node.status === "completed").length,
    currentNode: active ? {
      nodeId: active.nodeId, nodeKey: active.nodeKey, nodeType: active.nodeType,
      role: active.role, round: active.round, status: active.status,
    } : null,
  };
}

function taskCursor(cursor: string | undefined): { createdAt: string; taskId: string } | null {
  if (cursor === undefined) return null;
  if (cursor.length <= 256 && /^[a-zA-Z0-9_-]+$/.test(cursor)) {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const [createdAt, taskId, extra] = decoded.split("|");
    if (createdAt && taskId && extra === undefined && Number.isFinite(Date.parse(createdAt)) &&
        /^task-(?:v03b1|v05a)-[a-f0-9]{24}$/.test(taskId) && Buffer.from(decoded).toString("base64url") === cursor) {
      return { createdAt, taskId };
    }
  }
  throw new WorkbenchTaskError(400, "validation_error", "无效的任务分页游标。");
}

export class WorkbenchTaskService {
  private readonly store: WorkbenchStore;
  private readonly roleConfigService: RoleConfigService;
  private readonly stateStore: SqliteStateStore;
  private readonly stateDbPath: string;
  private readonly evidenceBaseDir: string;
  private readonly inspectProject: (projectPath: string) => Promise<RepositoryInspection>;
  private readonly feishuDispatchPolicy: WorkbenchTaskServiceOptions["feishuDispatchPolicy"];
  private readonly supervisedDelivery: SupervisedDeliveryHostOptions | undefined;
  private readonly deliveryPolicy: GitDelivererPolicyOptions | undefined;
  private readonly now: () => number;
  private readonly testHooks: WorkbenchTaskServiceOptions["testHooks"];
  private readonly inFlight = new Map<string, InFlightTaskEntry>();
  private startupReconciliation: StartupReconciliationReport | null = null;

  constructor(options: WorkbenchTaskServiceOptions) {
    this.store = options.store;
    this.roleConfigService = options.roleConfigService;
    this.stateStore = options.stateStore;
    this.stateDbPath = path.resolve(options.stateDbPath);
    this.evidenceBaseDir = path.resolve(options.evidenceBaseDir);
    this.inspectProject = options.inspectProject;
    this.feishuDispatchPolicy = options.feishuDispatchPolicy;
    this.supervisedDelivery = options.supervisedDelivery;
    this.deliveryPolicy = options.deliveryPolicy;
    this.now = options.now ?? Date.now;
    this.testHooks = options.testHooks;
  }

  getCapabilities(): Task.WorkbenchCapabilitiesView {
    const auth = evaluateSupervisedHostAuthorization(this.supervisedDelivery, null);
    const credCheck = validateDeliveryCredentialRef(this.deliveryPolicy?.credential, this.deliveryPolicy?.env);
    const approvedIds = auth.allowedProjectIds.filter(id => {
      const project = this.store.get(id);
      if (!project) return false;
      const limits = this.store.supervisedHardLimits(project);
      return limits.allowRepositoryScriptExecution && (this.supervisedDelivery?.execution?.kind !== "real_cli" || limits.allowOutboundRepoContent);
    });
    return {
      schemaVersion: "v05d.workbench-capabilities.1",
      supervisedDelivery: {
        enabled: auth.enabled && approvedIds.length > 0 && this.supervisedDelivery?.execution !== undefined &&
          this.supervisedDelivery.execution.external?.authorized !== false &&
          this.deliveryPolicy !== undefined && this.deliveryPolicy.mode !== "disabled" &&
          (this.supervisedDelivery.execution.kind !== "fake_cli" ||
            (this.deliveryPolicy.mode === "local_bare_test_remote" &&
             supervisedBareRootDigest(this.deliveryPolicy.allowedBareRemoteRoot) !== null)),
        revoked: auth.revoked,
        authorizedBy: auth.authorizedBy,
        authorizedAt: auth.authorizedAt,
        revocationReason: auth.revoked ? auth.reason : null,
        allowedProjectIds: approvedIds,
        deliveryPolicyMode: this.deliveryPolicy?.mode ?? "disabled",
        allowedRemoteFingerprintCount: this.deliveryPolicy?.allowedRemoteFingerprints?.length ?? 0,
        credential: credCheck.status,
      },
    };
  }

  private evaluateSupervisedHostAuthForTask(
    task: TaskRecord,
    projectId: string | null,
  ): SupervisedHostAuthEvaluation | null {
    const requiresHostAuth = requiresSupervisedGrant(task.configSnapshot);
    if (!requiresHostAuth && this.supervisedDelivery === undefined) {
      return null;
    }
    const policyError = supervisedTaskPolicyError(this.supervisedDelivery, projectId, task.configSnapshot,
      projectId ? this.store.get(projectId)?.configVersion : undefined);
    if (policyError || !hasMatchingFakeCliScope(task.configSnapshot, this.deliveryPolicy)) {
      const reason = policyError ?? "受限临时裸库范围未配置或发生变化，禁止替身执行和交付。";
      return {
        authorized: false, enabled: false, revoked: true, code: "supervised_delivery_authorization_revoked",
        reason, authorizedBy: null, authorizedAt: null, allowedProjectIds: [],
        view: { authorized: false, revoked: true, authorizedBy: null, reason },
      };
    }
    if (requiresHostAuth && this.supervisedDelivery === undefined) {
      const reason = "服务重启后可信宿主未授予受控真实交付授权，原授权已失效。";
      return {
        authorized: false,
        enabled: false,
        revoked: true,
        code: "supervised_delivery_authorization_revoked",
        reason,
        authorizedBy: null,
        authorizedAt: null,
        allowedProjectIds: [],
        view: { authorized: false, revoked: true, authorizedBy: null, reason },
      };
    }
    return evaluateSupervisedHostAuthorization(this.supervisedDelivery, projectId);
  }

  nowMs(): number {
    return this.now();
  }

  getStartupReconciliation(): StartupReconciliationReport | null {
    return this.startupReconciliation;
  }

  reconcileOnStartup(): StartupReconciliationReport {
    const checkedAt = new Date().toISOString();
    recoverInterruptedGitDeliveriesOnStartup(this.stateStore);
    const rows = this.stateStore.listAllWorkbenchRows();
    const entries: StartupTaskReconciliationEntry[] = [];
    let corruptRowCount = 0;
    let activeWriterCount = 0;
    let resumableCount = 0;
    let waitingDecisionCount = 0;
    let markedNeedsInspectionCount = 0;

    for (const row of rows) {
      if (row.task === null) {
        corruptRowCount += 1;
        entries.push({
          taskId: row.taskId,
          previousStatus: null,
          status: "needs_inspection",
          outcome: "corrupt_row",
          blockers: ["任务持久化记录损坏，已隔离为只读异常条目，不影响其他任务。"],
          failureCodes: ["task_data_invalid"],
          remainingBudget: null,
        });
        continue;
      }
      const task = row.task;
      const previousStatus = task.status;
      try {
        let remainingBudget: StartupTaskReconciliationEntry["remainingBudget"] = null;
        const evidenceDirValid = isPathInsideOrEqual(task.evidenceDir, this.evidenceBaseDir);
        const orchestrator = evidenceDirValid ? new V02COrchestrator(this.stateStore, task.evidenceDir, { now: this.now }) : null;
        if (orchestrator !== null) {
          try {
            const usage = orchestrator.getUsage(task.taskId);
            remainingBudget = { ...usage.remaining };
          } catch {
            remainingBudget = null;
          }
        }
        if (task.status === "cancelled") {
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: task.status,
            outcome: "cancelled",
            blockers: [],
            failureCodes: [],
            remainingBudget,
          });
          continue;
        }
        if (task.status === "blocked" || task.status === "failed") {
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: task.status,
            outcome: "terminal",
            blockers: task.statusReason ? [task.statusReason] : [],
            failureCodes: task.failureCode ? [task.failureCode] : [],
            remainingBudget,
          });
          continue;
        }
        const lease = this.stateStore.getWorkspaceLease(task.workspaceKey);
        const activeWriterAlive =
          lease !== null &&
          lease.status === "active" &&
          (isPidAlive(lease.holderPid) || (lease.childPid !== null && isPidAlive(lease.childPid)));
        if (activeWriterAlive) {
          activeWriterCount += 1;
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: task.status,
            outcome: "blocked_active_writer",
            blockers: [`活跃写入者仍在持有工作区租约（pid=${String(lease.holderPid)}${lease.childPid !== null ? `, childPid=${String(lease.childPid)}` : ""}），启动核查禁止接管。`],
            failureCodes: ["writer_lease_busy"],
            remainingBudget,
          });
          continue;
        }
        const bindingState = this.bindingFromTask(task);
        const configuration = this.readConfiguration(bindingState.binding);
        const configBlockers: string[] = [];
        const configFailureCodes: string[] = [];
        if (!evidenceDirValid) {
          configBlockers.push("任务证据目录超出受控运行目录边界，禁止续跑。");
          configFailureCodes.push("evidence_path_invalid");
        }
        if (bindingState.state !== "valid") {
          configBlockers.push("任务冻结配置绑定缺失或与创建记录不一致，已保留现场并禁止续跑。");
          configFailureCodes.push("binding_integrity_failed");
        }
        if (!configuration.valid) {
          configBlockers.push("冻结角色配置快照缺失或完整性校验失败，已保留现场并禁止续跑。");
          configFailureCodes.push("configuration_snapshot_invalid");
        }
        const inspection = orchestrator !== null
          ? orchestrator.inspectRecovery(task.taskId, { readOnly: false })
          : null;
        if (inspection?.failureCodes.includes("budget_ledger_mismatch")) remainingBudget = null;
        if (configBlockers.length > 0) {
          let currentTask = this.readTask(task.taskId) ?? task;
          if (currentTask.status !== "needs_inspection" && canTransitionTask(currentTask.status, "needs_inspection")) {
            const nowIso = new Date().toISOString();
            const reason = `启动核查阻断：${configBlockers.join(" ")}`;
            const failureCode = configFailureCodes[0] ?? "binding_integrity_failed";
            currentTask = this.stateStore.runInTransaction(() => {
              const latest = this.readTask(task.taskId) ?? currentTask;
              if (latest.status === "needs_inspection" || !canTransitionTask(latest.status, "needs_inspection")) {
                return latest;
              }
              const updated = this.stateStore.updateTask({
                taskId: latest.taskId,
                expectedStateVersion: latest.stateVersion,
                status: "needs_inspection",
                statusReason: reason,
                failureCode,
                updatedAt: nowIso,
              });
              this.stateStore.appendEvent({
                taskId: updated.taskId,
                requirementVersion: updated.currentRequirementVersion,
                eventType: "task_status_changed",
                processingResult: "applied",
                payload: { from: latest.status, to: "needs_inspection", reason, failureCode },
                createdAt: nowIso,
              });
              this.stateStore.appendEvent({
                taskId: updated.taskId,
                requirementVersion: updated.currentRequirementVersion,
                eventType: "recovery_blocked",
                processingResult: "applied",
                rejectionReason: reason,
                payload: {
                  verdict: "needs_inspection",
                  source: "startup_reconciliation",
                  failureCodes: [...new Set([...configFailureCodes, ...(inspection?.failureCodes ?? [])])],
                },
                createdAt: nowIso,
              });
              return updated;
            });
          }
          const newlyMarked = previousStatus !== "needs_inspection" && currentTask.status === "needs_inspection";
          if (newlyMarked) markedNeedsInspectionCount += 1;
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: currentTask.status,
            outcome: newlyMarked ? "marked_needs_inspection" : "already_needs_inspection",
            blockers: [...new Set([...configBlockers, ...(inspection?.blockers ?? [])])],
            failureCodes: [...new Set([...configFailureCodes, ...(inspection?.failureCodes ?? [])])],
            remainingBudget,
          });
          continue;
        }
        if (inspection === null) {
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: task.status,
            outcome: "already_needs_inspection",
            blockers: ["无法初始化恢复核查器。"],
            failureCodes: ["unknown_process_state"],
            remainingBudget,
          });
          continue;
        }
        if (inspection.verdict === "blocked_active_writer") {
          activeWriterCount += 1;
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: inspection.taskStatus,
            outcome: "blocked_active_writer",
            blockers: inspection.blockers,
            failureCodes: inspection.failureCodes,
            remainingBudget,
          });
        } else if (inspection.verdict === "needs_inspection") {
          const newlyMarked = previousStatus !== "needs_inspection" && inspection.taskStatus === "needs_inspection";
          if (newlyMarked) markedNeedsInspectionCount += 1;
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: inspection.taskStatus,
            outcome: newlyMarked ? "marked_needs_inspection" : "already_needs_inspection",
            blockers: inspection.blockers,
            failureCodes: inspection.failureCodes,
            remainingBudget,
          });
        } else if (inspection.verdict === "waiting_decision") {
          waitingDecisionCount += 1;
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: inspection.taskStatus,
            outcome: inspection.failureCodes.includes("decision_expired") ? "waiting_decision_expired" : "waiting_decision",
            blockers: inspection.blockers,
            failureCodes: inspection.failureCodes,
            remainingBudget,
          });
        } else if (inspection.verdict === "resumable") {
          resumableCount += 1;
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: inspection.taskStatus,
            outcome: "clean_resumable",
            blockers: [],
            failureCodes: [],
            remainingBudget,
          });
        } else if (inspection.verdict === "cancelled") {
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: inspection.taskStatus,
            outcome: "cancelled",
            blockers: [],
            failureCodes: [],
            remainingBudget,
          });
        } else {
          entries.push({
            taskId: task.taskId,
            previousStatus,
            status: inspection.taskStatus,
            outcome: "terminal",
            blockers: inspection.blockers,
            failureCodes: inspection.failureCodes,
            remainingBudget,
          });
        }
      } catch (error: unknown) {
        corruptRowCount += 1;
        const safe = sanitizeThrownError(error);
        entries.push({
          taskId: task.taskId,
          previousStatus,
          status: "needs_inspection",
          outcome: "corrupt_row",
          blockers: [`启动核查隔离单条异常任务：${redactText(safe.message)}`],
          failureCodes: ["task_data_invalid"],
          remainingBudget: null,
        });
      }
    }

    const report: StartupReconciliationReport = {
      checkedAt,
      totalTasks: rows.length,
      inspectedCount: entries.length,
      corruptRowCount,
      activeWriterCount,
      resumableCount,
      waitingDecisionCount,
      markedNeedsInspectionCount,
      entries,
    };
    this.startupReconciliation = report;
    return report;
  }

  private pathIsolationIssues(
    project: ProjectBindingView,
    taskId: string,
    extra?: {
      readonly taskEvidenceDir?: string;
      readonly workspaceParent?: string | null;
    },
  ): readonly RuntimePathIsolationIssue[] {
    const repositoryPaths: string[] = [];
    const seenRepositoryPaths = new Set<string>();
    const addRepositoryPath = (candidate: string): void => {
      const key = comparableFilesystemPath(candidate);
      if (seenRepositoryPaths.has(key)) return;
      seenRepositoryPaths.add(key);
      repositoryPaths.push(candidate);
    };
    addRepositoryPath(project.path);
    addRepositoryPath(project.rootPath);
    addRepositoryPath(project.repositoryIdentity.worktreeRoot.path);
    addRepositoryPath(project.repositoryIdentity.gitDir.path);
    addRepositoryPath(project.repositoryIdentity.commonDir.path);
    // A task may only write into runtime paths isolated from every registered
    // project, not just the project selected for the task. Use the persisted
    // registry and include worktree/git/common paths so linked worktrees and
    // shared git directories are covered as well as aliases resolved above.
    for (const registered of this.store.list()) {
      addRepositoryPath(registered.path);
      addRepositoryPath(registered.git.rootPath);
      const identity = registered.repositoryIdentity;
      if (identity !== null) {
        addRepositoryPath(identity.worktreeRoot.path);
        addRepositoryPath(identity.gitDir.path);
        addRepositoryPath(identity.commonDir.path);
      }
    }
    const taskEvidenceDir = extra?.taskEvidenceDir ?? path.join(this.evidenceBaseDir, taskId);
    const workspaceParent = extra?.workspaceParent !== undefined ? extra.workspaceParent : taskWorkspaceParent(taskId);
    const runtimePaths: Array<{ readonly label: string; readonly path: string }> = [
      { label: "状态数据库", path: this.stateDbPath },
      { label: "证据目录", path: this.evidenceBaseDir },
      { label: "任务证据目录", path: taskEvidenceDir },
    ];
    if (workspaceParent !== null) {
      runtimePaths.push({ label: "临时工作区", path: workspaceParent });
    }
    const issues: RuntimePathIsolationIssue[] = [];
    for (const runtime of runtimePaths) {
      for (const repositoryPath of repositoryPaths) {
        if (pathsOverlap(runtime.path, repositoryPath)) {
          issues.push({
            runtimeLabel: runtime.label,
            runtimePath: canonicalFilesystemPath(runtime.path),
            repositoryPath: canonicalFilesystemPath(repositoryPath),
          });
          break;
        }
      }
    }
    return issues;
  }

  private runtimePathOverlapError(issues: readonly RuntimePathIsolationIssue[]): WorkbenchTaskError {
    const summary = issues.map((item) => `${item.runtimeLabel}:${item.runtimePath}`).join("；");
    return new WorkbenchTaskError(
      409,
      "runtime_path_overlap",
      `运行数据路径与登记仓库重叠，无法保证只读隔离，已阻断任务且未写入仓库：${summary}。`,
      { issues },
    );
  }

  private mapInspectionError(error: unknown): WorkbenchTaskError {
    const code = errorCodeOf(error);
    const message = code === "path_not_found" || code === "not_directory"
      ? "已登记项目路径不存在或不再是目录，任务已在创建前阻断。"
      : code === "permission_denied"
        ? "无法只读检查已登记项目，任务已在创建前阻断。"
        : "已登记项目当前无法通过只读仓库检查，任务已在创建前阻断；原项目档案未被修改。";
    return new WorkbenchTaskError(409, "project_unavailable", message, { sourceCode: code ?? "inspection_failed" });
  }

  private async resolveProject(projectId: string): Promise<{ readonly project: ProjectRecord; readonly inspected: RepositoryInspection }> {
    const project = this.store.get(projectId);
    if (project === null) throw new WorkbenchTaskError(404, "project_not_found", "项目档案不存在。");
    if (project.repositoryIdentity === null) {
      throw new WorkbenchTaskError(409, "project_identity_unverified", "该历史项目档案缺少本地仓库实体身份，不能作为新任务的授权项目；请重新只读检查并登记。");
    }
    if (project.git.emptyRepository || project.git.headSha === null) {
      throw new WorkbenchTaskError(409, "project_baseline_missing", "空仓库没有可冻结的基线 HEAD，不能创建任务。请先创建提交并刷新项目档案。");
    }
    let inspected: RepositoryInspection;
    try {
      inspected = await this.inspectProject(project.path);
    } catch (error: unknown) {
      throw this.mapInspectionError(error);
    }
    if (
      inspected.path !== project.path || inspected.git.rootPath !== project.path ||
      !sameIdentity(inspected.repositoryIdentity, project.repositoryIdentity)
    ) {
      throw new WorkbenchTaskError(409, "repository_identity_mismatch", "项目路径、Git 根目录或仓库实体身份已经漂移；已阻断任务，原项目档案和真实仓库均未被修改。");
    }
    if (inspected.git.headSha !== project.git.headSha) {
      throw new WorkbenchTaskError(409, "project_head_changed", "仓库当前 HEAD 与已登记基线不一致；请先刷新项目档案并重新确认，不能用旧基线创建任务。");
    }
    if (inspected.git.branch !== project.git.branch) {
      throw new WorkbenchTaskError(409, "project_branch_changed", "仓库当前分支与已登记档案不一致；请先刷新项目档案并重新确认。");
    }
    return { project, inspected };
  }

  private async evaluate(input: TaskRequestInput): Promise<Evaluation> {
    const { project, inspected } = await this.resolveProject(input.projectId);
    if (
      (input.expectedProjectConfigVersion !== undefined && input.expectedProjectConfigVersion !== project.configVersion) ||
      (input.expectedProjectHeadSha !== undefined && input.expectedProjectHeadSha !== project.git.headSha) ||
      (input.expectedRepositoryIdentity !== undefined && project.repositoryIdentity !== null && !sameIdentity(input.expectedRepositoryIdentity, project.repositoryIdentity))
    ) {
      throw new WorkbenchTaskError(409, "project_stale", "项目档案、基线或仓库身份在预览后发生变化，请重新加载项目并检查任务。", {
        currentConfigVersion: project.configVersion,
        currentHeadSha: project.git.headSha,
      });
    }
    const registered = projectBindingFrom(project, inspected);
    const projectBinding = input.executionMode === V05A_SUPERVISED_DELIVERY_MODE
      ? { ...registered, hardLimits: this.store.supervisedHardLimits(project) }
      : registered;
    const pathIsolationIssues = this.pathIsolationIssues(projectBinding, "preview");
    const resolveRequest: Record<string, unknown> = { projectId: project.id };
    if (Object.keys(input.overrides).length > 0) resolveRequest["overrides"] = input.overrides;
    let resolution: RoleConfigurationResolution;
    try {
      resolution = this.roleConfigService.resolve(resolveRequest);
    } catch (error: unknown) {
      if (error instanceof RoleConfigError) throw error;
      throw error;
    }
    const budgetEval = evaluateBudgetPolicyForWorkbench(input, resolution);
    let previewDigest = taskPreviewDigest(input, projectBinding, resolution, input.budgets, budgetEval.resolvedPolicy);
    const blockers: string[] = [];
    const warnings: string[] = [...resolution.checks.warnings];
    if (budgetEval.blocker !== null) {
      blockers.push(budgetEval.blocker);
    }
    if (pathIsolationIssues.length > 0) {
      blockers.push(`runtime_path_overlap: ${this.runtimePathOverlapError(pathIsolationIssues).message}`);
    }
    if (!resolution.checks.configurationValid || !resolution.checks.canFreeze) {
      blockers.push(...(resolution.checks.blockers.length > 0 ? resolution.checks.blockers : ["configuration_invalid: 四角色配置未通过离线结构检查。"]));
    }
    if (resolution.independencePolicy === "strict_cross_model") {
      blockers.push("offline_mock_strict_unsupported: strict_cross_model 需要可信实际模型核验；当前工作台演练或未核验执行模式不能伪造该证据，也不会自动降级为 independent_session。请绑定带独立会话策略的个人模板后再继续。");
    }
    let supervisedHostAuth: SupervisedHostAuthEvaluation | undefined;
    let supervisedRemote: InspectedRemote | undefined;
    let supervisedRoles: Evaluation["supervisedRoles"];
    let supervisedSourceMode: "fake_cli" | "real_cli" | undefined;
    if (input.executionMode === V05A_SUPERVISED_DELIVERY_MODE) {
      supervisedHostAuth = evaluateSupervisedHostAuthorization(this.supervisedDelivery, projectBinding.id);
      const executionCfg = this.supervisedDelivery?.execution;
      supervisedSourceMode = executionCfg?.kind === "real_cli" ? "real_cli" : executionCfg?.kind === "fake_cli" ? "fake_cli" : undefined;
      if (!supervisedHostAuth.authorized) {
        blockers.push(
          `${supervisedHostAuth.code ?? "supervised_delivery_not_authorized"}: ${supervisedHostAuth.reason ?? "可信宿主未授权受控真实交付，前端或客户端不可自授该权限。"}`,
        );
      }
      if (!projectBinding.hardLimits.allowRepositoryScriptExecution) {
        blockers.push("project_scripts_forbidden: 本项目未授权在隔离副本执行仓库验证脚本。");
      }
      if (supervisedSourceMode === "real_cli" && !projectBinding.hardLimits.allowOutboundRepoContent) {
        blockers.push("project_outbound_forbidden: 本项目未授权将仓库内容发送至模型。");
      }
      const behaviorError = supervisedConstraintError(input.constraints, supervisedSourceMode === "real_cli");
      if (behaviorError) blockers.push("supervised_behavior_forbidden: " + behaviorError);
      const effectiveDeliveryPolicy = this.deliveryPolicy ?? { mode: "disabled" as const };
      if (effectiveDeliveryPolicy.mode === "disabled") {
        blockers.push("delivery_policy_disabled: 当前服务 Git 交付策略为 disabled，未授权向任何远端推送。");
      }
      if (executionCfg?.external && executionCfg.external.authorized !== true) {
        blockers.push("supervised_execution_not_authorized: 四角色执行未获宿主明确授权。");
      }
      if (executionCfg === undefined) {
        blockers.push("supervised_execution_backend_missing: 可信宿主未配置受控交付执行后端（execution）。");
      } else if (executionCfg.kind === "fake_cli" && (executionCfg.roleProvider
          ? executionCfg.external !== undefined : executionCfg.external?.testHooks === undefined)) {
        blockers.push("supervised_execution_backend_invalid: fake_cli 执行后端缺少有效的角色替身或 testHooks。");
      } else if (executionCfg.kind === "real_cli" && (executionCfg.external === undefined || executionCfg.external.testHooks !== undefined)) {
        blockers.push("supervised_execution_backend_invalid: real_cli 执行后端缺少有效的真实 CLI 角色配置。");
      }
      supervisedRemote = await inspectGitRemote(
        projectBinding.rootPath,
        effectiveDeliveryPolicy.defaultRemoteName ?? "origin",
        effectiveDeliveryPolicy,
      );
      if (supervisedRemote.plaintextCredentialDetected) {
        blockers.push(`delivery_plaintext_credential_forbidden: ${supervisedRemote.diagnostic ?? "远端 URL 包含明文凭据，严禁执行受控交付。"}`);
      } else if (supervisedRemote.remoteKind === "none") {
        blockers.push(`delivery_remote_missing: ${supervisedRemote.diagnostic ?? "仓库未配置可用 Git 远端。"}`);
      } else if (!supervisedRemote.remoteAllowedByPolicy) {
        blockers.push(`delivery_policy_blocked: ${supervisedRemote.diagnostic ?? "当前交付策略禁止向该远端推送。"}`);
      }
      if (supervisedSourceMode === "fake_cli" && supervisedRemote.remoteKind === "network") {
        blockers.push("fake_cli_network_delivery_forbidden: 使用 fake_cli 离线替身执行后端时严禁指向网络远端，仅允许本地临时裸仓库。");
      }
      if (supervisedSourceMode === "fake_cli" && (effectiveDeliveryPolicy.mode !== "local_bare_test_remote" ||
          !supervisedBareRootDigest(effectiveDeliveryPolicy.allowedBareRemoteRoot))) {
        blockers.push("fake_cli_local_bare_policy_required: 替身执行只允许使用受限临时裸库策略。");
      }
      if (projectBinding.allowedPaths.length === 0) {
        blockers.push("supervised_allowed_paths_required: 受控交付任务必须明确设置允许修改范围（allowedPaths）。");
      }
      if (
        projectBinding.commands.typecheck === null &&
        projectBinding.commands.test === null &&
        projectBinding.commands.build === null
      ) {
        blockers.push("supervised_verification_command_required: 受控交付任务要求项目档案至少配置一项可验证命令（typecheck / test / build）。");
      }
      if (!/^[0-9a-f]{40}$/i.test(projectBinding.headSha)) {
        blockers.push("supervised_full_head_required: 受控交付任务需要完整的 40 位 Git 基线 HEAD 提交哈希。");
      }
      const constraintPolicy = applyConstraintsToPathPolicy(
        {
          allowedPaths: projectBinding.allowedPaths,
          forbiddenPaths: projectBinding.forbiddenPaths,
          protectedPaths: projectBinding.hardLimits.protectedPaths,
        },
        input.constraints,
      );
      if (constraintPolicy.constraintError !== null) {
        blockers.push(`supervised_constraints_invalid: ${constraintPolicy.constraintError}`);
      }
      if (executionCfg && blockers.length === 0) {
        const external = executionCfg.external;
        if (external) {
          // A trusted profile may narrow a timeout, but cannot silently switch models or routes.
          const mismatch = ROLE_KEYS.find(role => {
            const selected = resolution.roles[role].executionProfile;
            const actual = external.profiles[role];
            if (!selected || actual?.role !== role || actual.tool.kind !== selected.tool.kind ||
                actual.model.requestedModel !== selected.model.requestedModel) return true;
            if (executionCfg.kind === "fake_cli") return false;
            return canonicalJson(actual.connection) !== canonicalJson(selected.connection) ||
              actual.model.expectedModelFamily !== selected.model.expectedModelFamily ||
              actual.model.strictModelVerification !== selected.model.strictModelVerification ||
              actual.policy.permissionMode !== selected.policy.permissionMode ||
              actual.policy.timeoutMs > selected.policy.timeoutMs ||
              actual.policy.allowedTools.some(tool => !selected.policy.allowedTools.includes(tool));
          });
          if (mismatch) {
            blockers.push("supervised_role_mismatch: 宿主角色档案与工作台选择不一致：" + mismatch);
          } else {
            try {
              const runtime = await prepareRoles(external, resolution.independencePolicy,
                this.evidenceBaseDir, new AbortController().signal);
              supervisedRoles = runtime.snapshot;
            } catch (error) {
              blockers.push("supervised_preflight_failed: " + redactText(sanitizeThrownError(error).message));
            }
          }
        } else if (executionCfg.kind === "fake_cli") {
          supervisedRoles = buildSupervisedRolesSnapshot(resolution, "fake_cli");
        }
      }
      previewDigest = sha256(canonicalJson({
        previewDigest, sourceMode: supervisedSourceMode ?? null, roles: supervisedRoles ?? null,
        authorization: supervisedHostAuth, policy: effectiveDeliveryPolicy.mode,
        grant: this.supervisedDelivery ? supervisedGrantVersion(this.supervisedDelivery, project.id) : null,
        allowedRoot: supervisedBareRootDigest(effectiveDeliveryPolicy.allowedBareRemoteRoot),
        fingerprints: effectiveDeliveryPolicy.allowedRemoteFingerprints ?? [],
        credential: effectiveDeliveryPolicy.credential ?? null,
        remoteName: supervisedRemote.remoteName, remoteFingerprint: supervisedRemote.remoteFingerprint,
        remoteAllowed: supervisedRemote.remoteAllowedByPolicy,
      }));
      warnings.push(
        supervisedSourceMode === "real_cli"
          ? "受控真实交付（supervised_delivery）：将在隔离临时副本中执行实现、程序化验证与独立审查，绝不修改登记仓库原工作区；交付推送前仍须在交付器中核对并人工勾选确认。"
          : "受控交付闭环（supervised_delivery · fake_cli 临时裸库模式）：使用可信宿主配置的离线角色替身（simulated=true），在隔离临时副本中执行项目验证命令并经人工确认后仅允许推送到本地临时裸仓库。",
      );
      if (projectBinding.dirty) {
        warnings.push("已登记项目当前有未提交修改；受控交付只从冻结 HEAD 检出隔离副本，不会读取或修改原仓库未提交内容。");
      }
    } else if (input.executionMode === V03C_EXECUTION_MODE) {
      if (projectBinding.allowedPaths.length === 0) {
        blockers.push("isolated_allowed_paths_required: 隔离项目演练必须明确设置允许修改范围（例如 web/**、test/**）。");
      }
      if (!/^[0-9a-f]{40}$/i.test(projectBinding.headSha)) {
        blockers.push("isolated_full_head_required: 隔离项目演练需要完整的 40 位 Git 基线 HEAD 提交哈希。");
      }
      const constraintPolicy = applyConstraintsToPathPolicy(
        {
          allowedPaths: projectBinding.allowedPaths,
          forbiddenPaths: projectBinding.forbiddenPaths,
          protectedPaths: projectBinding.hardLimits.protectedPaths,
        },
        input.constraints,
      );
      if (constraintPolicy.constraintError !== null) {
        blockers.push(`isolated_constraints_invalid: ${constraintPolicy.constraintError}`);
      }
      if (resolution.roles.designer.config.maxLaunches < 2 || resolution.roles.developer.config.maxLaunches < 2) {
        warnings.push(`当前角色启动上限（designer=${String(resolution.roles.designer.config.maxLaunches)}、developer=${String(resolution.roles.developer.config.maxLaunches)}）小于 2；若任务触发本地裁决（R1→R2）或候选返工（A→B），将按预算规则阻断，可在角色配置或本次单次覆盖中调整为 ≥2。`);
      }
      warnings.push("隔离项目演练（isolated_project_practice）：从冻结基线 HEAD 在受控临时目录创建无远端干净副本，使用离线角色替身与受控本地 Vite + Playwright 工具链验证真实候选页面；不修改原仓库、不执行目标仓库脚本、不调用真实模型、realDeliveryAuthorized 固定为 false。");
      warnings.push("independent_session 在离线角色替身模式下仅做配置结构与会话隔离检查，不构成真实跨模型核验证据。");
      if (projectBinding.dirty) {
        warnings.push("已登记项目当前有未提交修改；隔离演练只从冻结 HEAD 检出干净副本，不会读取或修改未提交变更。");
      }
    } else {
      warnings.push("V03-B1 只执行内置 deliveryFilter 虚构固定样例；本页输入的自然语言需求与补充约束会冻结为任务意图，不改变固定演练样例。");
      warnings.push("independent_session 在这里只做配置结构检查；离线 Mock 不构成真实独立会话或跨模型核验证据。");
      if (projectBinding.dirty) {
        warnings.push("已登记项目当前有未提交修改；离线 Mock 不会清理、切换、重置或修改该仓库。");
      }
    }
    return {
      input,
      project: projectBinding,
      resolution,
      budgetGuardrail: budgetEval.guardrail,
      budgetPolicy: budgetEval.resolvedPolicy,
      previewDigest,
      canCreate: blockers.length === 0,
      blockers: [...new Set(blockers)],
      warnings: [...new Set(warnings)],
      pathIsolationIssues,
      ...(supervisedHostAuth !== undefined ? { supervisedHostAuth } : {}),
      ...(supervisedRemote !== undefined ? { supervisedRemote } : {}),
      ...(supervisedSourceMode !== undefined ? { supervisedSourceMode } : {}),
      ...(supervisedRoles ? { supervisedRoles } : {}),
    };
  }

  private previewFrom(evaluation: Evaluation): TaskPreview {
    const credentialStatus =
      evaluation.supervisedRemote?.credentialStatus ??
      (this.deliveryPolicy?.credential !== undefined
        ? validateDeliveryCredentialRef(this.deliveryPolicy.credential, this.deliveryPolicy.env).status
        : undefined);
    return {
      schemaVersion: V03B1_PREVIEW_SCHEMA,
      previewDigest: evaluation.previewDigest,
      project: evaluation.project,
      request: {
        title: evaluation.input.title,
        requirement: evaluation.input.requirement,
        constraints: evaluation.input.constraints,
      },
      configuration: evaluation.resolution,
      budgets: budgetProjection(
        evaluation.input.budgets,
        evaluation.resolution,
        evaluation.input.executionMode,
        evaluation.budgetGuardrail,
        evaluation.supervisedSourceMode,
      ),
      execution: executionProjection(
        evaluation.input.executionMode,
        evaluation.input.requirement,
        evaluation.supervisedHostAuth !== undefined
          ? {
              hostAuth: evaluation.supervisedHostAuth,
              canCreate: evaluation.canCreate,
              ...(this.deliveryPolicy ? { policy: this.deliveryPolicy } : {}),
              ...(evaluation.supervisedRemote !== undefined ? { remote: evaluation.supervisedRemote } : {}),
              ...(evaluation.supervisedSourceMode !== undefined ? { sourceMode: evaluation.supervisedSourceMode } : {}),
              ...(credentialStatus !== undefined ? { credentialStatus } : {}),
            }
          : undefined,
      ),
      checks: {
        canCreate: evaluation.canCreate,
        blockers: evaluation.blockers,
        warnings: evaluation.warnings,
      },
    };
  }

  async preview(raw: unknown): Promise<TaskPreview> {
    const input = cleanTaskInput(raw, false);
    return this.previewFrom(await this.evaluate(input));
  }

  private taskIdForKey(idempotencyKey: string): { readonly taskId: string; readonly keyHash: string } {
    const key = idempotencyKey.trim();
    if (key.length < 8 || key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
      throw new WorkbenchTaskError(400, "invalid_idempotency_key", "Idempotency-Key 必须是 8-128 位安全字符。");
    }
    const keyHash = sha256(key);
    return { taskId: `task-v03b1-${keyHash.slice(0, 24)}`, keyHash };
  }

  private bindingFromTask(task: TaskRecord): { readonly state: "valid" | "missing" | "invalid"; readonly binding: StoredTaskBinding | null } {
    const raw = task.configSnapshot["v03b1"];
    if (raw === undefined) return { state: "missing", binding: null };
    if (!matchesWorkbenchExecutionProfile(this.stateStore, task)) return { state: "invalid", binding: null };
    const binding = parseStoredBinding(raw, task, this.stateStore.getV02CTaskPolicy(task.taskId));
    if (binding?.fixture.kind === "project_profile_offline_drill" && task.currentRequirementVersion === 1) {
      const req = this.stateStore.getRequirementVersion(task.taskId, 1);
      if (!req || (req.status === "frozen" && !matchesInitialProfileCriteria(task.configSnapshot, req.version, req.acceptanceCriteria))) {
        return { state: "invalid", binding: null };
      }
    }
    return binding === null ? { state: "invalid", binding: null } : { state: "valid", binding };
  }

  private evidenceReport(detail: TaskDetailSnapshot, task: TaskRecord): WorkbenchTaskView["result"] {
    const isSupervisedReal = task.configSnapshot["sourceMode"] === "real_cli" && task.configSnapshot["simulated"] === false;
    const targetCollab = task.collabId;
    if (targetCollab === null) {
      return {
        available: false, integrityValid: false, simulated: !isSupervisedReal, fixtureStatus: null,
        fixtureDeliveryEligible: false, realDeliveryAuthorized: false, reportEvidenceId: null, reportPath: null,
        diagnostic: { code: "report_not_available", message: "任务尚未生成可校验的汇总报告。" },
      };
    }
    const evidence = detail.evidences
      .filter((item: EvidenceRecord) => item.evidenceType === "collab_report" && item.summary["collabId"] === targetCollab)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.evidenceId.localeCompare(left.evidenceId))[0];
    if (evidence === undefined) {
      return {
        available: false, integrityValid: false, simulated: !isSupervisedReal, fixtureStatus: null,
        fixtureDeliveryEligible: false, realDeliveryAuthorized: false, reportEvidenceId: null, reportPath: null,
        diagnostic: { code: "report_evidence_missing", message: "任务绑定的汇总报告证据不存在，当前结论不可采信。" },
      };
    }
    const integrity = detail.evidenceIntegrity.find((item) => item.evidenceId === evidence.evidenceId);
    const integrityValid = evidence.valid && integrity?.valid === true && integrity.digestMatches && integrity.exists;
    const status = typeof evidence.summary["status"] === "string" ? evidence.summary["status"] : null;
    const eligible = evidence.summary["deliveryEligible"] === true && evidence.summary["simulated"] === !isSupervisedReal;
    return {
      available: true,
      integrityValid,
      simulated: !isSupervisedReal,
      fixtureStatus: integrityValid ? status : null,
      fixtureDeliveryEligible: integrityValid && eligible,
      realDeliveryAuthorized: false,
      reportEvidenceId: evidence.evidenceId,
      reportPath: evidence.filePath,
      diagnostic: integrityValid ? null : {
        code: "report_evidence_integrity_failed",
        message: "汇总报告文件缺失、被修改或 SHA-256 不一致，当前结论不可采信。",
      },
    };
  }

  private readConfiguration(binding: StoredTaskBinding | null): WorkbenchTaskView["configuration"] {
    let configuration: WorkbenchTaskView["configuration"] = {
      valid: false,
      snapshotId: binding?.configuration.snapshotId ?? null,
      independencePolicy: binding?.configuration.independencePolicy ?? "unknown",
      resolution: null,
      diagnostic: { code: "binding_invalid", message: "任务配置绑定缺失或已损坏，不能据此授权或执行。" },
    };
    if (binding !== null) {
      try {
        const snapshot = this.roleConfigService.getSnapshot(binding.configuration.snapshotId);
        const matches =
          snapshot.snapshotHash === binding.configuration.snapshotHash &&
          snapshot.resolution.previewDigest === binding.configuration.previewDigest &&
          snapshot.resolution.independencePolicy === binding.configuration.independencePolicy &&
          snapshot.resolution.project?.id === binding.project.id &&
          ROLE_KEYS.every((role) => snapshot.resolution.roles[role].config.maxLaunches === binding.budgets.roleMaxLaunches[role]);
        configuration = matches
          ? {
              valid: true,
              snapshotId: snapshot.id,
              independencePolicy: binding.configuration.independencePolicy,
              resolution: snapshot.resolution,
              diagnostic: null,
            }
          : {
              valid: false,
              snapshotId: snapshot.id,
              independencePolicy: binding.configuration.independencePolicy,
              resolution: null,
              diagnostic: { code: "snapshot_binding_mismatch", message: "配置快照内容与任务冻结绑定不一致，已阻断采信。" },
            };
      } catch (error: unknown) {
        const safe = sanitizeThrownError(error);
        configuration = {
          valid: false,
          snapshotId: binding.configuration.snapshotId,
          independencePolicy: binding.configuration.independencePolicy,
          resolution: null,
          diagnostic: {
            code: error instanceof RoleConfigError ? error.code : "snapshot_unavailable",
            message: redactText(safe.message),
            ...(error instanceof RoleConfigError && error.details !== undefined ? { details: error.details } : {}),
          },
        };
      }
    }
    return configuration;
  }

  // Polling follows the task's writer, even when another service owns the run.
  // Local cancellation, scheduling and idempotency still use the local map.
  private executionInFlight(task: TaskRecord): boolean {
    if (this.inFlight.has(task.taskId)) return true;
    const lease = this.stateStore.getWorkspaceLease(task.workspaceKey);
    return lease?.taskId === task.taskId && lease.status === "active" && validLeaseTime(lease.expiresAt, Date.now()) &&
      (isPidAlive(lease.holderPid) || (lease.childPid !== null && isPidAlive(lease.childPid)));
  }

  private viewTask(task: TaskRecord): WorkbenchTaskView {
    const bindingState = this.bindingFromTask(task);
    const binding = bindingState.binding;
    let detail: TaskDetailSnapshot | null = null;
    let usage: V02CUsageSummary | null = null;
    let orchestrator: V02COrchestrator | null = null;
    let configuration = this.readConfiguration(binding);
    try {
      orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir, { now: this.now });
      detail = orchestrator.getBaseOrchestrator().getTaskDetail(task.taskId);
      usage = orchestrator.getUsage(task.taskId);
    } catch (error: unknown) {
      const safe = sanitizeThrownError(error);
      configuration = {
        ...configuration,
        diagnostic: { code: "task_detail_unavailable", message: redactText(safe.message) },
      };
    }
    const nodes: readonly ExecutionNodeRecord[] = detail?.nodes ?? [];
    const orderedNodes = [...nodes].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.nodeId.localeCompare(right.nodeId));
    const progress = taskProgress(nodes);
    const evidenceIntegrity = detail?.evidenceIntegrity ?? [];
    const invalidEvidence = evidenceIntegrity.filter((item) => !item.valid);
    let evidenceAudit: TaskEvidenceAudit | null = null;
    const finalCandidate = detail === null
      ? null
      : ([...detail.candidates]
          .filter((candidate) => candidate.requirementVersion === task.currentRequirementVersion)
          .sort((left, right) => left.round - right.round || left.createdAt.localeCompare(right.createdAt) || left.candidateId.localeCompare(right.candidateId))
          .at(-1) ?? null);
    if (detail !== null && orchestrator !== null) {
      const allPlanRevisions = this.stateStore.listV02CPlanRevisions(task.taskId);
      evidenceAudit = auditTaskEvidences(
        createEvidenceValidationContext(task, detail, orchestrator, allPlanRevisions),
        {
          finalCandidate,
          failureObservations: this.stateStore.listV02CFailureObservations(task.taskId),
          disagreements: this.stateStore.listV02CDisagreements(task.taskId),
        },
      );
    }
    const inFlight = this.executionInFlight(task);
    const viewOnlyAfterRestart = !inFlight && (task.status === "queued" || task.status === "running" || task.status === "cancelling");
    const decisions: readonly V02CDecisionRecord[] = this.stateStore.listV02CDecisions(task.taskId);
    const nowMs = this.now();
    const activePendingDecisions = decisions.filter(
      (item) => item.status === "pending" && Date.parse(item.expiresAt) > nowMs,
    );
    let recoveryInspection: RecoveryInspectionResult | null = null;
    // A completed delivery has a receipt to audit, not a candidate to resume.
    const completedDelivery = task.status === "completed" && binding?.executionMode === V05A_SUPERVISED_DELIVERY_MODE;
    if (orchestrator !== null && !completedDelivery) {
      try {
        recoveryInspection = orchestrator.inspectRecovery(task.taskId, { readOnly: true });
      } catch {
        recoveryInspection = null;
      }
    }
    const recoveryBlockers: string[] = [...(recoveryInspection?.blockers ?? [])];
    const recoveryFailureCodes: string[] = [...(recoveryInspection?.failureCodes ?? [])];
    const practiceConfig = binding !== null && binding.executionMode === V03C_EXECUTION_MODE
      ? parseIsolatedProjectConfig(task.configSnapshot)
      : null;
    const isolatedLiveCheck = practiceConfig !== null
      ? verifyIsolatedProjectLiveSync(practiceConfig, this.store.get(practiceConfig.projectId))
      : null;
    if (bindingState.state !== "valid") {
      recoveryBlockers.push("任务冻结绑定缺失或完整性校验失败，禁止恢复执行。");
      recoveryFailureCodes.push("binding_integrity_failed");
    }
    if (!configuration.valid) {
      recoveryBlockers.push("冻结配置快照缺失或完整性校验失败，禁止恢复执行。");
      recoveryFailureCodes.push("configuration_snapshot_invalid");
    }
    if (isolatedLiveCheck !== null && !isolatedLiveCheck.ok) {
      recoveryBlockers.push(isolatedLiveCheck.reason);
      recoveryFailureCodes.push(isolatedLiveCheck.failureCode);
    }
    const canDecide =
      bindingState.state === "valid" &&
      configuration.valid &&
      (isolatedLiveCheck === null || isolatedLiveCheck.ok) &&
      !inFlight &&
      task.status === "waiting_decision" &&
      recoveryInspection?.verdict === "waiting_decision" &&
      recoveryInspection.failureCodes.includes("decision_pending") &&
      activePendingDecisions.length > 0;
    let canCancel = false;
    let cancelDisabledReason: string | null = null;
    if (binding === null || !configuration.valid) {
      cancelDisabledReason = "任务配置异常，仅允许查看。";
    } else if (
      task.status === "queued" ||
      task.status === "running" ||
      task.status === "waiting_decision" ||
      task.status === "cancelling"
    ) {
      canCancel = true;
    } else if (task.status === "cancelled") {
      cancelDisabledReason = "任务已取消，历史证据已保留。";
    } else if (task.status === "delivering") {
      cancelDisabledReason = "任务正在执行 Git 提交与推送，请等待交付完成后再核查状态。";
    } else if (task.status === "ready_for_delivery" || task.status === "completed") {
      cancelDisabledReason = "任务已完成当前验收流程，不允许取消。";
    } else if (task.status === "needs_inspection") {
      cancelDisabledReason = "任务处于待核查状态，请先排查未确认退出或状态异常后再处理。";
    } else {
      cancelDisabledReason = "任务已处于终止状态，无需取消。";
    }
    const supervisedHostAuth =
      binding !== null && binding.executionMode === V05A_SUPERVISED_DELIVERY_MODE
        ? this.evaluateSupervisedHostAuthForTask(task, binding.project.id)
        : null;
    const supervisedHostAuthAllows = supervisedHostAuth === null ? true : supervisedHostAuth.authorized;
    let canResume = false;
    let resumeDisabledReason: string | null = null;
    if (inFlight) {
      resumeDisabledReason = "任务正在执行或收尾，无需重复恢复。";
    } else if (bindingState.state !== "valid") {
      resumeDisabledReason = "任务冻结绑定缺失或完整性校验失败，禁止恢复执行。";
    } else if (!configuration.valid) {
      resumeDisabledReason = "冻结配置快照缺失或完整性校验失败，禁止恢复执行。";
    } else if (isolatedLiveCheck !== null && !isolatedLiveCheck.ok) {
      resumeDisabledReason = isolatedLiveCheck.reason;
    } else if (supervisedHostAuth !== null && !supervisedHostAuth.authorized) {
      resumeDisabledReason = supervisedHostAuth.reason ?? "可信宿主未授权或已撤销受控真实交付授权，禁止恢复执行。";
    } else if (completedDelivery) {
      resumeDisabledReason = "交付已结束，不允许重复执行。";
    } else if (recoveryInspection === null) {
      resumeDisabledReason = "无法完成恢复前安全检查，禁止恢复执行。";
    } else if (!recoveryInspection.canResume) {
      resumeDisabledReason = recoveryInspection.blockers[0] ?? recoveryInspection.summary;
    } else {
      canResume = true;
    }
    const effectiveRecoveryVerdict =
      (bindingState.state !== "valid" || !configuration.valid) &&
      recoveryInspection?.verdict === "resumable"
        ? "needs_inspection"
        : (recoveryInspection?.verdict ?? null);
    const recoveryNotice = canResume && task.status === "ready_for_delivery"
      ? "终审已通过，汇总报告尚未落库。安全恢复只补齐报告，不再执行角色或扣减额度。"
      : effectiveRecoveryVerdict === "blocked_active_writer"
      ? "检测到活跃写入者仍在持有工作区租约，禁止接管或并发启动第二个写入者。"
      : viewOnlyAfterRestart
        ? canResume
          ? "服务重启或进程结束后不会自动续跑；安全检查通过，请确认后手动点击“安全恢复执行”。"
          : "服务重启或进程结束后不会自动续跑状态不明的任务；当前只读取已持久化状态、快照和证据。"
        : effectiveRecoveryVerdict === "needs_inspection"
          ? `恢复前安全检查未通过：${recoveryBlockers[0] ?? recoveryInspection?.summary ?? "存在待核查阻断项。"}`
          : null;
    const pushed = task.status === "completed" ? getPushedGitDelivery(this.stateStore, task.taskId) : null;
    let result: WorkbenchTaskView["result"] = detail === null
      ? {
          available: false, integrityValid: false, simulated: true, fixtureStatus: null,
          fixtureDeliveryEligible: false, realDeliveryAuthorized: false, reportEvidenceId: null, reportPath: null,
          diagnostic: { code: "task_detail_unavailable", message: "任务运行明细不可读取，当前结论不可采信。" },
        }
      : this.evidenceReport(detail, task);
    if (bindingState.state !== "valid") {
      result = {
        ...result,
        integrityValid: false,
        fixtureStatus: null,
        fixtureDeliveryEligible: false,
        diagnostic: {
          code: "binding_integrity_failed",
          message: "任务绑定缺失或需求摘要、执行模式、预算、身份或关键引用不一致，当前结论不可采信。",
        },
      };
    } else if (!configuration.valid) {
      const diagnosticCode = typeof configuration.diagnostic?.["code"] === "string"
        ? configuration.diagnostic["code"]
        : "configuration_snapshot_invalid";
      const diagnosticMessage = typeof configuration.diagnostic?.["message"] === "string"
        ? configuration.diagnostic["message"]
        : "冻结配置快照缺失或完整性校验失败，当前结论不可采信。";
      result = {
        ...result,
        integrityValid: false,
        fixtureStatus: null,
        fixtureDeliveryEligible: false,
        diagnostic: { code: diagnosticCode, message: diagnosticMessage },
      };
    } else if (task.status === "delivering") {
      result = {
        ...result,
        fixtureDeliveryEligible: false,
        realDeliveryAuthorized: false,
      };
    } else if (pushed !== null || completedDelivery) {
      const intact = pushed !== null && validatePersistedDeliveryRecord(this.stateStore, pushed).ok;
      const evidenceValid = result.integrityValid && result.fixtureStatus === "passed" &&
        finalCandidate !== null && evidenceAudit !== null && evidenceAudit.finalCandidateDiffCheck?.valid === true &&
        !evidenceAudit.criticalInvalidCount && !evidenceAudit.collabReportError && !evidenceAudit.designReportError;
      const isRealCliSupervised = task.configSnapshot["sourceMode"] === "real_cli" && task.configSnapshot["simulated"] === false;
      const isFakeCliSupervised = task.configSnapshot["sourceMode"] === "fake_cli" && task.configSnapshot["simulated"] === true;
      const supervisedAuthorized =
        binding !== null &&
        binding.executionMode === V05A_SUPERVISED_DELIVERY_MODE &&
        binding.authorization.realDelivery === true &&
        (isRealCliSupervised || isFakeCliSupervised);
      result = {
        ...result,
        simulated: !isRealCliSupervised,
        fixtureDeliveryEligible: false,
        realDeliveryAuthorized: supervisedAuthorized && supervisedHostAuthAllows && intact && evidenceValid,
        ...(completedDelivery && !evidenceValid && {
          integrityValid: false,
          fixtureStatus: null,
          diagnostic: result.diagnostic ?? {
            code: "critical_evidence_integrity_failed",
            message: "已交付任务的必要证据未通过校验，请核查历史记录。",
          },
        }),
        ...(!intact && {
          integrityValid: false,
          fixtureStatus: null,
          diagnostic: {
            code: "delivery_record_corrupted",
            message: "历史交付记录完整性校验失败，已撤销交付授权，请人工核查。",
          },
        }),
      };
    } else if (task.status !== "ready_for_delivery") {
      if (result.available || result.fixtureDeliveryEligible) {
        result = {
          ...result,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          diagnostic: {
            code: "task_status_not_eligible",
            message: `当前任务状态为 ${task.status}，只有 ready_for_delivery 才能赋予交付资格；历史报告与证据仅保留用于诊断。`,
          },
        };
      }
    } else if (
      result.available && result.integrityValid && result.fixtureDeliveryEligible &&
      result.fixtureStatus === "passed" &&
      detail !== null && orchestrator !== null
    ) {
      if (finalCandidate === null) {
        result = {
          ...result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          diagnostic: { code: "candidate_missing", message: "当前需求版本缺少最终候选，不能采信历史通过结论。" },
        };
      } else if (evidenceAudit !== null && evidenceAudit.finalCandidateDiffCheck !== null && !evidenceAudit.finalCandidateDiffCheck.valid) {
        result = {
          ...result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          diagnostic: {
            code: evidenceAudit.finalCandidateDiffCheck.code ?? "candidate_diff_evidence_missing",
            message: evidenceAudit.finalCandidateDiffCheck.reason,
          },
        };
      } else if (
        evidenceAudit !== null &&
        (evidenceAudit.criticalInvalidCount > 0 || evidenceAudit.collabReportError !== null || evidenceAudit.designReportError !== null)
      ) {
        const failure = evidenceAudit.criticalFailure;
        result = {
          ...result,
          integrityValid: false,
          fixtureStatus: null,
          fixtureDeliveryEligible: false,
          diagnostic: {
            code: failure?.code ?? (evidenceAudit.designReportError !== null ? "design_report_validation_failed" : evidenceAudit.collabReportError !== null ? "report_validation_failed" : "critical_evidence_integrity_failed"),
            message: failure?.message ?? evidenceAudit.designReportError ?? evidenceAudit.collabReportError ?? "最终候选必要证据校验失败，当前结论不可采信。",
          },
        };
      } else {
        const authorization = orchestrator.verifyCandidateAuthorization(task.taskId, finalCandidate.candidateId);
        if (!authorization.authorized) {
          result = {
            ...result,
            integrityValid: false,
            fixtureStatus: null,
            fixtureDeliveryEligible: false,
            diagnostic: {
              code: "candidate_authorization_failed",
              message: authorization.reason,
              failureCode: authorization.failureCode ?? "candidate_not_authorized",
            },
          };
        } else if (isolatedLiveCheck !== null && !isolatedLiveCheck.ok) {
          result = {
            ...result,
            fixtureStatus: null,
            fixtureDeliveryEligible: false,
            diagnostic: {
              code: isolatedLiveCheck.failureCode,
              message: isolatedLiveCheck.reason,
            },
          };
        } else if (
          binding !== null &&
          binding.executionMode === V05A_SUPERVISED_DELIVERY_MODE &&
          binding.authorization.realDelivery === true &&
          ((task.configSnapshot["sourceMode"] === "real_cli" && task.configSnapshot["simulated"] === false) ||
            (task.configSnapshot["sourceMode"] === "fake_cli" && task.configSnapshot["simulated"] === true))
        ) {
          const isRealCliSupervised = task.configSnapshot["sourceMode"] === "real_cli" && task.configSnapshot["simulated"] === false;
          result = {
            ...result,
            simulated: !isRealCliSupervised,
            realDeliveryAuthorized: supervisedHostAuthAllows,
            ...(!supervisedHostAuthAllows && supervisedHostAuth !== null
              ? {
                  diagnostic: {
                    code: supervisedHostAuth.code ?? "supervised_delivery_authorization_revoked",
                    message: supervisedHostAuth.reason ?? "可信宿主已撤销受控真实交付授权，禁止交付。",
                  },
                }
              : {}),
          };
        }
      }
    }
    return {
      taskId: task.taskId,
      title: binding?.title ?? "任务配置绑定不可用",
      status: task.status,
      failureCode: task.failureCode,
      statusReason: task.statusReason,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      currentRequirementVersion: task.currentRequirementVersion,
      stateVersion: task.stateVersion,
      executionMode: binding?.executionMode ?? V03B1_EXECUTION_MODE,
      bindingIntegrity: bindingState.state,
      binding,
      configuration,
      progress: {
        ...progress,
        nodes: orderedNodes.map((node) => ({
          nodeId: node.nodeId,
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          role: node.role,
          round: node.round,
          status: node.status,
          resultSummary: node.resultSummary,
          failureCode: node.failureCode,
        })),
      },
      usage: recoveryFailureCodes.includes("budget_ledger_mismatch") ? null : usage,
      result,
      evidence: {
        total: evidenceAudit !== null ? evidenceAudit.total : (detail?.evidences.length ?? 0),
        valid: evidenceAudit !== null ? evidenceAudit.valid : evidenceIntegrity.filter((item) => item.valid).length,
        invalid: evidenceAudit !== null ? evidenceAudit.invalid : invalidEvidence.length,
        diagnostics: evidenceAudit !== null
          ? evidenceAudit.diagnostics.map((item) => ({
              evidenceId: item.evidenceId,
              evidenceType: item.evidenceType,
              filePath: item.filePath,
              reason: item.reason,
            }))
          : invalidEvidence.map((item) => ({
              evidenceId: item.evidenceId,
              evidenceType: item.evidenceType,
              filePath: item.filePath,
              reason: item.reason,
            })),
      },
      pendingDecisionCount: activePendingDecisions.length,
      controls: {
        canDecide,
        canCancel,
        cancelDisabledReason,
        canResume,
        resumeDisabledReason,
      },
      recovery: {
        inFlight,
        viewOnlyAfterRestart,
        notice: recoveryNotice,
        verdict: completedDelivery ? "already_terminal" : effectiveRecoveryVerdict,
        canResume,
        blockers: [...new Set(recoveryBlockers)],
        failureCodes: [...new Set(recoveryFailureCodes)],
        nextReadyNodeIds: recoveryInspection?.nextReadyNodeIds ?? [],
        unsealedAttemptIds: recoveryInspection?.unsealedAttemptIds ?? [],
        evidenceFailureCount: recoveryInspection?.evidenceFailures.length ?? 0,
        workspaceLease:
          recoveryInspection?.workspaceLease === undefined || recoveryInspection.workspaceLease === null
            ? null
            : {
                status: recoveryInspection.workspaceLease.status,
                taskId: recoveryInspection.workspaceLease.taskId,
                holderPid: recoveryInspection.workspaceLease.holderPid,
                childPid: recoveryInspection.workspaceLease.childPid,
                reason: recoveryInspection.workspaceLease.reason,
                expiresAt: recoveryInspection.workspaceLease.expiresAt,
              },
        summary: completedDelivery ? "交付已结束，不执行自动或手动恢复。" : recoveryInspection?.summary ?? null,
      },
    };
  }

  private readTask(taskId: string): TaskRecord | null {
    try { return this.stateStore.getTask(taskId); }
    catch (error) {
      if (!(error instanceof TaskRowError)) throw error;
      throw new WorkbenchTaskError(409, "task_data_invalid", "任务记录损坏，仅可查看列表诊断，原始记录已保留。");
    }
  }

  private loadTask(taskId: string): TaskRecord {
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(taskId)) throw new WorkbenchTaskError(400, "validation_error", "taskId 无效。");
    const task = this.readTask(taskId);
    if (task === null || task.workflowMode !== "four_role_v02c" || task.configSnapshot["v03b1"] === undefined) {
      throw new WorkbenchTaskError(404, "task_not_found", "任务不存在。");
    }
    return task;
  }

  getTaskRecord(taskId: string): TaskRecord {
    return this.loadTask(taskId);
  }

  get(taskId: string): WorkbenchTaskView {
    return this.viewTask(this.loadTask(taskId));
  }

  private listItem(taskId: string, task: TaskRecord | null): Task.TaskListItem {
    const invalid: Task.TaskListItem = {
      taskId, title: "任务配置损坏（只读）", status: "needs_inspection", updatedAt: task?.updatedAt ?? "",
      stateVersion: task?.stateVersion ?? 0, projectName: null, executionMode: null,
      bindingIntegrity: "invalid", progress: taskProgress([]), recovery: { inFlight: false },
      result: {
        fixtureDeliveryEligible: false, realDeliveryAuthorized: false, verification: "invalid",
        diagnostic: { code: "task_data_invalid", message: "任务配置损坏，仅可查看诊断，原始记录已保留。" },
      },
    };
    if (!task) return invalid;
    try {
      const { binding } = this.bindingFromTask(task);
      if (!binding || !this.readConfiguration(binding).valid) return invalid;
      return {
        taskId, title: binding.title, status: task.status, updatedAt: task.updatedAt,
        stateVersion: task.stateVersion, projectName: binding.project.name, executionMode: binding.executionMode,
        bindingIntegrity: "valid", progress: taskProgress(this.stateStore.listNodes(taskId)),
        recovery: { inFlight: this.executionInFlight(task) },
        result: { fixtureDeliveryEligible: false, realDeliveryAuthorized: false, verification: "unchecked", diagnostic: null },
      };
    } catch (error) {
      if (isRecord(error) && error["code"] === "ERR_SQLITE_ERROR") throw error;
      return invalid;
    }
  }

  listPage(limit = 20, cursor?: string): Task.TaskListPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new WorkbenchTaskError(400, "validation_error", "limit 必须是 1 到 50 的整数。");
    }
    const rows = this.stateStore.listWorkbenchRows(limit + 1, taskCursor(cursor));
    const last = rows[limit - 1];
    return {
      tasks: rows.slice(0, limit).map(row => this.listItem(row.taskId, row.task)),
      nextCursor: rows.length > limit && last
        ? Buffer.from(last.createdAt + "|" + last.taskId).toString("base64url") : null,
    };
  }

  list(): readonly Task.TaskListItem[] {
    return this.listPage().tasks;
  }

  private replayExistingTask(task: TaskRecord, keyHash: string, requestDigest: string): { readonly created: false; readonly task: WorkbenchTaskView } {
    const currentBinding = this.bindingFromTask(task);
    if (
      currentBinding.binding === null ||
      currentBinding.binding.idempotency.keyHash !== keyHash ||
      currentBinding.binding.idempotency.requestDigest !== requestDigest
    ) {
      throw new WorkbenchTaskError(409, "idempotency_conflict", "相同 Idempotency-Key 已用于不同任务请求内容，拒绝覆盖或重复启动原任务。");
    }
    const view = this.viewTask(task);
    if (view.bindingIntegrity !== "valid" || !view.configuration.valid) {
      throw new WorkbenchTaskError(409, "idempotency_state_conflict", "幂等索引对应的任务绑定或配置快照完整性校验失败，不能作为有效恢复结果。");
    }
    return { created: false, task: view };
  }

  findByIdempotencyKey(idempotencyKey: string): WorkbenchTaskView | null {
    const { taskId, keyHash } = this.taskIdForKey(idempotencyKey);
    const task = this.readTask(taskId);
    if (task === null) return null;
    const binding = this.bindingFromTask(task).binding;
    if (binding === null || binding.idempotency.keyHash !== keyHash) {
      throw new WorkbenchTaskError(409, "idempotency_state_conflict", "幂等索引对应的任务绑定不完整，无法安全恢复原请求。");
    }
    return this.replayExistingTask(task, keyHash, binding.idempotency.requestDigest).task;
  }

  private buildStoredConfigSnapshot(params: {
    readonly taskId: string;
    readonly taskEvidenceDir: string;
    readonly workspaceParent: string;
    readonly workspaceKey: string;
    readonly resolution: RoleConfigurationResolution;
    readonly snapshot: ConfigurationSnapshotRecord;
    readonly project: ProjectBindingView;
    readonly input: TaskRequestInput;
    readonly budgetPolicy: BudgetPolicyConfig;
    readonly keyHash: string;
    readonly requestDigest: string;
    readonly supervised?: {
      readonly sourceMode: "fake_cli" | "real_cli";
      readonly roles: NonNullable<Evaluation["supervisedRoles"]>;
      readonly hostAuth: SupervisedHostAuthEvaluation;
      readonly remote?: InspectedRemote;
    };
  }): Readonly<Record<string, unknown>> {
    const isIsolated = params.input.executionMode === V03C_EXECUTION_MODE;
    const isSupervised = params.input.executionMode === V05A_SUPERVISED_DELIVERY_MODE;
    const baselineRef = (isIsolated || isSupervised) ? params.project.headSha.toLowerCase() : computeDeliveryRecordsBaselineRef();
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: params.resolution.roles.designer.config.maxLaunches,
      developer: params.resolution.roles.developer.config.maxLaunches,
      tester: params.resolution.roles.tester.config.maxLaunches,
      reviewer: params.resolution.roles.reviewer.config.maxLaunches,
    };
    const roleRequestedModels: Readonly<Record<AgentRole, string>> = {
      designer: params.resolution.roles.designer.display.requestedModel,
      developer: params.resolution.roles.developer.display.requestedModel,
      tester: params.resolution.roles.tester.display.requestedModel,
      reviewer: params.resolution.roles.reviewer.display.requestedModel,
    };
    const base = buildV02CConfigSnapshot({
      customTaskId: false,
      workspaceKey: params.workspaceKey,
      evidenceDir: params.taskEvidenceDir,
      independencePolicy: "independent_session",
      timeoutMs: params.input.budgets.maxStageMs,
      baselineRef,
      scenario: "normal",
      limits: params.input.budgets,
      budgetPolicy: params.budgetPolicy,
      roleMaxLaunches,
      tempWorkspaceParent: params.workspaceParent,
      tempWorkspaceRoot: os.tmpdir(),
      faults: {},
    });
    const acceptanceCriteria = (isIsolated || isSupervised) ? [] : [...V02B_FROZEN_ACCEPTANCE_CRITERIA];
    const binding: StoredTaskBinding = {
      schemaVersion: V03B1_TASK_SCHEMA,
      taskId: params.taskId,
      title: params.input.title,
      requirement: params.input.requirement,
      requirementDigest: sha256(params.input.requirement),
      constraints: params.input.constraints,
      executionMode: params.input.executionMode,
      fixture: {
        kind: isSupervised
          ? "supervised_repository_workspace"
          : isIsolated
            ? "isolated_project_workspace"
            : "fictional_delivery_records",
        rawRequirement: (isIsolated || isSupervised) ? params.input.requirement : V02B_DEFAULT_RAW_REQUIREMENT,
        baselineRef,
        acceptanceCriteria,
      },
      project: params.project,
      configuration: {
        snapshotId: params.snapshot.id,
        snapshotHash: params.snapshot.snapshotHash,
        previewDigest: params.snapshot.resolution.previewDigest,
        independencePolicy: "independent_session",
      },
      budgets: {
        limits: params.input.budgets,
        roleMaxLaunches,
        policy: params.budgetPolicy,
      },
      idempotency: { keyHash: params.keyHash, requestDigest: params.requestDigest },
      authorization: isSupervised
        ? {
            offlineFixtureExecution: false,
            realExecution: true,
            repositoryScriptExecution: params.project.hardLimits.allowRepositoryScriptExecution,
            registeredRepositoryModification: false,
            realDelivery: true,
          }
        : isIsolated
          ? {
              offlineFixtureExecution: false,
              isolatedProjectPractice: true,
              realExecution: false,
              registeredRepositoryModification: false,
              repositoryScriptExecution: false,
              realDelivery: false,
            }
          : {
              offlineFixtureExecution: true,
              realExecution: false,
              registeredRepositoryModification: false,
              realDelivery: false,
            },
    };
    const practiceConfig: V03CIsolatedProjectConfig | undefined = isIsolated
      ? {
          executionMode: V03C_EXECUTION_MODE,
          projectId: params.project.id,
          projectName: params.project.name,
          projectConfigVersion: params.project.configVersion,
          sourceRepoPath: params.project.path,
          repositoryIdentity: params.project.repositoryIdentity,
          branch: params.project.branch,
          headSha: params.project.headSha.toLowerCase(),
          allowedPaths: [...params.project.allowedPaths],
          forbiddenPaths: [...params.project.forbiddenPaths],
          protectedPaths: [...params.project.hardLimits.protectedPaths],
          constraints: params.input.constraints,
          repositoryScriptExecutionAuthorized: false,
          localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
        }
      : undefined;
    if (isSupervised) {
      const sourceMode = params.supervised?.sourceMode ?? "fake_cli";
      const projectProfile = buildSupervisedProjectProfileBinding(params.project, params.input.constraints);
      const roles = params.supervised?.roles;
      if (!roles) throw new WorkbenchTaskError(409, "supervised_preflight_failed", "缺少可信角色预检快照。");
      const supervisedHostAuth = {
        schemaVersion: V05D_SUPERVISED_HOST_AUTH_SCHEMA,
        authorizedBy: params.supervised?.hostAuth.authorizedBy ?? null,
        authorizedAt: params.supervised?.hostAuth.authorizedAt ?? null,
        projectId: params.project.id,
        remoteName: params.supervised?.remote?.remoteName ?? (this.deliveryPolicy?.defaultRemoteName ?? "origin"),
        remoteFingerprint: params.supervised?.remote?.remoteFingerprint ?? null,
        ...(sourceMode === "fake_cli" ? { bareRootDigest: supervisedBareRootDigest(this.deliveryPolicy?.allowedBareRemoteRoot) } : {}),
        sourceMode,
      };
      return {
        ...base,
        fixtureKind: "supervised_repository_workspace",
        projectProfile,
        roles,
        supervisedHostAuth,
        roleRequestedModels,
        sourceMode,
        simulated: sourceMode !== "real_cli",
        v03b1BindingDigest: computeStoredBindingDigest(redactUnknown(binding)),
        v03b1: binding,
      };
    }
    return {
      ...base,
      ...(isIsolated ? { fixtureKind: "isolated_project_workspace", v03cPractice: practiceConfig } : {}),
      roleRequestedModels,
      sourceMode: "mock",
      simulated: true,
      v03b1BindingDigest: computeStoredBindingDigest(redactUnknown(binding)),
      v03b1: binding,
    };
  }

  private releasePreAcquiredLeaseIfActive(workspaceKey: string, leaseToken: string, taskId: string): void {
    try {
      const lease = this.stateStore.getWorkspaceLease(workspaceKey);
      const task = this.readTask(taskId);
      if (
        ownsWorkspaceLease(lease, taskId, leaseToken) &&
        task?.status !== "waiting_decision"
      ) {
        this.stateStore.releaseWorkspaceLease(workspaceKey, leaseToken);
      }
    } catch {
      // Best-effort cleanup; any leftover lease is surfaced by recovery audit.
    }
  }

  private buildSupervisedRunForTask(task: TaskRecord, projectId: string): SupervisedRepositoryRunInput {
    const hostAuth = this.evaluateSupervisedHostAuthForTask(task, projectId);
    if (hostAuth === null || !hostAuth.authorized) {
      throw new WorkbenchTaskError(
        403,
        hostAuth?.code ?? "supervised_delivery_authorization_revoked",
        hostAuth?.reason ?? "可信宿主未授权或已撤销受控真实交付授权，禁止执行或恢复。",
      );
    }
    const executionCfg = this.supervisedDelivery?.execution;
    if (executionCfg === undefined) {
      throw new WorkbenchTaskError(409, "supervised_execution_backend_missing", "可信宿主未配置受控交付执行后端。");
    }
    const profile = parseProjectProfileBinding(task.configSnapshot);
    const rawRoles = task.configSnapshot["roles"];
    const rawHostAuth = task.configSnapshot["supervisedHostAuth"];
    const rawSourceMode = task.configSnapshot["sourceMode"];
    if (
      profile === null ||
      !isRecord(rawRoles) ||
      !isRecord(rawHostAuth) ||
      (rawSourceMode !== "fake_cli" && rawSourceMode !== "real_cli")
    ) {
      throw new WorkbenchTaskError(409, "binding_integrity_failed", "受控交付任务的冻结档案、角色快照或宿主授权记录不完整。");
    }
    if (executionCfg.external && !executionCfg.external.authorized) {
      throw new WorkbenchTaskError(403, "supervised_execution_not_authorized", "四角色执行未获授权。");
    }
    if (executionCfg.kind !== rawSourceMode) {
      throw new WorkbenchTaskError(
        409,
        "supervised_execution_mode_mismatch",
        `当前可信宿主执行后端（${executionCfg.kind}）与任务冻结模式（${rawSourceMode}）不一致，禁止恢复执行。`,
      );
    }
    const roles = rawRoles as Readonly<Record<AgentRole, SupervisedRepositoryRoleSnapshot>>;
    const host = this.supervisedDelivery;
    if (!host) throw new WorkbenchTaskError(403, "supervised_delivery_not_authorized", "缺少宿主授权。");
    const grant = supervisedGrantVersion(host, projectId);
    return {
      sourceMode: rawSourceMode,
      hostAuthorized: true,
      isAuthorized: () => this.evaluateSupervisedHostAuthForTask(task, projectId)?.authorized === true &&
        this.supervisedDelivery?.execution === executionCfg && executionCfg.external?.authorized !== false &&
        grant === supervisedGrantVersion(host, projectId),
      binding: profile,
      roles,
      supervisedHostAuth: rawHostAuth,
      ...(executionCfg.kind === "fake_cli" && executionCfg.roleProvider !== undefined
        ? { roleProvider: executionCfg.roleProvider }
        : {}),
      ...(executionCfg.external !== undefined ? { external: executionCfg.external } : {}),
      ...(executionCfg.commandTimeoutMs !== undefined ? { commandTimeoutMs: executionCfg.commandTimeoutMs } : {}),
      ...(executionCfg.casesTimeoutMs !== undefined ? { casesTimeoutMs: executionCfg.casesTimeoutMs } : {}),
      ...(executionCfg.extraEnv !== undefined ? { extraEnv: executionCfg.extraEnv } : {}),
    };
  }

  private scheduleExecution(params: {
    readonly mode: "initial" | "resume";
    readonly taskId: string;
    readonly taskEvidenceDir: string;
    readonly workspaceParent: string | null;
    readonly workspaceKey: string;
    readonly requirement?: string;
    readonly limits?: V02CLimits;
    readonly maxStagesToExecute?: number;
    readonly preAcquiredWorkspaceLeaseToken?: string;
    readonly supervisedRun?: SupervisedRepositoryRunInput;
  }): void {
    if (this.inFlight.has(params.taskId)) {
      if (params.preAcquiredWorkspaceLeaseToken !== undefined) {
        this.releasePreAcquiredLeaseIfActive(
          params.workspaceKey,
          params.preAcquiredWorkspaceLeaseToken,
          params.taskId,
        );
      }
      return;
    }
    const abortController = new AbortController();
    const startedAt = new Date().toISOString();
    const execution = Promise.resolve()
      .then(async () => {
        const runHooks = this.testHooks !== undefined &&
          (this.testHooks.onStageStarted !== undefined ||
            this.testHooks.beforeDecisionPauseCommit !== undefined ||
            this.testHooks.afterStageCommitted !== undefined)
          ? {
              ...(this.testHooks.onStageStarted !== undefined ? { onStageStarted: this.testHooks.onStageStarted } : {}),
              ...(this.testHooks.beforeDecisionPauseCommit !== undefined
                ? { beforeDecisionPauseCommit: this.testHooks.beforeDecisionPauseCommit }
                : {}),
              ...(this.testHooks.afterStageCommitted !== undefined ? { afterStageCommitted: this.testHooks.afterStageCommitted } : {}),
            }
          : undefined;
        let outcome: Awaited<ReturnType<typeof runV02CFourRoleTask>>;
        if (params.mode === "initial") {
          const limits = params.limits ?? DEFAULT_BUDGETS;
          outcome = await runV02CFourRoleTask({
            taskId: params.taskId,
            stateDbPath: this.stateDbPath,
            evidenceBaseDir: params.taskEvidenceDir,
            workspaceKey: params.workspaceKey,
            requirement: params.requirement ?? V02B_DEFAULT_RAW_REQUIREMENT,
            timeoutMs: limits.maxStageMs,
            independencePolicy: "independent_session",
            scenario: "normal",
            limits,
            faults: {},
            clock: { now: this.now },
            signal: abortController.signal,
            maxStagesToExecute: params.maxStagesToExecute ?? 30,
            ...(params.preAcquiredWorkspaceLeaseToken !== undefined
              ? { preAcquiredWorkspaceLeaseToken: params.preAcquiredWorkspaceLeaseToken }
              : {}),
            ...(params.supervisedRun !== undefined ? { supervisedRun: params.supervisedRun } : {}),
            ...(this.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: this.feishuDispatchPolicy } : {}),
            ...(runHooks !== undefined ? { testHooks: runHooks } : {}),
          });
        } else {
          outcome = await resumeV02CFourRoleTask({
            taskId: params.taskId,
            stateDbPath: this.stateDbPath,
            evidenceBaseDir: params.taskEvidenceDir,
            workspaceKey: params.workspaceKey,
            clock: { now: this.now },
            signal: abortController.signal,
            maxStagesToExecute: params.maxStagesToExecute ?? 30,
            ...(params.preAcquiredWorkspaceLeaseToken !== undefined
              ? { preAcquiredWorkspaceLeaseToken: params.preAcquiredWorkspaceLeaseToken }
              : {}),
            ...(params.supervisedRun !== undefined ? { supervisedRun: params.supervisedRun } : {}),
            ...(this.feishuDispatchPolicy !== undefined ? { feishuDispatchPolicy: this.feishuDispatchPolicy } : {}),
            ...(runHooks !== undefined ? { testHooks: runHooks } : {}),
          });
        }
        // Early preflight exits can return a report before the runner attaches to the persisted task.
        if (params.supervisedRun && (outcome.report?.status === "blocked" || outcome.report?.status === "failed")) {
          throw new WorkbenchTaskError(409, outcome.report.failureCode ?? "supervised_execution_blocked",
            outcome.report.stopReason ?? "受控执行未通过预检。");
        }
      })
      .catch((error: unknown) => {
        const safe = sanitizeThrownError(error);
        try {
          this.stateStore.runInTransaction(() => {
            const task = this.readTask(params.taskId);
            if (!task || (task.status !== "queued" && task.status !== "running")) return;
            const lease = this.stateStore.getWorkspaceLease(task.workspaceKey);
            const token = params.preAcquiredWorkspaceLeaseToken;
            if (token ? !ownsWorkspaceLease(lease, task.taskId, token) : lease !== null) return;
            const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir, { now: this.now });
            orchestrator.markStopped(
              params.taskId,
              task.status === "queued" || error instanceof WorkbenchTaskError ? "blocked" : "failed",
              "任务执行中止：" + redactText(safe.message),
              error instanceof WorkbenchTaskError ? error.code : "workbench_task_runner_error",
            );
          });
        } catch {
          // Preserve the original runner failure; the persisted lease still prevents unsafe dispatch.
        }
      })
      .finally(async () => {
        if (params.preAcquiredWorkspaceLeaseToken !== undefined) {
          this.releasePreAcquiredLeaseIfActive(
            params.workspaceKey,
            params.preAcquiredWorkspaceLeaseToken,
            params.taskId,
          );
        }
        const managedWorkspaceRoot = path.join(os.tmpdir(), "soloforge-v03b1-workspaces");
        if (
          params.workspaceParent !== null &&
          isPathInsideOrEqual(params.workspaceParent, managedWorkspaceRoot) &&
          comparableFilesystemPath(params.workspaceParent) !== comparableFilesystemPath(managedWorkspaceRoot)
        ) {
          // Stage-specific directories are owned by their creators. Never recursively
          // remove another invocation's workspace or an unconfirmed writer's files.
          await rmdir(params.workspaceParent).catch(() => undefined);
        }
        this.inFlight.delete(params.taskId);
      });
    this.inFlight.set(params.taskId, {
      promise: execution,
      abortController,
      mode: params.mode,
      startedAt,
    });
  }

  async create(raw: unknown, idempotencyKey: string): Promise<{ readonly created: boolean; readonly task: WorkbenchTaskView }> {
    const input = cleanTaskInput(raw, true);
    const { taskId, keyHash } = this.taskIdForKey(idempotencyKey);
    const requestDigest = taskRequestDigest(input);
    const existing = this.readTask(taskId);
    if (existing !== null) {
      return this.replayExistingTask(existing, keyHash, requestDigest);
    }

    const evaluation = await this.evaluate(input);
    if (
      input.executionMode === V05A_SUPERVISED_DELIVERY_MODE &&
      (evaluation.supervisedHostAuth === undefined || !evaluation.supervisedHostAuth.authorized)
    ) {
      throw new WorkbenchTaskError(
        403,
        evaluation.supervisedHostAuth?.code ?? "supervised_delivery_not_authorized",
        evaluation.supervisedHostAuth?.reason ?? "可信宿主未授权受控真实交付，前端或客户端不可自授真实执行或真实交付权限。",
      );
    }
    const exactPathIssues = this.pathIsolationIssues(evaluation.project, taskId);
    if (exactPathIssues.length > 0) throw this.runtimePathOverlapError(exactPathIssues);
    if (input.expectedPreviewDigest !== evaluation.previewDigest) {
      throw new WorkbenchTaskError(409, "task_preview_stale", "任务预览后项目、配置、预算或仓库状态已发生变化，请重新检查并确认。", {
        currentPreviewDigest: evaluation.previewDigest,
      });
    }
    if (!evaluation.canCreate) {
      throw new WorkbenchTaskError(409, "task_creation_blocked", "任务未通过配置或执行策略检查，不能启动。", {
        blockers: evaluation.blockers,
      });
    }

    const isIsolated = input.executionMode === V03C_EXECUTION_MODE;
    const isSupervised = input.executionMode === V05A_SUPERVISED_DELIVERY_MODE;
    const taskEvidenceDir = path.join(this.evidenceBaseDir, taskId);
    const workspaceParent = taskWorkspaceParent(taskId);
    const workspaceKey = isSupervised
      ? `v05a-supervised-${taskId}`
      : isIsolated
        ? `v03c-isolated-${taskId}`
        : `v03b1-offline-${taskId}`;
    const taskBaselineRef = (isIsolated || isSupervised) ? evaluation.project.headSha.toLowerCase() : computeDeliveryRecordsBaselineRef();
    const taskRawRequirement = (isIsolated || isSupervised) ? input.requirement : V02B_DEFAULT_RAW_REQUIREMENT;
    const snapshotRequest = {
      projectId: evaluation.project.id,
      ...(Object.keys(input.overrides).length > 0 ? { overrides: input.overrides } : {}),
      expectedPreviewDigest: evaluation.resolution.previewDigest,
    };
    let supervisedRun: SupervisedRepositoryRunInput | undefined;
    let outcome: { readonly kind: "created" | "existing"; readonly task: TaskRecord };
    try {
      outcome = this.stateStore.runInTransactionWithConnection((connection) => {
        const existingNow = this.readTask(taskId);
        if (existingNow !== null) return { kind: "existing" as const, task: existingNow };
        const isolatedPathIssues = this.pathIsolationIssues(evaluation.project, taskId);
        if (isolatedPathIssues.length > 0) throw this.runtimePathOverlapError(isolatedPathIssues);
        const latestProject = this.store.get(evaluation.project.id);
        if (
          latestProject === null || latestProject.configVersion !== evaluation.project.configVersion ||
          latestProject.repositoryIdentity === null || !sameIdentity(latestProject.repositoryIdentity, evaluation.project.repositoryIdentity) ||
          latestProject.git.headSha !== evaluation.project.headSha
        ) {
          throw new WorkbenchTaskError(409, "task_preview_stale", "项目档案在选择配置快照后发生变化，请重新检查任务。");
        }
        const snapshot = this.roleConfigService.freezeSnapshotInTransaction(
          snapshotRequest,
          (record) => { insertSnapshotRecord(connection, record); },
        );
        this.testHooks?.afterSnapshotInserted?.();
        const configSnapshot = this.buildStoredConfigSnapshot({
          taskId,
          taskEvidenceDir,
          workspaceParent,
          workspaceKey,
          resolution: snapshot.resolution,
          snapshot,
          project: evaluation.project,
          input,
          budgetPolicy: evaluation.budgetPolicy,
          keyHash,
          requestDigest,
          ...(isSupervised && evaluation.supervisedHostAuth !== undefined && evaluation.supervisedSourceMode !== undefined && evaluation.supervisedRoles
            ? {
                supervised: {
                  sourceMode: evaluation.supervisedSourceMode,
                  roles: evaluation.supervisedRoles,
                  hostAuth: evaluation.supervisedHostAuth,
                  ...(evaluation.supervisedRemote !== undefined ? { remote: evaluation.supervisedRemote } : {}),
                },
              }
            : {}),
        });
        const orchestrator = new V02COrchestrator(this.stateStore, taskEvidenceDir, { now: this.now });
        orchestrator.createTask({
          taskId,
          workspaceKey,
          baselineRef: taskBaselineRef,
          rawRequirement: taskRawRequirement,
          configSnapshot,
          evidenceDir: taskEvidenceDir,
          limits: input.budgets,
          budgetPolicy: evaluation.budgetPolicy,
        });
        const createdTask = this.readTask(taskId);
        if (createdTask === null) throw new Error(`Failed to reload committed task ${taskId}.`);
        if (isSupervised) supervisedRun = this.buildSupervisedRunForTask(createdTask, evaluation.project.id);
        return { kind: "created" as const, task: createdTask };
      });
    } catch (error: unknown) {
      if (error instanceof RoleConfigError && (error.code === "preview_stale" || error.code === "configuration_not_freezable")) {
        throw new WorkbenchTaskError(409, "task_preview_stale", "配置在检查与冻结之间已发生变化，请重新检查并确认。", {
          sourceCode: error.code,
          ...(error.details !== undefined ? { details: error.details } : {}),
        });
      }
      if (error instanceof WorkbenchTaskError) throw error;
      const raced = this.readTask(taskId);
      if (raced !== null) {
        return this.replayExistingTask(raced, keyHash, requestDigest);
      }
      const safe = sanitizeThrownError(error);
      throw new WorkbenchTaskError(500, "task_creation_failed", `任务创建事务已回滚，未留下快照或任务：${redactText(safe.message)}`);
    }
    if (outcome.kind === "existing") return this.replayExistingTask(outcome.task, keyHash, requestDigest);
    this.scheduleExecution({
      mode: "initial",
      taskId,
      taskEvidenceDir,
      workspaceParent,
      workspaceKey,
      requirement: taskRawRequirement,
      limits: input.budgets,
      ...(supervisedRun !== undefined ? { supervisedRun } : {}),
    });
    return { created: true, task: this.viewTask(this.loadTask(taskId)) };
  }

  private async assertIsolatedProjectMatchesBinding(binding: StoredTaskBinding, actionLabel: string): Promise<void> {
    const registered = this.store.get(binding.project.id);
    const practiceConfig: V03CIsolatedProjectConfig = {
      executionMode: V03C_EXECUTION_MODE,
      projectId: binding.project.id,
      projectName: binding.project.name,
      projectConfigVersion: binding.project.configVersion,
      sourceRepoPath: binding.project.path,
      repositoryIdentity: binding.project.repositoryIdentity,
      branch: binding.project.branch,
      headSha: binding.project.headSha.toLowerCase(),
      allowedPaths: binding.project.allowedPaths,
      forbiddenPaths: binding.project.forbiddenPaths,
      protectedPaths: binding.project.hardLimits.protectedPaths,
      constraints: binding.constraints,
      repositoryScriptExecutionAuthorized: false,
      localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
    };
    const regCheck = verifyRegisteredProjectMatch(practiceConfig, registered);
    if (!regCheck.ok) {
      throw new WorkbenchTaskError(409, regCheck.failureCode, `${regCheck.reason} 拒绝${actionLabel}。`);
    }
    let liveInspection: RepositoryInspection;
    try {
      liveInspection = await this.inspectProject(binding.project.path);
    } catch (error: unknown) {
      throw this.mapInspectionError(error);
    }
    if (
      liveInspection.path !== binding.project.path ||
      liveInspection.git.rootPath !== binding.project.rootPath ||
      !sameIdentity(liveInspection.repositoryIdentity, binding.project.repositoryIdentity)
    ) {
      throw new WorkbenchTaskError(409, "repository_identity_mismatch", `隔离演练绑定的项目实体身份已发生变化，拒绝${actionLabel}。`);
    }
    if (liveInspection.git.headSha !== binding.project.headSha) {
      throw new WorkbenchTaskError(409, "project_head_changed", `隔离演练绑定的项目 HEAD 与冻结基线不一致，拒绝${actionLabel}。`);
    }
    if (liveInspection.git.branch !== binding.project.branch) {
      throw new WorkbenchTaskError(409, "project_branch_changed", `隔离演练绑定的项目分支与冻结基线不一致，拒绝${actionLabel}。`);
    }
  }

  inspectRecovery(taskId: string): {
    readonly task: WorkbenchTaskView;
    readonly recovery: WorkbenchTaskView["recovery"];
    readonly controls: WorkbenchTaskView["controls"];
  } {
    const task = this.viewTask(this.loadTask(taskId));
    return {
      task,
      recovery: task.recovery,
      controls: task.controls,
    };
  }

  async decide(taskId: string, decisionId: string, raw: unknown): Promise<TaskDecisionActionResult> {
    const normalizedDecisionId = decisionId.trim();
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(normalizedDecisionId)) {
      throw new WorkbenchTaskError(400, "validation_error", "decisionId 无效。");
    }
    const input = cleanDecisionActionInput(raw);
    const task = this.loadTask(taskId);
    const beforeView = this.viewTask(task);
    if (beforeView.bindingIntegrity !== "valid") {
      throw new WorkbenchTaskError(409, "binding_integrity_failed", "任务冻结绑定缺失或完整性校验失败，禁止提交人工裁决。");
    }
    if (!beforeView.configuration.valid) {
      throw new WorkbenchTaskError(409, "configuration_snapshot_invalid", "冻结配置快照缺失或完整性校验失败，禁止提交人工裁决。");
    }
    if (beforeView.binding !== null && beforeView.binding.executionMode === V03C_EXECUTION_MODE) {
      await this.assertIsolatedProjectMatchesBinding(beforeView.binding, "提交人工裁决");
    }
    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir, { now: this.now });
    type DecideTxResult =
      | {
          readonly ok: true;
          readonly outcome: ReturnType<V02COrchestrator["decide"]>;
          readonly baseRequirementVersion: number;
        }
      | {
          readonly ok: false;
          readonly error: WorkbenchTaskError;
        };
    const decideTx = this.stateStore.runInTransaction<DecideTxResult>(() => {
      const latestTask = this.readTask(taskId);
      if (latestTask === null) {
        return {
          ok: false,
          error: new WorkbenchTaskError(404, "task_not_found", `未找到任务：${taskId}`),
        };
      }
      if (!matchesWorkbenchExecutionProfile(this.stateStore, latestTask)) {
        return { ok: false, error: new WorkbenchTaskError(409, "binding_integrity_failed", "执行配置已变化，禁止裁决。") };
      }
      const existingDecision = this.stateStore.getV02CDecision(normalizedDecisionId);
      // Only a pending decision can advance state. Replays must go through
      // the same ownership, version and outcome checks on every instance.
      if (this.inFlight.has(taskId) && existingDecision?.taskId === taskId && existingDecision.status === "pending") {
        return { ok: false, error: new WorkbenchTaskError(409, "task_in_flight", "任务正在当前服务中执行，当前不能提交人工裁决。") };
      }
      const isIdempotentSameOption =
        existingDecision !== null &&
        existingDecision.taskId === taskId &&
        existingDecision.status === "resolved" &&
        existingDecision.chosenOption === input.option &&
        existingDecision.userNote === input.note &&
        (input.expectedRequirementVersion === undefined ||
          input.expectedRequirementVersion === existingDecision.requirementVersion);
      if (!isIdempotentSameOption && existingDecision !== null && existingDecision.taskId === taskId) {
        if (input.expectedStateVersion !== undefined && latestTask.stateVersion !== input.expectedStateVersion) {
          return {
            ok: false,
            error: new WorkbenchTaskError(
              409,
              "state_version_conflict",
              "任务状态已变化，请刷新确认最新裁决项后再提交。",
              { currentStateVersion: latestTask.stateVersion },
            ),
          };
        }
        if (
          input.expectedRequirementVersion !== undefined &&
          latestTask.currentRequirementVersion !== input.expectedRequirementVersion
        ) {
          return {
            ok: false,
            error: new WorkbenchTaskError(
              409,
              "requirement_version_conflict",
              "任务需求版本已变化，请刷新后再提交裁决。",
              { currentRequirementVersion: latestTask.currentRequirementVersion },
            ),
          };
        }
      }
      const outcome = orchestrator.decide({
        taskId,
        decisionId: normalizedDecisionId,
        option: input.option,
        note: input.note,
      });
      if (!outcome.accepted) {
        const code = outcome.failureCode ?? "decision_rejected";
        const statusCode = code === "decision_cross_task"
          ? 403
          : code === "decision_invalid_option" || code === "decision_invalid_note"
            ? 400
            : 409;
        return {
          ok: false,
          error: new WorkbenchTaskError(statusCode, code, outcome.reason, {
            decisionId: normalizedDecisionId,
            failureCode: outcome.failureCode ?? null,
            taskStatus: this.readTask(taskId)?.status ?? latestTask.status,
          }),
        };
      }
      return {
        ok: true,
        outcome,
        baseRequirementVersion: existingDecision?.requirementVersion ?? latestTask.currentRequirementVersion,
      };
    });
    if (!decideTx.ok) {
      throw decideTx.error;
    }
    const { outcome, baseRequirementVersion } = decideTx;
    const requirementUpgraded =
      outcome.resultingRequirementVersion !== null &&
      outcome.resultingRequirementVersion > baseRequirementVersion;
    let autoResumed = false;
    let resumeError: { readonly code: string; readonly message: string } | null = null;
    if (input.autoResume && !outcome.idempotent && outcome.task !== null) {
      try {
        const resumed = await this.resume(taskId, { expectedStateVersion: outcome.task.stateVersion });
        autoResumed = resumed.started || resumed.alreadyRunning;
      } catch (error: unknown) {
        if (error instanceof WorkbenchTaskError) {
          resumeError = { code: error.code, message: error.message };
        } else {
          const safe = sanitizeThrownError(error);
          resumeError = { code: "resume_failed", message: redactText(safe.message) };
        }
      }
    }
    return {
      accepted: true,
      idempotent: outcome.idempotent,
      decisionId: normalizedDecisionId,
      selectedOption: input.option,
      userNote: outcome.decision?.userNote ?? input.note,
      resultingRequirementVersion: outcome.resultingRequirementVersion,
      requirementUpgraded,
      reason: outcome.reason,
      autoResumed,
      resumeError,
      task: this.viewTask(this.loadTask(taskId)),
    };
  }

  async cancel(taskId: string, raw: unknown): Promise<TaskCancelActionResult> {
    const input = cleanCancelActionInput(raw);
    const initialTask = this.loadTask(taskId);
    const orchestrator = new V02COrchestrator(this.stateStore, initialTask.evidenceDir, { now: this.now });
    type CancelTxResult =
      | { readonly kind: "already_cancelled"; readonly task: TaskRecord; readonly preservedEvidenceCount: number }
      | { readonly kind: "error"; readonly error: WorkbenchTaskError }
      | { readonly kind: "outcome"; readonly outcome: ReturnType<V02COrchestrator["cancelTask"]> };
    const cancelTx = this.stateStore.runInTransaction<CancelTxResult>(() => {
      const task = this.readTask(taskId);
      if (task === null) {
        return {
          kind: "error",
          error: new WorkbenchTaskError(404, "task_not_found", `未找到任务：${taskId}`),
        };
      }
      const { binding } = this.bindingFromTask(task);
      if (!binding || !this.readConfiguration(binding).valid) {
        throw new WorkbenchTaskError(409, "task_data_invalid", "任务配置异常，仅允许查看。");
      }
      if (task.status === "cancelled") {
        return {
          kind: "already_cancelled",
          task,
          preservedEvidenceCount: this.stateStore.listEvidences(taskId).length,
        };
      }
      if (
        task.status !== "queued" &&
        task.status !== "running" &&
        task.status !== "waiting_decision" &&
        task.status !== "cancelling"
      ) {
        return {
          kind: "error",
          error: new WorkbenchTaskError(
            409,
            "cancel_not_allowed",
            `当前任务状态为 ${task.status}，不允许执行取消操作。`,
            { taskStatus: task.status },
          ),
        };
      }
      if (input.expectedStateVersion !== undefined && task.stateVersion !== input.expectedStateVersion) {
        return {
          kind: "error",
          error: new WorkbenchTaskError(
            409,
            "state_version_conflict",
            "任务状态已变化，请刷新后再确认取消操作。",
            { currentStateVersion: task.stateVersion },
          ),
        };
      }
      return {
        kind: "outcome",
        outcome: orchestrator.cancelTask(taskId, input.reason),
      };
    });
    if (cancelTx.kind === "error") {
      throw cancelTx.error;
    }
    if (cancelTx.kind === "already_cancelled") {
      return {
        cancelled: true,
        alreadyCancelled: true,
        cancellationRequested: false,
        cancellationState: "cancelled",
        activeHolderPid: null,
        preservedEvidenceCount: cancelTx.preservedEvidenceCount,
        reason: "任务此前已取消，历史证据已保留。",
        task: this.viewTask(cancelTx.task),
      };
    }
    const outcome = cancelTx.outcome;
    const entry = this.inFlight.get(taskId);
    if (entry !== undefined) {
      if (!entry.abortController.signal.aborted) {
        entry.abortController.abort(new Error(input.reason));
      }
      if (input.waitForExitMs > 0 && (outcome.cancellationState === "cancelling" || this.inFlight.has(taskId))) {
        await Promise.race([
          entry.promise.catch(() => undefined),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, input.waitForExitMs);
            timer.unref();
          }),
        ]);
      }
    }
    const freshTask = this.loadTask(taskId);
    const freshLease = this.stateStore.getWorkspaceLease(freshTask.workspaceKey);
    const preservedEvidenceCount = this.stateStore.listEvidences(taskId).length;
    if (freshTask.status === "cancelled") {
      return {
        cancelled: true,
        alreadyCancelled: outcome.alreadyCancelled,
        cancellationRequested: true,
        cancellationState: "cancelled",
        activeHolderPid: null,
        preservedEvidenceCount,
        reason:
          outcome.cancellationState === "cancelled"
            ? outcome.reason
            : "任务取消已确认，执行进程已退出并释放工作区租约，历史证据已保留。",
        task: this.viewTask(freshTask),
      };
    }
    if (
      freshTask.status === "needs_inspection" ||
      outcome.cancellationState === "needs_inspection" ||
      freshLease?.status === "blocked_unconfirmed_exit"
    ) {
      return {
        cancelled: false,
        alreadyCancelled: false,
        cancellationRequested: true,
        cancellationState: "needs_inspection",
        activeHolderPid: freshLease?.holderPid ?? outcome.activeHolderPid,
        preservedEvidenceCount,
        reason:
          freshTask.statusReason ??
          outcome.reason ??
          "未能确认执行进程完全退出，工作区租约保持阻断，任务已转入待核查状态。",
        task: this.viewTask(freshTask),
      };
    }
    return {
      cancelled: false,
      alreadyCancelled: false,
      cancellationRequested: true,
      cancellationState: "cancelling",
      activeHolderPid: freshLease?.holderPid ?? outcome.activeHolderPid,
      preservedEvidenceCount,
      reason: "已提交取消请求，但当前执行进程尚未确认退出；系统未伪造已取消，请稍后刷新查看确认结果。",
      task: this.viewTask(freshTask),
    };
  }

  async resume(taskId: string, raw: unknown): Promise<TaskResumeActionResult> {
    const input = cleanResumeActionInput(raw);
    const task = this.loadTask(taskId);
    const beforeView = this.viewTask(task);
    if (this.inFlight.has(taskId)) {
      if (task.status === "queued" || task.status === "running") {
        return {
          started: false,
          alreadyRunning: true,
          idempotent: true,
          verdict: "resumable",
          nextReadyNodeIds: beforeView.recovery.nextReadyNodeIds,
          reason: "任务已在当前服务中运行，未重复启动或扣减额度。",
          task: beforeView,
        };
      }
      throw new WorkbenchTaskError(
        409,
        "task_in_flight",
        `任务当前正在收尾（${task.status}），暂不能恢复执行。`,
        { taskStatus: task.status },
      );
    }
    if (beforeView.bindingIntegrity !== "valid" || beforeView.binding === null) {
      throw new WorkbenchTaskError(409, "binding_integrity_failed", "任务冻结绑定缺失或完整性校验失败，禁止恢复执行。");
    }
    if (!beforeView.configuration.valid) {
      throw new WorkbenchTaskError(409, "configuration_snapshot_invalid", "冻结配置快照缺失或完整性校验失败，禁止恢复执行。");
    }
    if (!isPathInsideOrEqual(task.evidenceDir, this.evidenceBaseDir)) {
      throw new WorkbenchTaskError(409, "evidence_path_invalid", "任务证据目录超出受控运行目录边界，禁止恢复执行。");
    }
    const rawWsParent = task.configSnapshot["tempWorkspaceParent"];
    const workspaceParent =
      typeof rawWsParent === "string" && rawWsParent.length > 0 ? path.resolve(rawWsParent) : null;
    const pathIssues = this.pathIsolationIssues(beforeView.binding.project, taskId, {
      taskEvidenceDir: task.evidenceDir,
      workspaceParent,
    });
    if (pathIssues.length > 0) {
      throw this.runtimePathOverlapError(pathIssues);
    }
    let supervisedRunForResume: SupervisedRepositoryRunInput | undefined;
    if (beforeView.binding.executionMode === V05A_SUPERVISED_DELIVERY_MODE) {
      supervisedRunForResume = this.buildSupervisedRunForTask(task, beforeView.binding.project.id);
      const resolved = await this.resolveProject(beforeView.binding.project.id);
      if (
        resolved.project.repositoryIdentity === null ||
        !sameIdentity(resolved.project.repositoryIdentity, beforeView.binding.project.repositoryIdentity) ||
        resolved.inspected.git.headSha !== beforeView.binding.project.headSha
      ) {
        throw new WorkbenchTaskError(
          409,
          "repository_identity_mismatch",
          "已登记项目仓库身份或基线 HEAD 与受控交付任务冻结快照不一致，禁止恢复执行。",
        );
      }
    }
    if (beforeView.binding.executionMode === V03C_EXECUTION_MODE) {
      await this.assertIsolatedProjectMatchesBinding(beforeView.binding, "恢复执行");
      if (this.inFlight.has(taskId)) {
        const refreshed = this.loadTask(taskId);
        const refreshedView = this.viewTask(refreshed);
        if (refreshed.status === "queued" || refreshed.status === "running") {
          return {
            started: false,
            alreadyRunning: true,
            idempotent: true,
            verdict: "resumable",
            nextReadyNodeIds: refreshedView.recovery.nextReadyNodeIds,
            reason: "任务已在当前服务中运行，未重复启动或扣减额度。",
            task: refreshedView,
          };
        }
        throw new WorkbenchTaskError(
          409,
          "task_in_flight",
          `任务当前正在收尾（${refreshed.status}），暂不能恢复执行。`,
          { taskStatus: refreshed.status },
        );
      }
    }
    const orchestrator = new V02COrchestrator(this.stateStore, task.evidenceDir, { now: this.now });
    type ResumeTxResult =
      | {
          readonly ok: true;
          readonly inspection: RecoveryInspectionResult;
          readonly leaseToken: string;
        }
      | {
          readonly ok: false;
          readonly error: WorkbenchTaskError;
        };
    const resumeTx = this.stateStore.runInTransaction<ResumeTxResult>(() => {
      const latestTask = this.readTask(taskId);
      if (latestTask === null) {
        return {
          ok: false,
          error: new WorkbenchTaskError(404, "task_not_found", `未找到任务：${taskId}`),
        };
      }
      if (input.expectedStateVersion !== undefined && latestTask.stateVersion !== input.expectedStateVersion) {
        return {
          ok: false,
          error: new WorkbenchTaskError(
            409,
            "state_version_conflict",
            "任务状态已变化，请刷新后再确认是否需要恢复执行。",
            { currentStateVersion: latestTask.stateVersion },
          ),
        };
      }
      if (!matchesWorkbenchExecutionProfile(this.stateStore, latestTask)) {
        return { ok: false, error: new WorkbenchTaskError(409, "binding_integrity_failed", "执行配置已变化，禁止恢复执行。") };
      }
      const inspection = orchestrator.inspectRecovery(taskId);
      if (!inspection.canResume) {
        const code =
          inspection.verdict === "waiting_decision"
            ? "recovery_waiting_decision"
            : inspection.verdict === "cancelled"
              ? "recovery_cancelled"
              : inspection.verdict === "already_terminal"
                ? "recovery_already_terminal"
                : inspection.verdict === "blocked_active_writer"
                  ? "recovery_active_writer"
                  : "recovery_needs_inspection";
        return {
          ok: false,
          error: new WorkbenchTaskError(409, code, inspection.summary, {
            verdict: inspection.verdict,
            taskStatus: inspection.taskStatus,
            blockers: inspection.blockers,
            failureCodes: inspection.failureCodes,
            unsealedAttemptIds: inspection.unsealedAttemptIds,
            evidenceFailureCount: inspection.evidenceFailures.length,
          }),
        };
      }
      const leaseRes = orchestrator.acquireWorkspaceLease({
        workspaceKey: latestTask.workspaceKey,
        taskId,
        reason: `WorkbenchTaskService pre-acquired single-writer lease for resume of ${taskId}.`,
      });
      if (!leaseRes.acquired) {
        const code =
          leaseRes.failureCode === "writer_lease_busy"
            ? "recovery_active_writer"
            : "recovery_needs_inspection";
        if (leaseRes.failureCode !== "writer_lease_busy") {
          orchestrator.markNeedsInspection(taskId, leaseRes.reason, leaseRes.failureCode);
        }
        return {
          ok: false,
          error: new WorkbenchTaskError(409, code, leaseRes.reason, {
            verdict:
              leaseRes.failureCode === "writer_lease_busy"
                ? "blocked_active_writer"
                : "needs_inspection",
            taskStatus: this.readTask(taskId)?.status ?? latestTask.status,
            blockers: [leaseRes.reason],
            failureCodes: [leaseRes.failureCode],
          }),
        };
      }
      return {
        ok: true,
        inspection,
        leaseToken: leaseRes.lease.leaseToken,
      };
    });
    if (!resumeTx.ok) {
      throw resumeTx.error;
    }
    try {
      this.scheduleExecution({
        mode: "resume",
        taskId,
        taskEvidenceDir: task.evidenceDir,
        workspaceParent,
        workspaceKey: task.workspaceKey,
        preAcquiredWorkspaceLeaseToken: resumeTx.leaseToken,
        ...(supervisedRunForResume !== undefined ? { supervisedRun: supervisedRunForResume } : {}),
      });
    } catch (error: unknown) {
      this.releasePreAcquiredLeaseIfActive(task.workspaceKey, resumeTx.leaseToken, taskId);
      throw error;
    }
    return {
      started: true,
      alreadyRunning: false,
      idempotent: false,
      verdict: resumeTx.inspection.verdict,
      nextReadyNodeIds: resumeTx.inspection.nextReadyNodeIds,
      reason: "已按原冻结配置、剩余预算与已验证证据安全恢复执行。",
      task: this.viewTask(this.loadTask(taskId)),
    };
  }

  async waitForTask(taskId: string): Promise<void> {
    await this.inFlight.get(taskId)?.promise;
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()].map((entry) => entry.promise));
    }
  }

  async close(): Promise<void> {
    await this.waitForIdle();
  }
}
