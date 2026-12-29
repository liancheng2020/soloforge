import {
  V03B1_TASK_SCHEMA, V03B1_PREVIEW_SCHEMA, V03C_EXECUTION_MODE, ROLE_KEYS, DEFAULT_BUDGETS,
  WorkbenchTaskError, type StartupTaskReconciliationEntry, type StartupReconciliationReport,
  type WorkbenchTaskServiceOptions, type RuntimePathIsolationIssue, type TaskRequestInput,
  type ProjectBindingView, type TaskPreview, type Evaluation, type StoredTaskBinding,
  type WorkbenchTaskView, type TaskDecisionActionResult, type TaskCancelActionResult,
  type TaskResumeActionResult, type InFlightTaskEntry, cleanDecisionActionInput,
  cleanCancelActionInput, cleanResumeActionInput, sha256, computeStoredBindingDigest,
  canonicalFilesystemPath, comparableFilesystemPath, pathsOverlap, taskWorkspaceParent,
  sameIdentity, cleanTaskInput, projectBindingFrom, taskPreviewDigest, taskRequestDigest,
  evaluateBudgetPolicyForWorkbench, budgetProjection, executionProjection,
  buildSupervisedRolesSnapshot, buildSupervisedProjectProfileBinding, errorCodeOf,
  parseStoredBinding, isPathInsideOrEqual, taskProgress, taskCursor,
} from "./taskBindings.js";
import type * as Task from "../../shared/contracts/task.js";
import { canonicalJson } from "../../shared/canonicalJson.js";
import { V03B1_EXECUTION_MODE, V05A_SUPERVISED_DELIVERY_MODE } from "../../shared/contracts/task.js";
import {
  getPushedGitDelivery, recoverInterruptedGitDeliveriesOnStartup, validatePersistedDeliveryRecord,
} from "../delivery/deliveryStore.js";
import {
  evaluateSupervisedHostAuthorization, hasMatchingFakeCliScope, supervisedConstraintError,
  supervisedGrantVersion, supervisedTaskPolicyError, requiresSupervisedGrant,
  supervisedBareRootDigest, V05D_SUPERVISED_HOST_AUTH_SCHEMA, validateDeliveryCredentialRef,
  type SupervisedDeliveryHostOptions, type SupervisedHostAuthEvaluation,
} from "../delivery/deliveryAuth.js";
import { inspectGitRemote, type InspectedRemote } from "../delivery/gitPrimitives.js";
import type { GitDelivererPolicyOptions } from "../delivery/types.js";
import { rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { matchesInitialProfileCriteria, parseProjectProfileBinding } from "../verification/projectProfileVerifier.js";
import { buildV02CConfigSnapshot, resumeV02CFourRoleTask, runV02CFourRoleTask } from "../orchestration/fourRole/runner.js";
import { ownsWorkspaceLease, validLeaseTime } from "../orchestration/taskPrimitives.js";
import { V02COrchestrator } from "../orchestration/fourRole/orchestrator.js";
import { matchesWorkbenchExecutionProfile } from "../orchestration/taskOrchestrator.js";
import {
  type BudgetPolicyConfig, type SupervisedRepositoryRoleSnapshot, type SupervisedRepositoryRunInput,
  type V02CDecisionRecord, type V02CLimits, type V02CUsageSummary,
} from "../orchestration/fourRole/types.js";
import { prepareRoles } from "../roles/executor.js";
import { isPidAlive } from "../adapters/processExecutor.js";
import {
  computeDeliveryRecordsBaselineRef, V02B_FROZEN_ACCEPTANCE_CRITERIA, V02B_DEFAULT_RAW_REQUIREMENT,
} from "../orchestration/sealedPlan/fixture.js";
import {
  RoleConfigError, type ConfigurationSnapshotRecord, type RoleConfigurationResolution,
} from "../config/roleConfigTypes.js";
import type { RoleConfigService } from "../config/roleConfigService.js";
import { insertSnapshotRecord } from "../config/roleConfigStore.js";
import { TaskRowError, type SqliteStateStore } from "../storage/stateStore.js";
import {
  canTransitionTask, type EvidenceRecord, type ExecutionNodeRecord, type RecoveryInspectionResult,
  type TaskDetailSnapshot, type TaskRecord,
} from "../storage/stateTypes.js";
import type { AgentRole } from "../types.js";
import { isRecord } from "../types.js";
import type { ProjectRecord, RepositoryInspection, WorkbenchStore } from "./server.js";
import { redactText, redactUnknown, sanitizeThrownError } from "../security/redaction.js";
import { auditTaskEvidences, createEvidenceValidationContext, type TaskEvidenceAudit } from "./evidenceValidator.js";
import { applyConstraintsToPathPolicy } from "../workspace/pathPolicy.js";
import {
  V03C_LOCAL_TOOLCHAIN_ID, parseIsolatedProjectConfig, verifyIsolatedProjectLiveSync,
  verifyRegisteredProjectMatch, type V03CIsolatedProjectConfig,
} from "../workspace/isolatedWorkspace.js";
export {
  V03B1_TASK_SCHEMA, V03B1_PREVIEW_SCHEMA, V03C_EXECUTION_MODE,
  type
  WorkbenchOfflineTaskExecutionMode, type WorkbenchTaskExecutionMode, WorkbenchTaskError,
  type
  StartupTaskReconciliationEntry, type StartupReconciliationReport,
  type
  WorkbenchTaskServiceOptions, type TaskResultDiagnostic, type StoredTaskBinding,
  type
  WorkbenchTaskView, type TaskDecisionActionResult, type TaskCancelActionResult,
  type
  TaskResumeActionResult,
} from "./taskBindings.js";
export { V03B1_EXECUTION_MODE, V05A_SUPERVISED_DELIVERY_MODE };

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
