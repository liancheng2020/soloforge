import {
  WorkbenchError, MAX_STATIC_FILE_BYTES, isRecord, FileBoundaryError, readContainedFile,
  WorkbenchStore, cleanString, parseExpectedConfigVersion, ProjectService,
} from "./projects.js";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { parseExecutionProfileJson } from "../config/executionConfig.js";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { redactText, sanitizeThrownError } from "../security/redaction.js";
import { RoleConfigService } from "../config/roleConfigService.js";
import { RoleConfigStore } from "../config/roleConfigStore.js";
import type {
  DeliveryExecuteRequest, DeliveryPolicyMode, DeliveryPreviewRequest, DeliveryRetryPushRequest,
} from "../../shared/contracts/delivery.js";
import {
  evaluateSupervisedHostAuthorization, supervisedBareRootDigest, GitDeliverer, GitDeliveryError,
  validateAllowedRemoteFingerprints, validateDeliveryCredentialRef, type DeliveryCredentialRef,
  type GitDelivererPolicyOptions, type SupervisedDeliveryHostOptions,
} from "../delivery/index.js";
import type { FeishuConfirmDeliveryResponse, FeishuTransportMode } from "../../shared/contracts/feishuNotification.js";
import {
  assertValidFeishuTransportMode, CompositeNotificationAdapter,
  confirmFeishuNotificationRealDelivery, DecisionNotificationSenderWorker, FeishuConfigError,
  FeishuNotificationAdapter, FeishuNotificationConfigService, getDecisionNotificationByDecision,
  LocalMockNotificationAdapter, recoverInterruptedDecisionNotifications,
  validateFeishuRealDeliveryAuthorization, verifyFeishuBindingConsistency,
  type DecisionNotificationAdapter, type DecisionNotificationChannel,
  type DecisionNotificationWorkerCycleResult, type DecisionNotificationWorkerHooks,
  type FeishuNotificationDispatchPolicy, type FeishuRealDeliveryAuthorization,
  type RecoverDecisionNotificationsResult, type ValidatedFeishuRealDeliveryAuthorization,
} from "../notifications/index.js";
import { RoleConfigError } from "../config/roleConfigTypes.js";
import { SqliteStateStore } from "../storage/stateStore.js";
import { projectDecisionNotificationSummary, WorkbenchReviewService } from "./reviewService.js";
import {
  WorkbenchTaskError, WorkbenchTaskService, type StartupReconciliationReport,
  type WorkbenchTaskServiceOptions, type WorkbenchTaskView,
} from "./taskService.js";
export {
  type GitChangedEntry, type GitInspection, type ProjectCommands, type ProjectEnvironment,
  type
  ProjectHardLimits, type RepositoryIdentityEntry, type RepositoryIdentity,
  type ProjectRecord, type
  RepositoryInspection, type GitCommandResult, type GitCommandRunner,
  WorkbenchError, inspectLocalRepository, WorkbenchStore, parseExpectedConfigVersion,
  ProjectService,
} from "./projects.js";

export interface WorkbenchFeishuNotificationOptions {
  readonly transportMode?: FeishuTransportMode;
  readonly apiBaseUrl?: string;
  /** Explicit opt-in required to authorize real external Feishu delivery (default: false). */
  readonly authorizeRealDelivery?: boolean;
  /** Scoped real-delivery authorization required when transportMode === "authorized_real". */
  readonly realDeliveryAuthorization?: FeishuRealDeliveryAuthorization | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface WorkbenchNotificationOptions {
  /**
   * Local mock notification adapter for offline background scheduling.
   * Real outbound / Feishu adapters require explicit authorizeRealDelivery opt-in.
   */
  readonly adapter?: DecisionNotificationAdapter;
  readonly feishu?: WorkbenchFeishuNotificationOptions;
  readonly workerId?: string;
  readonly channels?: readonly DecisionNotificationChannel[];
  readonly leaseDurationMs?: number;
  readonly sendTimeoutMs?: number;
  /** Base retry delay for definitively retryable failures (default: 5_000 ms). */
  readonly retryDelayMs?: number;
  /** Exponential backoff factor per attempt (default: 2). */
  readonly retryBackoffFactor?: number;
  /** Upper bound for retry backoff delay (default: 60_000 ms). */
  readonly maxRetryDelayMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxBatchSize?: number;
  /** Graceful drain budget for in-flight notification sends during close() (default: 3_000 ms). */
  readonly stopTimeoutMs?: number;
  /** Post-abort drain budget so an aborted attempt commits needs_inspection before SQLite closes (default: 1_000 ms). */
  readonly abortDrainTimeoutMs?: number;
  /** Trusted clock evaluated for startup recovery, scheduling, and writebacks. */
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
  readonly onRecovery?: (result: RecoverDecisionNotificationsResult) => void;
  readonly onCycleComplete?: (result: DecisionNotificationWorkerCycleResult) => void;
  readonly hooks?: DecisionNotificationWorkerHooks;
  /** Optional hook run after HTTP bind & notification recovery, right before starting the worker (for startup failure tests). */
  readonly beforeWorkerStart?: () => void;
}

export interface WorkbenchNotificationHandle {
  readonly workerId: string;
  readonly channels: readonly DecisionNotificationChannel[];
  readonly adapter: DecisionNotificationAdapter;
  readonly worker: DecisionNotificationSenderWorker;
  readonly startupRecovery: RecoverDecisionNotificationsResult;
  readonly isRunning: boolean;
  readonly hasPendingTimer: boolean;
  readonly isIdleWaiting: boolean;
  wake(): void;
}

export interface ServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly dbPath?: string;
  readonly evidenceBaseDir?: string;
  readonly webDistDir?: string;
  readonly quiet?: boolean;
  /** Optional controllable clock (defaults to Date.now) for deterministic deadline/budget tests. */
  readonly now?: () => number;
  readonly taskTestHooks?: WorkbenchTaskServiceOptions["testHooks"];
  readonly notifications?: WorkbenchNotificationOptions;
  /** Independent Git deliverer policy (default: disabled / preview-only). */
  readonly delivery?: GitDelivererPolicyOptions;
  /** Trusted host authorization for supervised_delivery tasks (default: OFF). */
  readonly supervisedDelivery?: SupervisedDeliveryHostOptions;
}

export interface WorkbenchServerHandle {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly store: WorkbenchStore;
  readonly tasks: WorkbenchTaskService;
  readonly delivery: GitDeliverer;
  readonly feishuConfig: FeishuNotificationConfigService;
  readonly startupReconciliation: StartupReconciliationReport;
  readonly notificationStartupRecovery: RecoverDecisionNotificationsResult;
  readonly notifications: WorkbenchNotificationHandle;
  close(): Promise<void>;
}

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string | string[]> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...headers,
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new WorkbenchError(415, "unsupported_media_type", "写请求必须使用 application/json。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 256 * 1024) throw new WorkbenchError(413, "payload_too_large", "请求体超过 256KB 限制。");
    chunks.push(buffer);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
    throw new WorkbenchError(400, "invalid_json", "请求体不是有效 JSON。");
  }
  if (!isRecord(parsed)) throw new WorkbenchError(400, "validation_error", "请求体必须是 JSON 对象。");
  return parsed;
}

function assertAllowedBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new WorkbenchError(400, "validation_error", `请求体包含未允许字段：${key}`);
    }
  }
}

function parseDeliveryPreviewBody(body: Record<string, unknown>): DeliveryPreviewRequest {
  assertAllowedBodyKeys(body, new Set(["remoteName", "targetBranch", "commitMessage"]));
  const result: DeliveryPreviewRequest = {};
  if (body["remoteName"] !== undefined) {
    if (typeof body["remoteName"] !== "string") throw new WorkbenchError(400, "validation_error", "remoteName 必须是字符串。");
    result.remoteName = body["remoteName"];
  }
  if (body["targetBranch"] !== undefined) {
    if (typeof body["targetBranch"] !== "string") throw new WorkbenchError(400, "validation_error", "targetBranch 必须是字符串。");
    result.targetBranch = body["targetBranch"];
  }
  if (body["commitMessage"] !== undefined) {
    if (typeof body["commitMessage"] !== "string") throw new WorkbenchError(400, "validation_error", "commitMessage 必须是字符串。");
    result.commitMessage = body["commitMessage"];
  }
  return result;
}

function requireStringField(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (typeof val !== "string" || val.length === 0) {
    throw new WorkbenchError(400, "validation_error", `缺少必填字符串字段：${key}`);
  }
  return val;
}

