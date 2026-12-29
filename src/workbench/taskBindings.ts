import type * as Task from "../../shared/contracts/task.js";
import type { TaskView } from "../../shared/contracts/task.js";
import type { ReadonlyDto } from "../../shared/contracts/readonly.js";
import { canonicalJson } from "../../shared/canonicalJson.js";
import { V03B1_EXECUTION_MODE, V05A_SUPERVISED_DELIVERY_MODE } from "../../shared/contracts/task.js";
import { type SupervisedDeliveryHostOptions, type SupervisedHostAuthEvaluation } from "../delivery/deliveryAuth.js";
import { type InspectedRemote } from "../delivery/gitPrimitives.js";
import type { GitDelivererPolicyOptions } from "../delivery/types.js";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseProjectProfileBinding, type ProjectProfileTaskBinding } from "../verification/projectProfileVerifier.js";
import { MAX_DECISION_NOTE_LENGTH, normalizeDecisionNote } from "../orchestration/fourRole/orchestrator.js";
import {
  buildBudgetGuardrailSummary, MAX_BUDGET_USD_CEILING, resolveV02CBudgetPolicy, resolveV02CLimits,
  roundUsd,
} from "../orchestration/fourRole/policies.js";
import {
  BUDGET_ENFORCEMENT_MODES, V02C_LIMIT_DEFAULTS, V02C_SCENARIOS, type BudgetEnforcementMode,
  type BudgetGuardrailSummary, type BudgetPolicyConfig, type SupervisedRepositoryRoleSnapshot,
  type V02CBudgetPolicyInput, type V02CLimits, type V02CRunTestHooks, type V02CScenario,
  type V02CTaskPolicy, type V02CUsageSummary,
} from "../orchestration/fourRole/types.js";
import {
  computeDeliveryRecordsBaselineRef, V02B_FROZEN_ACCEPTANCE_CRITERIA, V02B_DEFAULT_RAW_REQUIREMENT,
} from "../orchestration/sealedPlan/fixture.js";
import { type RoleConfigurationResolution } from "../config/roleConfigTypes.js";
import type { RoleConfigService } from "../config/roleConfigService.js";
import { type SqliteStateStore } from "../storage/stateStore.js";
import { type ExecutionNodeRecord, type TaskRecord } from "../storage/stateTypes.js";
import type { AgentRole } from "../types.js";
import { isRecord, type NumberedAcceptanceCriterion } from "../types.js";
import type {
  ProjectCommands, ProjectRecord, RepositoryIdentity, RepositoryInspection, WorkbenchStore,
} from "./server.js";
import {
  V03C_ISOLATED_PROJECT_MODE, V03C_LOCAL_TOOLCHAIN_ID, parseIsolatedProjectConfig,
} from "../workspace/isolatedWorkspace.js";
import { normalizeTaskOptionalText, normalizeTaskRequiredText } from "../../shared/taskIntent.js";

export const V03B1_TASK_SCHEMA = "v03b1.offline-task-binding.1" as const;
export const V03B1_PREVIEW_SCHEMA = "v03b1.task-preview.1" as const;
export const V03C_EXECUTION_MODE = V03C_ISOLATED_PROJECT_MODE;
export type WorkbenchOfflineTaskExecutionMode = typeof V03B1_EXECUTION_MODE | typeof V03C_EXECUTION_MODE;
export type WorkbenchTaskExecutionMode = Task.TaskExecutionMode;
const V03B1_BINDING_DIGEST_SCHEMA = "v03b1.task-binding-digest.1" as const;

export const ROLE_KEYS: readonly AgentRole[] = ["designer", "developer", "tester", "reviewer"];
const SENSITIVE_FIELD_PATTERN = /(api.?key|token|secret|cookie|password|authorization|credentialvalue)/i;
export const DEFAULT_BUDGETS: V02CLimits = { ...V02C_LIMIT_DEFAULTS };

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
  readonly feishuDispatchPolicy?: import("../notifications/types.js").FeishuNotificationDispatchPolicy;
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

export interface RuntimePathIsolationIssue {
  readonly runtimeLabel: string;
  readonly runtimePath: string;
  readonly repositoryPath: string;
}

export interface TaskRequestInput {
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

export interface ProjectBindingView {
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

export interface TaskPreview {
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

export interface Evaluation {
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

export interface InFlightTaskEntry {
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

export function cleanDecisionActionInput(raw: unknown): CleanDecisionActionInput {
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

export function cleanCancelActionInput(raw: unknown): CleanCancelActionInput {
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

export function cleanResumeActionInput(raw: unknown): CleanResumeActionInput {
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

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeStoredBindingDigest(value: unknown): string {
  return sha256(canonicalJson({ schemaVersion: V03B1_BINDING_DIGEST_SCHEMA, binding: value }));
}

export function canonicalFilesystemPath(input: string): string {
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

export function comparableFilesystemPath(input: string): string {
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

export function pathsOverlap(left: string, right: string): boolean {
  return pathContains(left, right) || pathContains(right, left);
}

export function taskWorkspaceParent(taskId: string): string {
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

export function sameIdentity(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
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

export function cleanTaskInput(raw: unknown, requireExpectations: boolean): TaskRequestInput {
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

export function projectBindingFrom(project: ProjectRecord, inspected: RepositoryInspection): ProjectBindingView {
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

export function taskPreviewDigest(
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

export function taskRequestDigest(input: TaskRequestInput): string {
  return sha256(canonicalJson({ schemaVersion: V03B1_TASK_SCHEMA, request: input }));
}

export function evaluateBudgetPolicyForWorkbench(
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

export function budgetProjection(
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

export function executionProjection(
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

export function buildSupervisedRolesSnapshot(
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

export function buildSupervisedProjectProfileBinding(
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

export function errorCodeOf(error: unknown): string | null {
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

export function parseStoredBinding(value: unknown, task: TaskRecord, policy: V02CTaskPolicy | null): StoredTaskBinding | null {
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

export function isPathInsideOrEqual(targetPath: string, rootPath: string): boolean {
  const normalizedTarget = comparableFilesystemPath(targetPath);
  const normalizedRoot = comparableFilesystemPath(rootPath);
  if (normalizedTarget === normalizedRoot) return true;
  const rel = path.relative(normalizedRoot, normalizedTarget);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function taskProgress(nodes: readonly ExecutionNodeRecord[]): Task.TaskListItem["progress"] {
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

export function taskCursor(cursor: string | undefined): { createdAt: string; taskId: string } | null {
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