function parseDeliveryExecuteBody(body: Record<string, unknown>): DeliveryExecuteRequest {
  assertAllowedBodyKeys(
    body,
    new Set([
      "humanConfirmed",
      "expectedSnapshotDigest",
      "expectedRequirementVersion",
      "expectedCandidateId",
      "expectedCandidateDigest",
      "expectedCandidateTreeSha",
      "expectedEvidenceFingerprint",
      "expectedBaselineSha",
      "expectedRemoteName",
      "expectedRemoteFingerprint",
      "targetBranch",
      "commitMessage",
    ]),
  );
  if (body["humanConfirmed"] !== true) {
    throw new WorkbenchError(400, "human_confirmation_required", "必须由用户勾选确认（humanConfirmed: true）后才能执行提交与推送。");
  }
  const reqVer = body["expectedRequirementVersion"];
  if (typeof reqVer !== "number" || !Number.isSafeInteger(reqVer) || reqVer <= 0) {
    throw new WorkbenchError(400, "validation_error", "expectedRequirementVersion 必须是正整数。");
  }
  return {
    humanConfirmed: true,
    expectedSnapshotDigest: requireStringField(body, "expectedSnapshotDigest"),
    expectedRequirementVersion: reqVer,
    expectedCandidateId: requireStringField(body, "expectedCandidateId"),
    expectedCandidateDigest: requireStringField(body, "expectedCandidateDigest"),
    expectedCandidateTreeSha: requireStringField(body, "expectedCandidateTreeSha"),
    expectedEvidenceFingerprint: requireStringField(body, "expectedEvidenceFingerprint"),
    expectedBaselineSha: requireStringField(body, "expectedBaselineSha"),
    expectedRemoteName: requireStringField(body, "expectedRemoteName"),
    expectedRemoteFingerprint: requireStringField(body, "expectedRemoteFingerprint"),
    targetBranch: requireStringField(body, "targetBranch"),
    commitMessage: requireStringField(body, "commitMessage"),
  };
}

function parseDeliveryRetryPushBody(body: Record<string, unknown>): DeliveryRetryPushRequest {
  assertAllowedBodyKeys(
    body,
    new Set([
      "humanConfirmed",
      "deliveryId",
      "expectedCommitSha",
      "expectedRemoteFingerprint",
      "expectedTargetBranch",
      "expectedRetryToken",
    ]),
  );
  if (body["humanConfirmed"] !== true) {
    throw new WorkbenchError(400, "human_confirmation_required", "重推同一提交必须由用户明确确认（humanConfirmed: true）。");
  }
  return {
    humanConfirmed: true,
    deliveryId: requireStringField(body, "deliveryId"),
    expectedCommitSha: requireStringField(body, "expectedCommitSha"),
    expectedRemoteFingerprint: requireStringField(body, "expectedRemoteFingerprint"),
    expectedTargetBranch: requireStringField(body, "expectedTargetBranch"),
    expectedRetryToken: requireStringField(body, "expectedRetryToken"),
  };
}

function boundaryToWorkbenchError(error: unknown): WorkbenchError {
  if (error instanceof WorkbenchError) return error;
  if (error instanceof FileBoundaryError) {
    if (error.kind === "missing") return new WorkbenchError(404, "static_not_found", "静态资源不存在。");
    if (error.kind === "too_large") return new WorkbenchError(413, "static_file_too_large", "静态资源超过 5MB 限制。");
    if (error.kind === "permission") return new WorkbenchError(403, "static_permission_denied", "无法读取静态资源。");
    return new WorkbenchError(403, "static_path_forbidden", "静态资源不在允许的构建目录内，或其文件类型无效。");
  }
  throw error;
}

async function resolveStaticAsset(webDistDir: string, requested: string): Promise<{ readonly rel: string; readonly bytes: Buffer }> {
  const rel = requested === "" ? "index.html" : requested;
  try {
    return { rel, bytes: await readContainedFile(webDistDir, rel, MAX_STATIC_FILE_BYTES) };
  } catch (error: unknown) {
    if (error instanceof FileBoundaryError && error.kind === "missing" && rel !== "index.html" && path.posix.extname(rel).length === 0) {
      try {
        return { rel: "index.html", bytes: await readContainedFile(webDistDir, "index.html", MAX_STATIC_FILE_BYTES) };
      } catch (fallbackError: unknown) {
        throw boundaryToWorkbenchError(fallbackError);
      }
    }
    throw boundaryToWorkbenchError(error);
  }
}

function parseVersionQuery(url: URL): number | undefined {
  const value = url.searchParams.get("expectedConfigVersion");
  if (value === null) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) throw new WorkbenchError(400, "validation_error", "expectedConfigVersion 必须是正整数。");
  return parseExpectedConfigVersion(Number(value));
}

function parseOptionalPositiveIntQuery(url: URL, name: string): number | null {
  const value = url.searchParams.get(name);
  if (value === null || value.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(value)) throw new WorkbenchTaskError(400, "validation_error", `${name} 必须是正整数。`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new WorkbenchTaskError(400, "validation_error", `${name} 必须是正整数。`);
  return parsed;
}

function rejectDisallowedQueryParams(url: URL, allowed: ReadonlySet<string>): void {
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new WorkbenchTaskError(400, "validation_error", `不支持的查询参数：${key}；不能传入任意本地文件路径。`);
    }
  }
}

const DEFAULT_WORKBENCH_NOTIFICATION_RETRY_DELAY_MS = 5_000;
const DEFAULT_WORKBENCH_NOTIFICATION_RETRY_BACKOFF_FACTOR = 2;
const DEFAULT_WORKBENCH_NOTIFICATION_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_WORKBENCH_NOTIFICATION_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_WORKBENCH_NOTIFICATION_ABORT_DRAIN_TIMEOUT_MS = 1_000;

function closeSafely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort cleanup during error unwind or idempotent shutdown.
  }
}

function parseNonNegativeTimeoutMs(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new WorkbenchError(400, "invalid_notification_config", `通知配置 ${label} 必须为非负有限数字。`);
  }
  return Math.floor(value);
}

async function closeHttpServerGracefully(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      server.closeAllConnections();
      finish();
    }, 500);
    forceTimer.unref();
    server.close(() => finish());
    server.closeIdleConnections();
  });
}

export async function startWorkbenchServer(options: ServerOptions = {}): Promise<WorkbenchServerHandle> {
  const host = options.host ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new WorkbenchError(400, "non_loopback_host", "工作台只允许监听回环地址。");
  }
  const requestedPort = options.port ?? 4317;
  const notificationOptions = options.notifications;
  const notificationStopTimeoutMs = parseNonNegativeTimeoutMs(
    notificationOptions?.stopTimeoutMs,
    DEFAULT_WORKBENCH_NOTIFICATION_STOP_TIMEOUT_MS,
    "stopTimeoutMs",
  );
  const notificationAbortDrainTimeoutMs = parseNonNegativeTimeoutMs(
    notificationOptions?.abortDrainTimeoutMs,
    DEFAULT_WORKBENCH_NOTIFICATION_ABORT_DRAIN_TIMEOUT_MS,
    "abortDrainTimeoutMs",
  );
  const feishuOptions = notificationOptions?.feishu;
  let feishuTransportMode: FeishuTransportMode = "disabled";
  if (feishuOptions?.transportMode !== undefined) {
    try {
      feishuTransportMode = assertValidFeishuTransportMode(feishuOptions.transportMode);
    } catch (error: unknown) {
      if (error instanceof FeishuConfigError) {
        throw new WorkbenchError(400, "invalid_notification_config", error.message);
      }
      throw error;
    }
  }
  if (feishuOptions?.authorizeRealDelivery === true && feishuTransportMode !== "authorized_real") {
    throw new WorkbenchError(
      400,
      "invalid_notification_config",
      "仅当 transportMode 为 authorized_real 时才可启用 authorizeRealDelivery。",
    );
  }
  if (feishuTransportMode === "authorized_real" && feishuOptions?.authorizeRealDelivery !== true) {
    throw new WorkbenchError(
      400,
      "notification_mock_adapter_required",
      "真实飞书发送默认关闭，开启 authorized_real 模式必须显式授权 authorizeRealDelivery。",
    );
  }
  let validatedRealDeliveryAuth: ValidatedFeishuRealDeliveryAuthorization | null = null;
  if (feishuTransportMode === "authorized_real") {
    if (
      feishuOptions?.realDeliveryAuthorization === undefined ||
      feishuOptions.realDeliveryAuthorization === null
    ) {
      throw new WorkbenchError(
        400,
        "real_delivery_authorization_required",
        "authorized_real 模式必须提供绑定项目、目标群、指定接收人与绑定版本的显式授权范围。",
      );
    }
    try {
      validatedRealDeliveryAuth = validateFeishuRealDeliveryAuthorization(
        feishuOptions.realDeliveryAuthorization,
      );
    } catch (error: unknown) {
      if (error instanceof FeishuConfigError) {
        throw new WorkbenchError(400, error.code, error.message);
      }
      throw error;
    }
  }
  const feishuRealSendAuthorized =
    feishuTransportMode === "authorized_real" &&
    feishuOptions?.authorizeRealDelivery === true &&
    validatedRealDeliveryAuth !== null;
  const feishuDispatchPolicy: FeishuNotificationDispatchPolicy = Object.freeze({
    transportMode: feishuTransportMode,
    realDeliveryAuthorization: validatedRealDeliveryAuth,
  });
  const injectedAdapter = notificationOptions?.adapter;
  if (injectedAdapter && !feishuRealSendAuthorized && (
    injectedAdapter.deliverySource !== "mock" ||
    injectedAdapter.supportedChannels.some(channel => injectedAdapter.resolveDeliverySource?.(channel) === "real")
  )) {
    throw new WorkbenchError(
      400,
      "notification_mock_adapter_required",
      "当前仅允许接入本地模拟通知适配器（deliverySource 必须为 mock）。",
    );
  }

  const stopNotifications = async (worker: DecisionNotificationSenderWorker): Promise<void> => {
    const result = await worker.stop({ timeoutMs: notificationStopTimeoutMs });
    if (!result.stopped && !(await worker.waitForDrain(notificationAbortDrainTimeoutMs))) {
      throw new WorkbenchError(503, "notification_drain_timeout", "通知发送未完成停止与写回。");
    }
  };

  const dbPath = path.resolve(options.dbPath ?? path.join(process.cwd(), ".soloforge", "workbench.sqlite"));
  let storeToClose: WorkbenchStore | null = null;
  let roleConfigStoreToClose: RoleConfigStore | null = null;
  let stateStoreToClose: SqliteStateStore | null = null;
  let taskServiceToClose: WorkbenchTaskService | null = null;
  let notificationWorkerToClose: DecisionNotificationSenderWorker | null = null;
  let serverToClose: http.Server | null = null;
  let listening = false;
  let closing = false;

  try {
    const store = new WorkbenchStore(dbPath, options.supervisedDelivery);
    storeToClose = store;
    const service = new ProjectService(store);
    const roleConfigStore = new RoleConfigStore(dbPath);
    roleConfigStoreToClose = roleConfigStore;
    const roleConfigService = new RoleConfigService(roleConfigStore, {
      getProject: (id) => {
        const project = store.get(id);
        return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
      },
      listProjects: () => store.list().map((project) => ({ id: project.id, name: project.name })),
    });
    const stateStore = new SqliteStateStore({ dbPath });
    stateStoreToClose = stateStore;
    const feishuConfigService = new FeishuNotificationConfigService({
      store: stateStore,
      projectExists: (id) => store.get(id) !== null,
      transportMode: feishuTransportMode,
      realSendAuthorized: feishuRealSendAuthorized,
      realDeliveryAuthorization: validatedRealDeliveryAuth,
      ...(feishuOptions?.env !== undefined ? { env: feishuOptions.env } : {}),
      ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
    });
    const notificationAdapter: DecisionNotificationAdapter =
      notificationOptions?.adapter ??
      (feishuTransportMode === "disabled"
        ? new LocalMockNotificationAdapter({ recordHistory: false })
        : new CompositeNotificationAdapter({
            adapterId: "workbench_notification_router",
            routes: {
              local_outbox: new LocalMockNotificationAdapter({ recordHistory: false }),
              feishu: new FeishuNotificationAdapter({
                transportMode: feishuTransportMode,
                authorizeRealDelivery: feishuRealSendAuthorized,
                realDeliveryAuthorization: validatedRealDeliveryAuth,
                ...(feishuOptions?.apiBaseUrl !== undefined ? { apiBaseUrl: feishuOptions.apiBaseUrl } : {}),
                ...(feishuOptions?.env !== undefined ? { env: feishuOptions.env } : {}),
                ...(feishuOptions?.requestTimeoutMs !== undefined
                  ? { requestTimeoutMs: feishuOptions.requestTimeoutMs }
                  : {}),
                ...(feishuOptions?.maxResponseBytes !== undefined
                  ? { maxResponseBytes: feishuOptions.maxResponseBytes }
                  : {}),
                verifyBinding: (snapshot) =>
                  verifyFeishuBindingConsistency(stateStore, {
                    expectedProjectId: snapshot.projectId,
                    snapshot,
                  }),
              }),
            },
          }));
    const resolvedEvidenceBaseDir = path.resolve(options.evidenceBaseDir ?? path.join(path.dirname(dbPath), "tasks"));
    const taskService = new WorkbenchTaskService({
      store,
      roleConfigService,
      stateStore,
      stateDbPath: dbPath,
      evidenceBaseDir: resolvedEvidenceBaseDir,
      inspectProject: (projectPath) => service.inspect(projectPath),
      feishuDispatchPolicy,
      ...(options.supervisedDelivery !== undefined ? { supervisedDelivery: options.supervisedDelivery } : {}),
      ...(options.delivery !== undefined ? { deliveryPolicy: options.delivery } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.taskTestHooks !== undefined ? { testHooks: options.taskTestHooks } : {}),
    });
    taskServiceToClose = taskService;
    const handleNotificationError = (error: unknown): void => {
      if (notificationOptions?.onError !== undefined) {
        notificationOptions.onError(error);
        return;
      }
      if (!options.quiet) {
        const safe = sanitizeThrownError(error);
        process.stderr.write(`[workbench:notifications] ${redactText(safe.message)}\n`);
      }
    };
    const notificationWorker = new DecisionNotificationSenderWorker({
      store: stateStore,
      adapter: notificationAdapter,
      retryDelayMs: notificationOptions?.retryDelayMs ?? DEFAULT_WORKBENCH_NOTIFICATION_RETRY_DELAY_MS,
      retryBackoffFactor:
        notificationOptions?.retryBackoffFactor ?? DEFAULT_WORKBENCH_NOTIFICATION_RETRY_BACKOFF_FACTOR,
      maxRetryDelayMs:
        notificationOptions?.maxRetryDelayMs ?? DEFAULT_WORKBENCH_NOTIFICATION_MAX_RETRY_DELAY_MS,
      recoverBeforeClaim: true,
      feishuDispatchPolicy,
      onError: handleNotificationError,
      ...(notificationOptions?.workerId !== undefined ? { workerId: notificationOptions.workerId } : {}),
      ...(notificationOptions?.channels !== undefined ? { channels: notificationOptions.channels } : {}),
      ...(notificationOptions?.leaseDurationMs !== undefined
        ? { leaseDurationMs: notificationOptions.leaseDurationMs }
        : {}),
      ...(notificationOptions?.sendTimeoutMs !== undefined
        ? { sendTimeoutMs: notificationOptions.sendTimeoutMs }
        : {}),
      ...(notificationOptions?.pollIntervalMs !== undefined
        ? { pollIntervalMs: notificationOptions.pollIntervalMs }
        : {}),
      ...(notificationOptions?.maxBatchSize !== undefined ? { maxBatchSize: notificationOptions.maxBatchSize } : {}),
      ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
      ...(notificationOptions?.onRecovery !== undefined ? { onRecovery: notificationOptions.onRecovery } : {}),
      ...(notificationOptions?.onCycleComplete !== undefined
        ? { onCycleComplete: notificationOptions.onCycleComplete }
        : {}),
      ...(notificationOptions?.hooks !== undefined ? { hooks: notificationOptions.hooks } : {}),
    });
    notificationWorkerToClose = notificationWorker;
    const reviewService = new WorkbenchReviewService({ stateStore, taskService });
    const delivererPolicy: GitDelivererPolicyOptions | undefined =
      options.delivery !== undefined || options.supervisedDelivery !== undefined
        ? {
            mode: options.delivery?.mode ?? "disabled",
            ...options.delivery,
            ...(options.supervisedDelivery !== undefined ? { hostAuthorization: options.supervisedDelivery } : {}),
          }
        : undefined;
    const deliverer = new GitDeliverer({
      stateStore,
      evidenceBaseDir: resolvedEvidenceBaseDir,
      getProject: (projectId) => {
        const proj = store.get(projectId);
        return proj === null ? null : { id: proj.id, name: proj.name, rootPath: proj.git.rootPath, configVersion: proj.configVersion };
      },
      getReviewBundle: (taskId) => reviewService.getReview(taskId),
      ...(delivererPolicy !== undefined ? { policy: delivererPolicy } : {}),
    });
    const webDistDir = path.resolve(options.webDistDir ?? path.join(process.cwd(), "web", "dist"));
    const sessionToken = randomBytes(32).toString("base64url");
    const cookieName = "soloforge_session";
    let actualPort = requestedPort;
    const startedAt = Date.now();
    const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const rawHost = req.headers.host ?? "";
        const allowedHostPattern = new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${String(actualPort)}$`);
        if (!allowedHostPattern.test(rawHost)) throw new WorkbenchError(403, "invalid_host", "拒绝非本机 Host 请求。");
        const url = new URL(req.url ?? "/", `http://${rawHost}`);
        const method = req.method ?? "GET";
        if (url.pathname === "/api/health" && method === "GET") {
          sendJson(res, 200, { status: "ok", service: "soloforge-workbench", version: "1.0.0", uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000), loopbackOnly: true });
          return;
        }
        if (url.pathname === "/api/session/bootstrap" && method === "GET") {
          sendJson(res, 200, { status: "ready", loopbackOnly: true }, { "Set-Cookie": `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
          return;
        }
        if (url.pathname.startsWith("/api/")) {
          if (method !== "GET" && method !== "HEAD") {
            const origin = req.headers.origin;
            if (origin !== `http://${rawHost}` || (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin")) {
              throw new WorkbenchError(403, "invalid_origin", "写请求来源校验失败。");
            }
          }
          const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((item) => item.trim().split("=", 2)).filter((pair) => pair.length === 2));
          if (cookies[cookieName] !== sessionToken) throw new WorkbenchError(401, "session_required", "缺少有效的本机工作台会话，请刷新页面。");
          if (url.pathname === "/api/session" && method === "GET") {
            sendJson(res, 200, { status: "authenticated", loopbackOnly: true });
            return;
          }
          if (url.pathname === "/api/workbench/capabilities" && method === "GET") {
            sendJson(res, 200, { capabilities: taskService.getCapabilities() });
            return;
          }
          if (url.pathname === "/api/projects" && method === "GET") {
            sendJson(res, 200, { projects: service.list(), currentProjectId: store.getCurrentId() });
            return;
          }
          if (url.pathname === "/api/projects" && method === "POST") {
            const body = await readJsonBody(req);
            const project = await service.create(body);
            sendJson(res, 201, { project, currentProjectId: store.getCurrentId() });
            return;
          }
          if (url.pathname === "/api/projects/inspect" && method === "POST") {
            const body = await readJsonBody(req);
            const inspected = await service.inspect(cleanString(body["path"], "path", 4096));
            sendJson(res, 200, { inspection: inspected });
            return;
          }
          if (url.pathname === "/api/projects/current" && method === "GET") {
            sendJson(res, 200, { project: service.current() });
            return;
          }
          if (url.pathname === "/api/configuration" && method === "GET") {
            sendJson(res, 200, roleConfigService.bundle());
            return;
          }
          if (url.pathname === "/api/configuration/connections" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 201, { connection: roleConfigService.createConnection(body) });
            return;
          }
          const connectionMatch = /^\/api\/configuration\/connections\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
          if (connectionMatch !== null) {
            const id = connectionMatch[1]!;
            if (method === "GET") { sendJson(res, 200, { connection: roleConfigService.getConnection(id) }); return; }
            if (method === "PATCH") {
              const body = await readJsonBody(req);
              sendJson(res, 200, roleConfigService.updateConnection(id, body));
              return;
            }
            if (method === "DELETE") {
              roleConfigService.deleteConnection(id, parseVersionQuery(url));
              sendJson(res, 200, { removed: true });
              return;
            }
          }
          if (url.pathname === "/api/configuration/templates" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 201, { template: roleConfigService.createTemplate(body) });
            return;
          }
          const templateRoleMatch = /^\/api\/configuration\/templates\/([a-zA-Z0-9-]+)\/roles\/([a-z]+)$/.exec(url.pathname);
          if (templateRoleMatch !== null && method === "PATCH") {
            const body = await readJsonBody(req);
            sendJson(res, 200, { template: roleConfigService.updateTemplateRole(templateRoleMatch[1]!, templateRoleMatch[2]!, body) });
            return;
          }
          const templateMatch = /^\/api\/configuration\/templates\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
          if (templateMatch !== null) {
            const id = templateMatch[1]!;
            if (method === "GET") { sendJson(res, 200, { template: roleConfigService.getTemplate(id) }); return; }
            if (method === "PATCH") {
              const body = await readJsonBody(req);
              sendJson(res, 200, { template: roleConfigService.updateTemplate(id, body) });
              return;
            }
            if (method === "DELETE") {
              roleConfigService.deleteTemplate(id, parseVersionQuery(url));
              sendJson(res, 200, { removed: true });
              return;
            }
          }
          if (url.pathname === "/api/configuration/resolve" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 200, { resolution: roleConfigService.resolve(body) });
            return;
          }
          if (url.pathname === "/api/configuration/snapshots" && method === "GET") {
            sendJson(res, 200, roleConfigService.listSnapshotsDetailed());
            return;
          }
          if (url.pathname === "/api/configuration/snapshots" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 201, { snapshot: roleConfigService.freezeSnapshot(body) });
            return;
          }
          if (url.pathname === "/api/tasks/preview" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 200, { preview: await taskService.preview(body) });
            return;
          }
          if (url.pathname === "/api/tasks" && method === "GET") {
            const idempotencyKey = url.searchParams.get("idempotencyKey");
            rejectDisallowedQueryParams(url, new Set(idempotencyKey === null ? ["limit", "cursor"] : ["idempotencyKey"]));
            for (const key of url.searchParams.keys()) {
              if (url.searchParams.getAll(key).length !== 1) throw new WorkbenchTaskError(400, "validation_error", "不允许重复参数。");
            }
            if (idempotencyKey !== null) {
              const task = taskService.findByIdempotencyKey(idempotencyKey);
              if (task === null) throw new WorkbenchTaskError(404, "task_not_found", "未找到该幂等键对应的任务。");
              sendJson(res, 200, { task });
              return;
            }
            const limit = url.searchParams.get("limit");
            if (limit !== null && !/^[1-9][0-9]?$/.test(limit)) throw new WorkbenchTaskError(400, "validation_error", "无效的分页大小。");
            sendJson(res, 200, taskService.listPage(limit === null ? undefined : Number(limit), url.searchParams.get("cursor") ?? undefined));
            return;
          }
          if (url.pathname === "/api/tasks" && method === "POST") {
            const header = req.headers["idempotency-key"];
            if (typeof header !== "string") {
              throw new WorkbenchTaskError(400, "idempotency_key_required", "创建任务必须提供 Idempotency-Key 请求头。");
            }
            const body = await readJsonBody(req);
            const result = await taskService.create(body, header);
            sendJson(res, result.created ? 201 : 200, result);
            return;
          }
          const taskReviewMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/review$/.exec(url.pathname);
          if (taskReviewMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "任务审阅接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set());
            sendJson(res, 200, { review: reviewService.getReview(taskReviewMatch[1]!) });
            return;
          }
          const taskCandidateDiffMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/candidates\/([A-Za-z0-9._-]+)\/diff$/.exec(url.pathname);
          if (taskCandidateDiffMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "候选代码差异接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set(["file", "requirementVersion"]));
            const file = url.searchParams.get("file");
            const requirementVersion = parseOptionalPositiveIntQuery(url, "requirementVersion");
            sendJson(res, 200, {
              diff: reviewService.getCandidateDiff(taskCandidateDiffMatch[1]!, taskCandidateDiffMatch[2]!, { file, requirementVersion }),
            });
            return;
          }
          const taskEvidenceMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/evidences\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
          if (taskEvidenceMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "任务证据接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set(["candidateId", "requirementVersion", "verificationPlanVersion"]));
            const candidateId = url.searchParams.get("candidateId");
            const requirementVersion = parseOptionalPositiveIntQuery(url, "requirementVersion");
            const verificationPlanVersion = url.searchParams.get("verificationPlanVersion");
            sendJson(res, 200, {
              evidence: reviewService.getEvidence(taskEvidenceMatch[1]!, taskEvidenceMatch[2]!, {
                candidateId,
                requirementVersion,
                verificationPlanVersion,
              }),
            });
            return;
          }
          const taskRecoveryMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/recovery$/.exec(url.pathname);
          if (taskRecoveryMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "任务恢复检查接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set());
            sendJson(res, 200, taskService.inspectRecovery(taskRecoveryMatch[1]!));
            return;
          }
          const taskDecisionConfirmDeliveryMatch =
            /^\/api\/tasks\/([A-Za-z0-9._-]+)\/decisions\/([A-Za-z0-9._-]+)\/notification\/confirm-delivery$/.exec(
              url.pathname,
            );
          if (taskDecisionConfirmDeliveryMatch !== null) {
            if (method !== "POST") {
              throw new WorkbenchError(405, "method_not_allowed", "飞书送达确认接口只支持 POST。");
            }
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const allowedKeys = new Set(["expectedReceiptDigest", "verifiedBy", "note"]);
            for (const key of Object.keys(body)) {
              if (!allowedKeys.has(key)) {
                throw new WorkbenchError(
                  400,
                  "validation_error",
                  `确认飞书送达不支持字段 ${key}；该接口仅登记送达确认，禁止远程审批或修改本地裁决。`,
                );
              }
            }
            const expectedReceiptDigest = body["expectedReceiptDigest"];
            const verifiedBy = body["verifiedBy"];
            const rawNote = body["note"];
            if (typeof expectedReceiptDigest !== "string" || expectedReceiptDigest.trim().length === 0) {
              throw new WorkbenchError(400, "validation_error", "expectedReceiptDigest 必须为非空字符串。");
            }
            if (typeof verifiedBy !== "string" || verifiedBy.trim().length === 0) {
              throw new WorkbenchError(400, "validation_error", "verifiedBy 必须为非空字符串。");
            }
            if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") {
              throw new WorkbenchError(400, "validation_error", "note 必须为字符串或 null。");
            }
            const taskId = taskDecisionConfirmDeliveryMatch[1]!;
            const decisionId = taskDecisionConfirmDeliveryMatch[2]!;
            const taskRecord = stateStore.getTask(taskId);
            if (taskRecord === null) {
              throw new WorkbenchTaskError(404, "task_not_found", "未找到对应任务。");
            }
            const decisionRecord = stateStore.getV02CDecision(decisionId);
            if (decisionRecord === null || decisionRecord.taskId !== taskId) {
              throw new WorkbenchTaskError(404, "decision_not_found", "未找到该任务下对应的人工裁决。");
            }
            const notifRecord = getDecisionNotificationByDecision(stateStore, decisionId);
            if (notifRecord === null) {
              throw new FeishuConfigError(404, "notification_not_found", "未找到该裁决关联的飞书通知记录。");
            }
            const confirmResult = confirmFeishuNotificationRealDelivery(stateStore, {
              notificationId: notifRecord.notificationId,
              taskId,
              decisionId,
              expectedReceiptDigest: expectedReceiptDigest.trim(),
              verifiedBy: verifiedBy.trim(),
              ...(typeof rawNote === "string" ? { note: rawNote } : {}),
              ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
            });
            const refreshedDecision = stateStore.getV02CDecision(decisionId) ?? decisionRecord;
            const summary = projectDecisionNotificationSummary(stateStore, taskId, refreshedDecision);
            const responsePayload: FeishuConfirmDeliveryResponse<WorkbenchTaskView> = {
              task: taskService.get(taskId),
              confirmed: true,
              idempotent: confirmResult.idempotent,
              taskId,
              decisionId,
              notificationId: confirmResult.notification.notificationId,
              decisionStatus: refreshedDecision.status,
              remoteApprovalAllowed: false,
              auditEventSeq: confirmResult.auditEventSeq,
              notification: summary,
              note: "已登记飞书消息真实送达人工确认；本地人工裁决状态未变更，外部通知不具备远程审批能力。",
            };
            sendJson(res, 200, responsePayload);
            return;
          }
          const taskDecisionMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/decisions\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
          if (taskDecisionMatch !== null) {
            if (method !== "POST") throw new WorkbenchError(405, "method_not_allowed", "人工裁决提交接口只支持 POST。");
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const decision = await taskService.decide(taskDecisionMatch[1]!, taskDecisionMatch[2]!, body);
            sendJson(res, 200, { decision, task: decision.task });
            return;
          }
          const taskCancelMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/cancel$/.exec(url.pathname);
          if (taskCancelMatch !== null) {
            if (method !== "POST") throw new WorkbenchError(405, "method_not_allowed", "任务取消接口只支持 POST。");
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const cancellation = await taskService.cancel(taskCancelMatch[1]!, body);
            sendJson(res, 200, { cancellation, task: cancellation.task });
            return;
          }
          const taskResumeMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/resume$/.exec(url.pathname);
          if (taskResumeMatch !== null) {
            if (method !== "POST") throw new WorkbenchError(405, "method_not_allowed", "任务安全恢复接口只支持 POST。");
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const recovery = await taskService.resume(taskResumeMatch[1]!, body);
            sendJson(res, 200, { recovery, task: recovery.task });
            return;
          }
          const taskDeliveryMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/delivery(?:\/(preview|execute|reconcile|retry-push))?$/.exec(url.pathname);
          if (taskDeliveryMatch !== null) {
            const deliveryTaskId = taskDeliveryMatch[1]!;
            const action = taskDeliveryMatch[2];
            rejectDisallowedQueryParams(url, new Set());
            if (action === undefined && method === "GET") {
              const delivery = await deliverer.preview(deliveryTaskId);
              sendJson(res, 200, { delivery });
              return;
            }
            if (action === "preview" && method === "POST") {
              const body = await readJsonBody(req);
              const delivery = await deliverer.preview(deliveryTaskId, parseDeliveryPreviewBody(body));
              sendJson(res, 200, { delivery });
              return;
            }
            if (action === "execute" && method === "POST") {
              const body = await readJsonBody(req);
              const rawIdem = req.headers["idempotency-key"];
              const idempotencyKey = Array.isArray(rawIdem) ? rawIdem[0] : rawIdem;
              const result = await deliverer.execute(deliveryTaskId, idempotencyKey, parseDeliveryExecuteBody(body));
              sendJson(res, 200, result);
              return;
            }
            if (action === "reconcile" && method === "POST") {
              const body = await readJsonBody(req);
              assertAllowedBodyKeys(body, new Set());
              const result = await deliverer.reconcile(deliveryTaskId);
              sendJson(res, 200, result);
              return;
            }
            if (action === "retry-push" && method === "POST") {
              const body = await readJsonBody(req);
              const rawIdem = req.headers["idempotency-key"];
              const idempotencyKey = Array.isArray(rawIdem) ? rawIdem[0] : rawIdem;
              const result = await deliverer.retryPush(deliveryTaskId, idempotencyKey, parseDeliveryRetryPushBody(body));
              sendJson(res, 200, result);
              return;
            }
            throw new WorkbenchError(405, "method_not_allowed", "任务交付接口不支持当前 HTTP 方法。");
          }
          const taskMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
          if (taskMatch !== null && method === "GET") {
            sendJson(res, 200, { task: taskService.get(taskMatch[1]!) });
            return;
          }
          const snapshotMatch = /^\/api\/configuration\/snapshots\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
          if (snapshotMatch !== null && method === "GET") {
            sendJson(res, 200, { snapshot: roleConfigService.getSnapshot(snapshotMatch[1]!) });
            return;
          }
          const projectFeishuMatch = /^\/api\/projects\/([a-zA-Z0-9-]+)\/feishu-notification(?:\/(preflight|revoke))?$/.exec(url.pathname);
          if (projectFeishuMatch !== null) {
            const projectId = projectFeishuMatch[1]!;
            const action = projectFeishuMatch[2];
            rejectDisallowedQueryParams(url, new Set());
            if (action === undefined && method === "GET") {
              sendJson(res, 200, feishuConfigService.getProjectConfig(projectId));
              return;
            }
            if (action === undefined && (method === "PUT" || method === "PATCH")) {
              const body = await readJsonBody(req);
              sendJson(res, 200, feishuConfigService.saveProjectConfig(projectId, body));
              return;
            }
            if (action === "preflight" && method === "POST") {
              const body = await readJsonBody(req);
              sendJson(res, 200, feishuConfigService.preflightProject(projectId, body));
              return;
            }
            if (action === "revoke" && method === "POST") {
              const body = await readJsonBody(req);
              sendJson(res, 200, feishuConfigService.revokeProjectConfig(projectId, body));
              return;
            }
            throw new WorkbenchError(405, "method_not_allowed", "飞书通知配置接口不支持当前 HTTP 方法。");
          }
          const projectRoleConfigMatch = /^\/api\/projects\/([a-zA-Z0-9-]+)\/role-config$/.exec(url.pathname);
          if (projectRoleConfigMatch !== null) {
            const projectId = projectRoleConfigMatch[1]!;
            if (method === "GET") { sendJson(res, 200, { binding: roleConfigService.getProjectBinding(projectId) }); return; }
            if (method === "PUT" || method === "PATCH") {
              const body = await readJsonBody(req);
              sendJson(res, 200, { binding: roleConfigService.saveProjectBinding(projectId, body) });
              return;
            }
          }
          const match = /^\/api\/projects\/([a-zA-Z0-9-]+)(?:\/(select|refresh))?$/.exec(url.pathname);
          if (match !== null) {
            const id = match[1]!;
            const action = match[2];
            if (method === "GET" && action === undefined) { sendJson(res, 200, { project: service.get(id) }); return; }
            if (method === "PATCH" && action === undefined) {
              const body = await readJsonBody(req);
              sendJson(res, 200, { project: service.update(id, body) });
              return;
            }
            if (method === "DELETE" && action === undefined) {
              const expectedConfigVersion = parseVersionQuery(url);
              service.remove(id, expectedConfigVersion);
              sendJson(res, 200, { removed: true, currentProjectId: store.getCurrentId() });
              return;
            }
            if (method === "POST" && action === "select") {
              const project = service.select(id);
              sendJson(res, 200, { project, currentProjectId: id });
              return;
            }
            if (method === "POST" && action === "refresh") {
              const project = await service.refresh(id);
              sendJson(res, 200, { project });
              return;
            }
          }
          throw new WorkbenchError(404, "not_found", "API 路径不存在。");
        }
        if (method !== "GET" && method !== "HEAD") throw new WorkbenchError(405, "method_not_allowed", "静态资源只支持 GET。");
        if (url.pathname === "/favicon.ico") {
          res.writeHead(204, {
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
          return;
        }
        let decoded: string;
        try { decoded = url.pathname === "/" ? "" : decodeURIComponent(url.pathname.slice(1)); } catch {
          throw new WorkbenchError(400, "invalid_path", "非法静态资源路径。");
        }
        if (decoded.includes("..") || decoded.includes("\\") || decoded.startsWith("/") || decoded.includes("\0")) {
          throw new WorkbenchError(400, "invalid_path", "非法静态资源路径。");
        }
        const asset = await resolveStaticAsset(webDistDir, decoded);
        const headers: Record<string, string | string[]> = {
          "Content-Type": MIME[path.extname(asset.rel)] ?? "application/octet-stream",
          "Cache-Control": asset.rel === "index.html" ? "no-store" : "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        };
        if (asset.rel === "index.html" || url.pathname === "/") {
          headers["Set-Cookie"] = `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`;
        }
        res.writeHead(200, { ...headers, "Content-Length": asset.bytes.length });
        res.end(method === "HEAD" ? undefined : asset.bytes);
      } catch (error: unknown) {
        if (res.headersSent) { res.destroy(); return; }
        if (error instanceof WorkbenchError || error instanceof RoleConfigError || error instanceof WorkbenchTaskError || error instanceof FeishuConfigError) {
          sendJson(res, error.statusCode, { error: { code: error.code, message: redactText(error.message), ...(error.details !== undefined ? { details: error.details } : {}) } });
        } else if (error instanceof GitDeliveryError) {
          sendJson(res, error.status, { error: { code: error.code, message: redactText(error.message), ...(error.details !== undefined ? { details: error.details } : {}) } });
        } else {
          const safe = sanitizeThrownError(error);
          sendJson(res, 500, { error: { code: "internal_error", message: "服务暂时不可用，请检查本地配置。" } });
          if (!options.quiet) process.stderr.write(`[workbench] ${redactText(safe.message)}\n`);
        }
      }
    })();
  });
    serverToClose = server;
    await new Promise<void>((resolve, reject) => {
      const onListenError = (error: NodeJS.ErrnoException): void => {
        reject(
          error.code === "EADDRINUSE"
            ? new WorkbenchError(409, "port_in_use", `端口 ${String(requestedPort)} 已被占用，请使用 --port 指定其他端口。`)
            : error,
        );
      };
      server.once("error", onListenError);
      server.listen(requestedPort, host, () => {
        server.off("error", onListenError);
        const address = server.address();
        if (address !== null && typeof address !== "string") actualPort = address.port;
        listening = true;
        resolve();
      });
    });

    const startupReconciliation = taskService.reconcileOnStartup();
    const notificationStartupRecovery = recoverInterruptedDecisionNotifications(stateStore, {
      channels: notificationWorker.channels,
      ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
    });
    notificationOptions?.beforeWorkerStart?.();
    notificationWorker.start();

    const displayHost = host === "::1" ? "[::1]" : host;
    const url = `http://${displayHost}:${String(actualPort)}`;
    if (!options.quiet) process.stdout.write(`SoloForge workbench listening on ${url} (loopback only)\n`);

    const notificationsHandle: WorkbenchNotificationHandle = {
      workerId: notificationWorker.workerId,
      channels: notificationWorker.channels,
      adapter: notificationAdapter,
      worker: notificationWorker,
      startupRecovery: notificationStartupRecovery,
      get isRunning(): boolean {
        return notificationWorker.isRunning;
      },
      get hasPendingTimer(): boolean {
        return notificationWorker.hasPendingTimer;
      },
      get isIdleWaiting(): boolean {
        return notificationWorker.isIdleWaiting;
      },
      wake: (): void => {
        if (!closing) {
          notificationWorker.wake();
        }
      },
    };

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise !== null) {
        return closePromise;
      }
      closing = true;
      closePromise = (async () => {
        const stopWorkerPromise = stopNotifications(notificationWorker);
        try {
          const results = await Promise.allSettled([
            stopWorkerPromise,
            closeHttpServerGracefully(server).finally(() => taskService.close()),
          ]);
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
          }
        } finally {
          closeSafely(() => stateStore.close());
          closeSafely(() => roleConfigStore.close());
          closeSafely(() => store.close());
        }
      })();
      return closePromise;
    };

    return {
      server,
      host,
      port: actualPort,
      url,
      store,
      tasks: taskService,
      delivery: deliverer,
      feishuConfig: feishuConfigService,
      startupReconciliation,
      notificationStartupRecovery,
      notifications: notificationsHandle,
      close,
    };
  } catch (error: unknown) {
    closing = true;
    if (notificationWorkerToClose !== null && (notificationWorkerToClose.isRunning || notificationWorkerToClose.hasInFlightCycle)) {
      try {
        await stopNotifications(notificationWorkerToClose);
      } catch {
        // Best-effort worker drain during startup failure cleanup.
      }
    }
    if (listening && serverToClose !== null) {
      try {
        await closeHttpServerGracefully(serverToClose);
      } catch {
        // Best-effort HTTP close during startup failure cleanup.
      }
    }
    if (taskServiceToClose !== null) {
      try {
        await taskServiceToClose.close();
      } catch {
        // Best-effort task service close during startup failure cleanup.
      }
    }
    closeSafely(() => stateStoreToClose?.close());
    closeSafely(() => roleConfigStoreToClose?.close());
    closeSafely(() => storeToClose?.close());
    throw error;
  }
}

export type ParsedWorkbenchCliArgs =
  | { readonly help: true }
  | { readonly help: false; readonly serverOptions: ServerOptions };

/**
 * Parses `soloforge workbench` CLI arguments.
 * Feishu real external delivery is strictly disabled by default and requires
 * `--feishu-mode authorized_real --authorize-real-feishu` together with a full
 * scoped authorization tuple (project, binding, version, chat, recipient).
 */
export function parseWorkbenchCliArgs(
  argv: readonly string[],
  now: () => number = () => Date.now(),
): ParsedWorkbenchCliArgs {
  let port = 4317;
  let dbPath: string | undefined;
  let webDistDir: string | undefined;
  let feishuMode: FeishuTransportMode = "disabled";
  let feishuModeExplicit = false;
  let feishuApiBase: string | undefined;
  let authorizeRealFeishu = false;
  let authProjectId: string | undefined;
  let authBindingId: string | undefined;
  let authBindingVersion: number | undefined;
  let authChatId: string | undefined;
  let authRecipientType: string | undefined;
  let authRecipientId: string | undefined;
  let authBindingDigest: string | undefined;
  let authBy: string | undefined;
  let authAt: string | undefined;
  let deliveryMode: DeliveryPolicyMode = "disabled";
  let deliveryModeExplicit = false;
  let deliveryRemoteName: string | undefined;
  const deliveryFingerprints: string[] = [];
  let deliveryHttpsTokenEnv: string | undefined;
  let deliveryHttpsUsername: string | undefined;
  let deliverySshKeyEnv: string | undefined;
  let deliverySshKnownHosts: string | undefined;
  let authorizeSupervisedDelivery = false;
  let bareRoot: string | undefined;
  let allowRealExecution = false;
  const profilePaths = new Map<string, string>();
  const supervisedProjects: string[] = [];
  const scriptProjectIds: string[] = [];
  const outboundProjectIds: string[] = [];
  let supervisedAuthBy: string | undefined;
  let supervisedAuthAt: string | undefined;

  const readRequiredValue = (flag: string, next: string | undefined): string => {
    if (next === undefined || next.trim().length === 0 || next.startsWith("--")) {
      throw new Error(`Missing ${flag} value.`);
    }
    return next.trim();
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = argv[i + 1];
    if (token === "--help" || token === "-h") {
      return { help: true };
    }
    if (token === "--port") {
      const value = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error("Invalid --port value.");
      }
      port = value;
      i += 1;
    } else if (token === "--db") {
      dbPath = readRequiredValue("--db", next);
      i += 1;
    } else if (token === "--web-dist") {
      webDistDir = readRequiredValue("--web-dist", next);
      i += 1;
    } else if (token === "--feishu-mode") {
      const rawMode = readRequiredValue("--feishu-mode", next);
      feishuMode = assertValidFeishuTransportMode(rawMode);
      feishuModeExplicit = true;
      i += 1;
    } else if (token === "--feishu-api-base") {
      feishuApiBase = readRequiredValue("--feishu-api-base", next);
      i += 1;
    } else if (token === "--authorize-real-feishu") {
      authorizeRealFeishu = true;
    } else if (token === "--feishu-auth-project") {
      authProjectId = readRequiredValue("--feishu-auth-project", next);
      i += 1;
    } else if (token === "--feishu-auth-binding") {
      authBindingId = readRequiredValue("--feishu-auth-binding", next);
      i += 1;
    } else if (token === "--feishu-auth-version") {
      const rawVersion = readRequiredValue("--feishu-auth-version", next);
      if (!/^[1-9][0-9]*$/.test(rawVersion)) {
        throw new Error("Invalid --feishu-auth-version value (must be positive integer).");
      }
      authBindingVersion = Number.parseInt(rawVersion, 10);
      i += 1;
    } else if (token === "--feishu-auth-chat") {
      authChatId = readRequiredValue("--feishu-auth-chat", next);
      i += 1;
    } else if (token === "--feishu-auth-recipient-type") {
      authRecipientType = readRequiredValue("--feishu-auth-recipient-type", next);
      i += 1;
    } else if (token === "--feishu-auth-recipient") {
      authRecipientId = readRequiredValue("--feishu-auth-recipient", next);
      i += 1;
    } else if (token === "--feishu-auth-digest") {
      authBindingDigest = readRequiredValue("--feishu-auth-digest", next);
      i += 1;
    } else if (token === "--feishu-auth-by") {
      authBy = readRequiredValue("--feishu-auth-by", next);
      i += 1;
    } else if (token === "--feishu-auth-at") {
      authAt = readRequiredValue("--feishu-auth-at", next);
      i += 1;
    } else if (token === "--delivery-mode") {
      const rawMode = readRequiredValue("--delivery-mode", next);
      if (rawMode !== "disabled" && rawMode !== "local_bare_test_remote" && rawMode !== "authorized_remote") {
        throw new Error("Invalid --delivery-mode value (must be disabled, local_bare_test_remote, or authorized_remote).");
      }
      deliveryMode = rawMode;
      deliveryModeExplicit = true;
      i += 1;
    } else if (token === "--delivery-bare-root") {
      bareRoot = readRequiredValue(token, next);
      i += 1;
    } else if (token === "--allow-real-execution") {
      allowRealExecution = true;
    } else if (token === "--designer-config" || token === "--developer-config" ||
               token === "--tester-config" || token === "--reviewer-config") {
      if (profilePaths.has(token)) throw new Error("Duplicate " + token);
      profilePaths.set(token, readRequiredValue(token, next));
      i += 1;
    } else if (token === "--delivery-remote") {
      deliveryRemoteName = readRequiredValue("--delivery-remote", next);
      i += 1;
    } else if (token === "--delivery-remote-fingerprint") {
      deliveryFingerprints.push(readRequiredValue("--delivery-remote-fingerprint", next));
      i += 1;
    } else if (token === "--delivery-https-token-env") {
      deliveryHttpsTokenEnv = readRequiredValue("--delivery-https-token-env", next);
      i += 1;
    } else if (token === "--delivery-https-username") {
      deliveryHttpsUsername = readRequiredValue("--delivery-https-username", next);
      i += 1;
    } else if (token === "--delivery-ssh-key-env") {
      deliverySshKeyEnv = readRequiredValue("--delivery-ssh-key-env", next);
      i += 1;
    } else if (token === "--delivery-ssh-known-hosts") {
      deliverySshKnownHosts = readRequiredValue("--delivery-ssh-known-hosts", next);
      i += 1;
    } else if (token === "--authorize-supervised-delivery") {
      authorizeSupervisedDelivery = true;
    } else if (token === "--allow-project-scripts" || token === "--allow-project-outbound") {
      (token === "--allow-project-scripts" ? scriptProjectIds : outboundProjectIds).push(readRequiredValue(token, next));
      i += 1;
    } else if (token === "--supervised-project") {
      supervisedProjects.push(readRequiredValue("--supervised-project", next));
      i += 1;
    } else if (token === "--supervised-auth-by") {
      supervisedAuthBy = readRequiredValue("--supervised-auth-by", next);
      i += 1;
    } else if (token === "--supervised-auth-at") {
      supervisedAuthAt = readRequiredValue("--supervised-auth-at", next);
      i += 1;
    } else {
      throw new Error(`Unknown workbench option: ${String(token)}`);
    }
  }

  const hasAnyDeliveryScopeFlag =
    deliveryRemoteName !== undefined ||
    deliveryFingerprints.length > 0 ||
    deliveryHttpsTokenEnv !== undefined ||
    deliveryHttpsUsername !== undefined ||
    deliverySshKeyEnv !== undefined ||
    deliverySshKnownHosts !== undefined;
  const hasAnySupervisedScopeFlag =
    scriptProjectIds.length > 0 || outboundProjectIds.length > 0 || allowRealExecution || profilePaths.size > 0 || supervisedProjects.length > 0 || supervisedAuthBy !== undefined || supervisedAuthAt !== undefined;

  if (bareRoot !== undefined) {
    if (deliveryMode !== "local_bare_test_remote") throw new Error("--delivery-bare-root requires local_bare_test_remote.");
    bareRoot = realpathSync(bareRoot);
    if (!supervisedBareRootDigest(bareRoot)) {
      throw new Error("--delivery-bare-root must be a dedicated subdirectory of the system temporary directory.");
    }
  }
  let deliveryOptions: GitDelivererPolicyOptions | undefined;
  if (deliveryMode === "disabled") {
    if (hasAnyDeliveryScopeFlag) {
      throw new Error("Delivery remote/fingerprint/credential flags cannot be combined with --delivery-mode disabled.");
    }
    if (deliveryModeExplicit) {
      deliveryOptions = { mode: "disabled" };
    }
  } else {
    if (deliveryHttpsTokenEnv !== undefined && deliverySshKeyEnv !== undefined) {
      throw new Error("Cannot combine --delivery-https-token-env with --delivery-ssh-key-env.");
    }
    if (deliveryHttpsUsername !== undefined && deliveryHttpsTokenEnv === undefined) {
      throw new Error("--delivery-https-username requires --delivery-https-token-env.");
    }
    if (deliverySshKnownHosts !== undefined && deliverySshKeyEnv === undefined) {
      throw new Error("--delivery-ssh-known-hosts requires --delivery-ssh-key-env.");
    }
    let allowedRemoteFingerprints: readonly string[] | undefined;
    if (deliveryMode === "authorized_remote" || deliveryFingerprints.length > 0) {
      const fpCheck = validateAllowedRemoteFingerprints(deliveryFingerprints);
      if (!fpCheck.ok) {
        throw new Error(fpCheck.error ?? "Invalid --delivery-remote-fingerprint allowlist.");
      }
      allowedRemoteFingerprints = fpCheck.fingerprints;
    }
    let credential: DeliveryCredentialRef | undefined;
    if (deliveryHttpsTokenEnv !== undefined) {
      credential = {
        mode: "https_token_env",
        envVarName: deliveryHttpsTokenEnv,
        ...(deliveryHttpsUsername !== undefined ? { username: deliveryHttpsUsername } : {}),
      };
    } else if (deliverySshKeyEnv !== undefined) {
      credential = {
        mode: "ssh_key_env",
        envVarName: deliverySshKeyEnv,
        ...(deliverySshKnownHosts !== undefined ? { sshKnownHostsEnvVar: deliverySshKnownHosts } : {}),
      };
    }
    if (credential !== undefined) {
      const credCheck = validateDeliveryCredentialRef(credential);
      if (!credCheck.ok && credCheck.status.configured) {
        throw new Error(credCheck.status.diagnostic ?? "Invalid delivery credential configuration.");
      }
      // Reject malformed env var names or plaintext secrets even when the env var is not currently set.
      if (
        !credCheck.ok &&
        (credCheck.status.diagnostic?.includes("明文") ||
          credCheck.status.diagnostic?.includes("格式") ||
          credCheck.status.diagnostic?.includes("非法"))
      ) {
        throw new Error(credCheck.status.diagnostic);
      }
    }
    deliveryOptions = {
      mode: deliveryMode,
      ...(bareRoot !== undefined ? { allowedBareRemoteRoot: bareRoot } : {}),
      ...(deliveryRemoteName !== undefined ? { defaultRemoteName: deliveryRemoteName } : {}),
      ...(allowedRemoteFingerprints !== undefined ? { allowedRemoteFingerprints } : {}),
      ...(credential !== undefined ? { credential } : {}),
    };
  }

  let supervisedDeliveryOptions: SupervisedDeliveryHostOptions | undefined;
  if (!authorizeSupervisedDelivery) {
    if (hasAnySupervisedScopeFlag) {
      throw new Error("--supervised-* flags require --authorize-supervised-delivery.");
    }
  } else {
    if (deliveryMode === "disabled") {
      throw new Error("--authorize-supervised-delivery requires --delivery-mode local_bare_test_remote or authorized_remote.");
    }
    const candidateHostAuth: SupervisedDeliveryHostOptions = {
      enabled: true,
      allowedProjectIds: supervisedProjects, scriptProjectIds, outboundProjectIds,
      authorizedBy: supervisedAuthBy ?? "local_cli_operator",
      authorizedAt: supervisedAuthAt ?? new Date(now()).toISOString(),
    };
    const authCheck = evaluateSupervisedHostAuthorization(candidateHostAuth, null);
    if (!authCheck.authorized) {
      throw new Error(authCheck.reason ?? "Invalid --authorize-supervised-delivery scope.");
    }
    if (!allowRealExecution || profilePaths.size !== 4) {
      throw new Error("Supervised execution requires --allow-real-execution and --designer-config, --tester-config, --developer-config, --reviewer-config.");
    }
    if (supervisedProjects.some(id => !scriptProjectIds.includes(id) || !outboundProjectIds.includes(id)) ||
        [...scriptProjectIds, ...outboundProjectIds].some(id => !supervisedProjects.includes(id))) {
      throw new Error("Each supervised CLI project requires --allow-project-scripts <id> and --allow-project-outbound <id> for that project only.");
    }
    const loadRole = (role: "designer" | "tester" | "developer" | "reviewer") => {
      const name = profilePaths.get("--" + role + "-config");
      if (!name) throw new Error("Missing supervised role: " + role);
      const profile = parseExecutionProfileJson(readFileSync(name, "utf8"), name);
      if (profile.role !== role || profile.tool.kind === "mock" ||
          !profile.policy.allowRealExecution || !profile.policy.allowSendRepoContent) {
        throw new Error("Invalid or unauthorized supervised role: " + role);
      }
      return profile;
    };
    const profiles = {
      designer: loadRole("designer"), tester: loadRole("tester"),
      developer: loadRole("developer"), reviewer: loadRole("reviewer"),
    };
    supervisedDeliveryOptions = {
      ...candidateHostAuth, execution: { kind: "real_cli", external: { profiles, authorized: true } },
    };
  }

  if (deliveryMode === "local_bare_test_remote" && !bareRoot) {
    throw new Error("local_bare_test_remote requires --delivery-bare-root.");
  }
  const hasAnyAuthScopeFlag =
    authProjectId !== undefined ||
    authBindingId !== undefined ||
    authBindingVersion !== undefined ||
    authChatId !== undefined ||
    authRecipientType !== undefined ||
    authRecipientId !== undefined ||
    authBindingDigest !== undefined ||
    authBy !== undefined ||
    authAt !== undefined;

  const baseOptions: ServerOptions = {
    host: "127.0.0.1",
    port,
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(webDistDir !== undefined ? { webDistDir } : {}),
    ...(deliveryOptions !== undefined ? { delivery: deliveryOptions } : {}),
    ...(supervisedDeliveryOptions !== undefined ? { supervisedDelivery: supervisedDeliveryOptions } : {}),
  };

  if (feishuMode === "disabled") {
    if (authorizeRealFeishu || hasAnyAuthScopeFlag || feishuApiBase !== undefined) {
      throw new Error(
        "Feishu real-delivery or simulator flags cannot be combined with --feishu-mode disabled.",
      );
    }
    return {
      help: false,
      serverOptions: {
        ...baseOptions,
        ...(feishuModeExplicit ? { notifications: { feishu: { transportMode: "disabled" } } } : {}),
      },
    };
  }

  if (feishuMode === "local_simulator") {
    if (authorizeRealFeishu || hasAnyAuthScopeFlag) {
      throw new Error(
        "--authorize-real-feishu and --feishu-auth-* flags are only valid with --feishu-mode authorized_real.",
      );
    }
    if (feishuApiBase === undefined) {
      throw new Error("--feishu-mode local_simulator requires --feishu-api-base <loopback-url>.");
    }
    return {
      help: false,
      serverOptions: {
        ...baseOptions,
        notifications: {
          feishu: {
            transportMode: "local_simulator",
            apiBaseUrl: feishuApiBase,
          },
        },
      },
    };
  }

  if (!authorizeRealFeishu) {
    throw new Error(
      "Real Feishu delivery is disabled by default; pass --authorize-real-feishu together with full --feishu-auth-* scope flags.",
    );
  }
  if (
    authProjectId === undefined ||
    authBindingId === undefined ||
    authBindingVersion === undefined ||
    authChatId === undefined ||
    authRecipientType === undefined ||
    authRecipientId === undefined
  ) {
    throw new Error(
      "--feishu-mode authorized_real requires --feishu-auth-project, --feishu-auth-binding, --feishu-auth-version, --feishu-auth-chat, --feishu-auth-recipient-type, and --feishu-auth-recipient.",
    );
  }
  if (authRecipientType !== "open_id" && authRecipientType !== "user_id") {
    throw new Error("--feishu-auth-recipient-type must be open_id or user_id.");
  }
  const validatedAuth = validateFeishuRealDeliveryAuthorization({
    projectId: authProjectId,
    bindingId: authBindingId,
    bindingVersion: authBindingVersion,
    targetChatId: authChatId,
    recipientIdType: authRecipientType,
    recipientId: authRecipientId,
    ...(authBindingDigest !== undefined ? { bindingDigest: authBindingDigest } : {}),
    authorizedAt: authAt ?? new Date(now()).toISOString(),
    authorizedBy: authBy ?? "local_cli_operator",
  });

  return {
    help: false,
    serverOptions: {
      ...baseOptions,
      notifications: {
        feishu: {
          transportMode: "authorized_real",
          authorizeRealDelivery: true,
          realDeliveryAuthorization: validatedAuth,
          ...(feishuApiBase !== undefined ? { apiBaseUrl: feishuApiBase } : {}),
        },
      },
    },
  };
}
