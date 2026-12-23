import { createHash, randomUUID } from "node:crypto";
import {
  CONNECTION_AUTH_TYPES,
  CONNECTION_PROTOCOLS,
  CONNECTION_PROVIDERS,
  SAFE_PERMISSION_MODES,
  validateExecutionProfile,
  resolveEffectiveBillingMode,
  type ConnectionAuthType,
  type ConnectionConfig,
  type ConnectionProtocol,
  type ConnectionProvider,
  type CustomResponsesProviderConfig,
  type ExecutionProfile,
  type SafePermissionMode,
} from "./executionConfig.js";
import {
  BILLING_MODES,
  INDEPENDENCE_POLICIES,
  isAgentRole,
  isBillingMode,
  isIndependencePolicy,
  isRunSource,
  type AgentRole,
  type BillingMode,
  type CrossModelIndependenceReport,
  type IndependencePolicy,
  type RoleParticipantSummary,
} from "./types.js";
import { detectCanonicalModelFamily, evaluateModelVerification, isSameModelOrVersionSnapshot } from "./adapterCommon.js";
import { evaluateCrossModelIndependence } from "./crossModelIndependence.js";
import { getRolePermissionSpec, validateRoleExecutionPolicy } from "./rolePermissions.js";
import {
  CONFIG_RESOLUTION_SCHEMA,
  CONFIG_SNAPSHOT_SCHEMA,
  CONNECTION_VERIFICATION_UNVERIFIED,
  DEFAULT_CONNECTION_VERIFICATION,
  ROLE_CONFIG_ROLES,
  RoleConfigError,
  type ConfigurationChecks,
  type ConfigurationSnapshotRecord,
  type ConfigurationSnapshotSummary,
  type ConfigurationSource,
  type ConnectionConfigRecord,
  type ConnectionReference,
  type ConnectionView,
  type EffectiveConnectionReference,
  type IndependenceProjection,
  type OfflineModelVerificationFact,
  type ProjectRoleBinding,
  type ResolvedRoleConfig,
  type RoleConfig,
  type RoleConfigField,
  type RoleConfigPatch,
  type RoleConfigSources,
  type RoleConfigurationResolution,
  type RolePolicyView,
  type RoleTemplateRecord,
  type TesterIndependenceProjection,
  type VerificationFactsProvider,
  type SnapshotIntegrityIssue,
} from "./roleConfigTypes.js";
import { RoleConfigStore } from "./roleConfigStore.js";

export interface ProjectConfigurationContext {
  readonly id: string;
  readonly name: string;
  readonly hardLimits: {
    readonly allowOutboundRepoContent: false;
    readonly allowDependencyInstall: false;
    readonly allowRepositoryScriptExecution: false;
    readonly protectedPaths: readonly string[];
  };
}

export interface RoleConfigServiceOptions {
  readonly now?: () => Date;
  readonly getProject?: (id: string) => ProjectConfigurationContext | null;
  readonly listProjects?: () => readonly { readonly id: string; readonly name: string }[];
  readonly verificationFacts?: VerificationFactsProvider;
}

interface NormalizedConnectionFields {
  readonly name: string;
  readonly provider: ConnectionProvider;
  readonly protocol: ConnectionProtocol;
  readonly baseUrl: string | null;
  readonly baseUrlEnvVar: string | null;
  readonly authType: ConnectionAuthType;
  readonly credentialEnvVar: string | null;
  readonly sessionHomeEnvVar: string | null;
  readonly providerConfig: CustomResponsesProviderConfig | null;
  readonly billingMode: BillingMode;
  readonly viaGateway: boolean;
  readonly gatewayName: string | null;
  readonly declaredUpstream: string | null;
}

interface ValidationBundle {
  readonly errors: Readonly<Record<AgentRole, readonly string[]>>;
  readonly sessionConflicts: readonly string[];
}

const CONNECTION_FIELDS = new Set([
  "name", "provider", "protocol", "baseUrl", "baseUrlEnvVar", "authType", "credentialEnvVar",
  "sessionHomeEnvVar", "providerConfig", "billingMode", "viaGateway", "gatewayName", "declaredUpstream",
]);
const ROLE_CONFIG_FIELDS = new Set([
  "toolKind", "connectionId", "connectionVersion", "requestedModel", "expectedModelFamily",
  "strictModelVerification", "timeoutMs", "maxLaunches", "permissionMode", "allowedTools",
]);
const HARD_LIMIT_FIELDS = new Set([
  "allowOutboundRepoContent", "allowDependencyInstall", "allowRepositoryScriptExecution", "outboundContentPolicy",
  "allowSendRepoContent", "allowRealExecution", "hardLimits", "protectedPaths", "allowedPaths", "forbiddenPaths",
]);
const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,127}$/;
const SAFE_DISPLAY_NAME_PATTERN = /^[A-Za-z0-9 ._\-()/]{1,64}$/;
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SAFE_BASE_PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const FIELD_LABELS: readonly RoleConfigField[] = [
  "toolKind", "connectionId", "connectionVersion", "requestedModel", "expectedModelFamily",
  "strictModelVerification", "timeoutMs", "maxLaunches", "permissionMode", "allowedTools",
];
const SENSITIVE_FIELD_PATTERN = /(api.?key|token|secret|cookie|password|authorization|credentialvalue)/i;
const SNAPSHOT_TOP_LEVEL_FIELDS = new Set([
  "id", "schemaVersion", "createdAt", "snapshotHash", "immutable", "containsCredentials", "executionAuthorized", "resolution",
]);
const RESOLUTION_TOP_LEVEL_FIELDS = new Set([
  "schemaVersion", "resolvedAt", "previewDigest", "template", "project", "independencePolicy", "roles",
  "independence", "testerIndependence", "hardLimits", "checks",
]);
type SnapshotPayloadRow = { readonly id: string; readonly createdAt: string; readonly snapshotHash: string; readonly payloadJson: string };

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (!isRecord(value)) return "null";
  const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function computePreviewDigest(resolution: unknown): string {
  const semantic: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(isRecord(resolution) ? resolution : {})) {
    if (key === "resolvedAt" || key === "previewDigest") continue;
    semantic[key] = value;
  }
  return createHash("sha256").update(canonicalJson(semantic)).digest("hex");
}

function computeSnapshotHash(schemaVersion: string, resolution: unknown): string {
  return createHash("sha256").update(JSON.stringify({ schemaVersion, resolution })).digest("hex");
}

function containsSensitiveSnapshotField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => containsSensitiveSnapshotField(item));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, item]) => SENSITIVE_FIELD_PATTERN.test(key) || containsSensitiveSnapshotField(item));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanRequiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new RoleConfigError(400, "validation_error", `${field} 必须是非空字符串且不超过 ${String(max)} 个字符。`);
  }
  return value.trim();
}

function cleanOptionalText(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  return cleanRequiredText(value, field, max);
}

function cleanEnvReference(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !ENV_VAR_NAME_PATTERN.test(value)) {
    throw new RoleConfigError(400, "validation_error", `${field} 必须是大写环境变量名，不能填写凭据值或目录。`);
  }
  return value;
}

function normalizeBaseUrlPath(pathname: string): string | null {
  if (pathname === "/") return "";
  const withoutTrailingSlash = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const segments = withoutTrailingSlash.slice(1).split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || !SAFE_BASE_PATH_SEGMENT.test(segment))) return null;
  return withoutTrailingSlash;
}

function inspectBaseUrlPolicy(value: string): { readonly normalized: string } | { readonly error: string } {
  const invalid = { error: "connection.baseUrl 必须是不含账号密码、查询参数和 fragment 的基础 HTTP(S) 入口 URL；敏感入口请使用 baseUrlEnvVar 引用。" } as const;
  if (value.length === 0 || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value) || value.includes("?") || value.includes("#")) return invalid;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return invalid; }
  const host = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username.length > 0 || parsed.password.length > 0 ||
    parsed.search.length > 0 || parsed.hash.length > 0 || parsed.port === "0" || host.length === 0 || host === "0.0.0.0" || host === "::" || host === "[::]"
  ) return invalid;
  const normalizedPath = normalizeBaseUrlPath(parsed.pathname);
  if (normalizedPath === null) return invalid;
  return { normalized: `${parsed.origin}${normalizedPath}` };
}

function safeBaseUrlForDisplay(value: string | null): string | null {
  if (value === null) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const normalizedPath = normalizeBaseUrlPath(parsed.pathname);
    return `${parsed.origin}${normalizedPath ?? ""}`;
  } catch { return null; }
}

function cleanBaseUrl(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RoleConfigError(400, "validation_error", "connection.baseUrl 必须是有效 HTTP(S) 地址或 null。");
  }
  const checked = inspectBaseUrlPolicy(value.trim());
  if ("error" in checked) throw new RoleConfigError(400, "invalid_base_url", checked.error);
  return checked.normalized;
}

function cleanBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new RoleConfigError(400, "validation_error", `${field} 必须是布尔值。`);
  return value;
}

function cleanExpectedVersion(value: unknown, allowZero: boolean): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new RoleConfigError(400, "validation_error", "expectedConfigVersion 必须是合法配置版本。");
  }
  return value;
}

function rejectSensitiveOrUnknownFields(raw: Record<string, unknown>, allowed: ReadonlySet<string>, context: string): void {
  for (const key of Object.keys(raw)) {
    if (allowed.has(key)) continue;
    if (/(api.?key|token|secret|cookie|password|authorization|credentialvalue)/i.test(key)) {
      throw new RoleConfigError(400, "credentials_not_accepted", "浏览器只能提交环境变量名或受控引用，不能提交真实密钥、Token、Cookie 或账号内容。");
    }
    if (HARD_LIMIT_FIELDS.has(key)) {
      throw new RoleConfigError(403, "hard_limit_override_forbidden", "项目硬性权限、外发限制和审批边界不可由角色配置覆盖。");
    }
    throw new RoleConfigError(400, "validation_error", `${context} 含未知字段：${key}。`);
  }
}

function toolKindForProtocol(protocol: ConnectionProtocol): "mock" | "claude_code_cli" | "codex_cli" {
  if (protocol === "anthropic_messages_compatible") return "claude_code_cli";
  if (protocol === "openai_responses_compatible") return "codex_cli";
  return "mock";
}

function inferBillingMode(provider: ConnectionProvider, authType: ConnectionAuthType, viaGateway: boolean): BillingMode {
  if (provider === "mock") return "not_applicable";
  if (authType === "account_session_home_env") return "subscription_quota";
  if (viaGateway) return "gateway_billed";
  if (authType === "api_key_env" || authType === "auth_token_env") return "api_pay_as_you_go";
  return "unknown";
}

function cleanProviderConfig(raw: unknown, provider: ConnectionProvider, credentialEnvVar: string | null): CustomResponsesProviderConfig | null {
  if (raw === null || raw === undefined) {
    if (provider === "deepseek_official" && credentialEnvVar !== null) {
      return { id: "deepseek", displayName: "DeepSeek", wireApi: "responses", envKey: credentialEnvVar, requiresOpenAiAuth: false };
    }
    return null;
  }
  if (!isRecord(raw)) throw new RoleConfigError(400, "validation_error", "connection.providerConfig 必须是对象或 null。");
  const allowed = new Set(["id", "displayName", "wireApi", "envKey", "requiresOpenAiAuth"]);
  rejectSensitiveOrUnknownFields(raw, allowed, "connection.providerConfig");
  const id = raw["id"];
  const displayName = raw["displayName"];
  const wireApi = raw["wireApi"];
  const envKey = raw["envKey"];
  const requiresOpenAiAuth = raw["requiresOpenAiAuth"];
  if (
    typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id) || id === "openai" ||
    typeof displayName !== "string" || !SAFE_DISPLAY_NAME_PATTERN.test(displayName.trim()) ||
    wireApi !== "responses" ||
    typeof envKey !== "string" || !ENV_VAR_NAME_PATTERN.test(envKey) || envKey === "OPENAI_API_KEY" ||
    requiresOpenAiAuth !== false
  ) {
    throw new RoleConfigError(400, "validation_error", "connection.providerConfig 字段无效。");
  }
  return { id, displayName: displayName.trim(), wireApi: "responses", envKey, requiresOpenAiAuth: false };
}

function toExecutionConnection(record: ConnectionConfigRecord): ConnectionConfig {
  return {
    name: record.name,
    provider: record.provider,
    protocol: record.protocol,
    baseUrl: record.baseUrl,
    ...(record.baseUrlEnvVar !== null ? { baseUrlEnvVar: record.baseUrlEnvVar } : {}),
    authType: record.authType,
    credentialEnvVar: record.credentialEnvVar,
    ...(record.sessionHomeEnvVar !== null ? { sessionHomeEnvVar: record.sessionHomeEnvVar } : {}),
    ...(record.providerConfig !== null ? { providerConfig: record.providerConfig } : {}),
    billingMode: record.billingMode,
    viaGateway: record.viaGateway,
    gatewayName: record.gatewayName,
    declaredUpstream: record.declaredUpstream,
    trustsUpstreamModelHeader: false,
  };
}

function defaultVerificationFact(role: AgentRole, reason?: string): OfflineModelVerificationFact {
  return {
    verificationStatus: "unverified_missing_model",
    returnedModel: null,
    verifiedUpstreamModel: null,
    canonicalModelFamily: null,
    verificationReason: reason ?? `${role}: 尚未执行真实连接探测，实际模型与路由未核验。`,
    executionMode: "legacy_unverified",
    isAi: false,
  };
}

export class RoleConfigService {
  private readonly now: () => Date;
  private readonly getProject: (id: string) => ProjectConfigurationContext | null;
  private readonly listProjects: () => readonly { readonly id: string; readonly name: string }[];
  private readonly verificationFacts: VerificationFactsProvider;
  private readonly factsInjected: boolean;

  constructor(private readonly store: RoleConfigStore, options: RoleConfigServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.getProject = options.getProject ?? (() => null);
    this.listProjects = options.listProjects ?? (() => []);
    this.verificationFacts = options.verificationFacts ?? (({ role }) => defaultVerificationFact(role));
    this.factsInjected = options.verificationFacts !== undefined;
  }

  private normalizeConnection(raw: Record<string, unknown>, current?: ConnectionConfigRecord): NormalizedConnectionFields {
    const allowed = new Set(CONNECTION_FIELDS);
    if (current !== undefined) allowed.add("expectedConfigVersion");
    rejectSensitiveOrUnknownFields(raw, allowed, "connection");

    const merged: Record<string, unknown> = current === undefined ? raw : {
      name: current.name,
      provider: current.provider,
      protocol: current.protocol,
      baseUrl: current.baseUrl,
      baseUrlEnvVar: current.baseUrlEnvVar,
      authType: current.authType,
      credentialEnvVar: current.credentialEnvVar,
      sessionHomeEnvVar: current.sessionHomeEnvVar,
      providerConfig: current.providerConfig,
      billingMode: current.billingMode,
      viaGateway: current.viaGateway,
      gatewayName: current.gatewayName,
      declaredUpstream: current.declaredUpstream,
      ...raw,
    };
    const name = cleanRequiredText(merged["name"], "connection.name", 80);
    const providerValue = merged["provider"];
    if (typeof providerValue !== "string" || !(CONNECTION_PROVIDERS as readonly string[]).includes(providerValue)) {
      throw new RoleConfigError(400, "validation_error", `connection.provider 必须是 ${CONNECTION_PROVIDERS.join(", ")} 之一。`);
    }
    const provider = providerValue as ConnectionProvider;
    const protocolValue = merged["protocol"];
    if (typeof protocolValue !== "string" || !(CONNECTION_PROTOCOLS as readonly string[]).includes(protocolValue)) {
      throw new RoleConfigError(400, "validation_error", `connection.protocol 必须是 ${CONNECTION_PROTOCOLS.join(", ")} 之一。`);
    }
    const protocol = protocolValue as ConnectionProtocol;
    const authValue = merged["authType"];
    if (typeof authValue !== "string" || !(CONNECTION_AUTH_TYPES as readonly string[]).includes(authValue)) {
      throw new RoleConfigError(400, "validation_error", `connection.authType 必须是 ${CONNECTION_AUTH_TYPES.join(", ")} 之一。`);
    }
    const authType = authValue as ConnectionAuthType;
    const baseUrl = cleanBaseUrl(merged["baseUrl"]);
    const baseUrlEnvVar = cleanEnvReference(merged["baseUrlEnvVar"], "connection.baseUrlEnvVar");
    const credentialEnvVar = cleanEnvReference(merged["credentialEnvVar"], "connection.credentialEnvVar");
    const sessionHomeEnvVar = cleanEnvReference(merged["sessionHomeEnvVar"], "connection.sessionHomeEnvVar");
    const providerConfig = cleanProviderConfig(merged["providerConfig"], provider, credentialEnvVar);
    const rawBilling = merged["billingMode"];
    let billingMode: BillingMode;
    if (rawBilling === undefined || rawBilling === null) {
      billingMode = inferBillingMode(provider, authType, merged["viaGateway"] === true);
    } else if (isBillingMode(rawBilling)) {
      billingMode = rawBilling;
    } else {
      throw new RoleConfigError(400, "validation_error", `connection.billingMode 必须是 ${BILLING_MODES.join(", ")} 之一。`);
    }
    const viaGateway = cleanBoolean(merged["viaGateway"] ?? false, "connection.viaGateway");
    const gatewayName = cleanOptionalText(merged["gatewayName"], "connection.gatewayName", 120);
    const declaredUpstream = cleanOptionalText(merged["declaredUpstream"], "connection.declaredUpstream", 120);
    const candidate: NormalizedConnectionFields = {
      name, provider, protocol, baseUrl, baseUrlEnvVar, authType, credentialEnvVar, sessionHomeEnvVar,
      providerConfig, billingMode, viaGateway, gatewayName, declaredUpstream,
    };
    const errors = this.validateConnectionCandidate(candidate);
    if (errors.length > 0) {
      throw new RoleConfigError(400, "invalid_connection_configuration", "连接配置未通过离线检查。", { errors });
    }
    return candidate;
  }

  private validateConnectionCandidate(candidate: NormalizedConnectionFields): readonly string[] {
    const errors: string[] = [];
    if (candidate.baseUrl !== null) {
      const baseUrlCheck = inspectBaseUrlPolicy(candidate.baseUrl);
      if ("error" in baseUrlCheck) errors.push(baseUrlCheck.error);
    }
    if (candidate.viaGateway && candidate.gatewayName === null) errors.push("viaGateway=true 时必须填写 gatewayName。");
    if (candidate.viaGateway && candidate.declaredUpstream === null) errors.push("viaGateway=true 时必须声明 declaredUpstream，且它只作为声明，不作为上游模型核验证据。");
    if (!candidate.viaGateway && candidate.gatewayName !== null) errors.push("gatewayName 仅在与 viaGateway=true 搭配时有效。");
    const toolKind = toolKindForProtocol(candidate.protocol);
    const validation = validateExecutionProfile({
      role: "developer",
      tool: { kind: toolKind },
      connection: {
        name: candidate.name,
        provider: candidate.provider,
        protocol: candidate.protocol,
        baseUrl: candidate.baseUrl,
        baseUrlEnvVar: candidate.baseUrlEnvVar,
        authType: candidate.authType,
        credentialEnvVar: candidate.credentialEnvVar,
        sessionHomeEnvVar: candidate.sessionHomeEnvVar,
        providerConfig: candidate.providerConfig,
        billingMode: candidate.billingMode,
        viaGateway: candidate.viaGateway,
        gatewayName: candidate.gatewayName,
        declaredUpstream: candidate.declaredUpstream,
        trustsUpstreamModelHeader: false,
      },
      model: {
        requestedModel: toolKind === "mock" ? "mock-model" : "config-validation-model",
        expectedModelFamily: "config_validation",
        strictModelVerification: false,
      },
      policy: {
        allowRealExecution: false,
        allowSendRepoContent: false,
        workspaceMode: "disposable_temp_fixture",
        permissionMode: "plan",
        allowedTools: ["Read"],
        isolationMode: "strict_isolated",
        timeoutMs: 60_000,
        maxCliLaunches: 1,
      },
    });
    errors.push(...validation.errors);
    return [...new Set(errors)];
  }

  private validateConnectionRecord(record: ConnectionConfigRecord): readonly string[] {
    const { id: _id, configVersion: _version, verification: _verification, createdAt: _created, updatedAt: _updated, ...candidate } = record;
    return this.validateConnectionCandidate(candidate);
  }

  private connectionReferences(connectionId: string): readonly ConnectionReference[] {
    const references: ConnectionReference[] = [];
    const templates = this.store.listTemplates();
    for (const template of templates) {
      for (const role of ROLE_CONFIG_ROLES) {
        if (template.roles[role].connectionId === connectionId) {
          references.push({
            kind: "template_role", connectionId, role,
            templateId: template.id, templateName: template.name, templateVersion: template.configVersion,
            projectId: null, projectName: null,
          });
        }
      }
    }
    for (const binding of this.store.listProjectBindings()) {
      const template = templates.find((item) => item.id === binding.templateId);
      const project = this.getProject(binding.projectId);
      for (const role of ROLE_CONFIG_ROLES) {
        if (binding.roleOverrides[role]?.connectionId === connectionId) {
          references.push({
            kind: "project_override", connectionId, role,
            templateId: binding.templateId, templateName: template?.name ?? "(已删除模板)", templateVersion: binding.templateVersion,
            projectId: binding.projectId, projectName: project?.name ?? null,
          });
        }
      }
    }
    return references;
  }

  private connectionView(record: ConnectionConfigRecord): ConnectionView {
    const configurationErrors = this.validateConnectionRecord(record);
    return {
      ...record,
      baseUrl: safeBaseUrlForDisplay(record.baseUrl),
      configurationValid: configurationErrors.length === 0,
      configurationErrors,
      references: this.connectionReferences(record.id),
    };
  }

  listConnections(): readonly ConnectionView[] {
    return this.store.listConnections().map((record) => this.connectionView(record));
  }

  getConnection(id: string): ConnectionView {
    const record = this.store.getConnection(id);
    if (record === null) throw new RoleConfigError(404, "connection_not_found", "连接配置不存在。");
    return this.connectionView(record);
  }

  createConnection(raw: Record<string, unknown>): ConnectionView {
    const normalized = this.normalizeConnection(raw);
    const now = this.now().toISOString();
    const record: ConnectionConfigRecord = {
      id: `conn-${randomUUID()}`, configVersion: 1, ...normalized,
      verification: { ...DEFAULT_CONNECTION_VERIFICATION }, createdAt: now, updatedAt: now,
    };
    return this.connectionView(this.store.insertConnection(record));
  }

  updateConnection(id: string, raw: Record<string, unknown>): { readonly connection: ConnectionView; readonly affectedReferences: readonly ConnectionReference[] } {
    const current = this.store.getConnection(id);
    if (current === null) throw new RoleConfigError(404, "connection_not_found", "连接配置不存在。");
    const expected = cleanExpectedVersion(raw["expectedConfigVersion"], false);
    const normalized = this.normalizeConnection(raw, current);
    const affectedReferences = this.connectionReferences(id);
    const next = this.store.mutateConnection(id, expected, (latest) => ({
      id: latest.id,
      configVersion: latest.configVersion + 1,
      ...normalized,
      verification: { ...DEFAULT_CONNECTION_VERIFICATION },
      createdAt: latest.createdAt,
      updatedAt: this.now().toISOString(),
    }));
    return { connection: this.connectionView(next), affectedReferences };
  }

  deleteConnection(id: string, expectedConfigVersion?: number): void {
    const expected = cleanExpectedVersion(expectedConfigVersion, false);
    const references = this.connectionReferences(id);
    if (references.length > 0) {
      throw new RoleConfigError(409, "connection_referenced", "连接仍被角色模板或项目覆盖引用，不能直接删除；请先更新或移除所有引用。", { references });
    }
    this.store.deleteConnection(id, expected);
  }

  private cleanRolePatch(role: AgentRole, raw: Record<string, unknown>, existing?: RoleConfig): RoleConfigPatch {
    const allowed = new Set(ROLE_CONFIG_FIELDS);
    rejectSensitiveOrUnknownFields(raw, allowed, `${role} role config`);
    const patch: {
      toolKind?: RoleConfig["toolKind"];
      connectionId?: string;
      connectionVersion?: number;
      requestedModel?: string;
      expectedModelFamily?: string | null;
      strictModelVerification?: boolean;
      timeoutMs?: number;
      maxLaunches?: number;
      permissionMode?: SafePermissionMode;
      allowedTools?: readonly string[];
    } = {};
    if (Object.hasOwn(raw, "toolKind")) {
      const value = raw["toolKind"];
      if (typeof value !== "string" || !isRunSource(value)) throw new RoleConfigError(400, "validation_error", `${role}.toolKind 无效。`);
      patch.toolKind = value;
    }
    if (Object.hasOwn(raw, "requestedModel")) {
      patch.requestedModel = cleanRequiredText(raw["requestedModel"], `${role}.requestedModel`, 128);
    }
    if (Object.hasOwn(raw, "expectedModelFamily")) {
      const value = raw["expectedModelFamily"];
      if (value === null) patch.expectedModelFamily = null;
      else {
        const cleaned = cleanRequiredText(value, `${role}.expectedModelFamily`, 64).toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(cleaned)) throw new RoleConfigError(400, "validation_error", `${role}.expectedModelFamily 仅支持安全的小写家族标识。`);
        patch.expectedModelFamily = cleaned;
      }
    }
    if (Object.hasOwn(raw, "strictModelVerification")) {
      patch.strictModelVerification = cleanBoolean(raw["strictModelVerification"], `${role}.strictModelVerification`);
    }
    if (Object.hasOwn(raw, "timeoutMs")) {
      const value = raw["timeoutMs"];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1_000 || value > 900_000) {
        throw new RoleConfigError(400, "validation_error", `${role}.timeoutMs 必须是 1000 至 900000 的整数。`);
      }
      patch.timeoutMs = value;
    }
    if (Object.hasOwn(raw, "maxLaunches")) {
      const value = raw["maxLaunches"];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4) {
        throw new RoleConfigError(400, "validation_error", `${role}.maxLaunches 必须是 1 至 4 的整数。`);
      }
      patch.maxLaunches = value;
    }
    if (Object.hasOwn(raw, "permissionMode")) {
      const value = raw["permissionMode"];
      if (typeof value !== "string" || !(SAFE_PERMISSION_MODES as readonly string[]).includes(value)) {
        throw new RoleConfigError(400, "validation_error", `${role}.permissionMode 无效。`);
      }
      patch.permissionMode = value as SafePermissionMode;
    }
    if (Object.hasOwn(raw, "allowedTools")) {
      const value = raw["allowedTools"];
      if (!Array.isArray(value) || value.length === 0 || value.length > 10 || !value.every((item): item is string => typeof item === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(item))) {
        throw new RoleConfigError(400, "validation_error", `${role}.allowedTools 必须是非空工具名数组。`);
      }
      patch.allowedTools = [...new Set(value)];
    }

    const hasConnectionId = Object.hasOwn(raw, "connectionId");
    const hasConnectionVersion = Object.hasOwn(raw, "connectionVersion");
    if (hasConnectionId) {
      const connectionId = raw["connectionId"];
      if (typeof connectionId !== "string" || connectionId.trim().length === 0 || connectionId.length > 128) {
        throw new RoleConfigError(400, "validation_error", `${role}.connectionId 必须引用一个已保存连接。`);
      }
      const connection = this.store.getConnection(connectionId.trim());
      if (connection === null) throw new RoleConfigError(400, "connection_not_found", `${role} 引用的连接不存在。`);
      if (hasConnectionVersion && raw["connectionVersion"] !== connection.configVersion) {
        throw new RoleConfigError(409, "connection_version_mismatch", "所选连接版本已过期，请重新选择当前连接版本。", {
          connectionId: connection.id, expectedConfigVersion: raw["connectionVersion"], currentConfigVersion: connection.configVersion,
        });
      }
      patch.connectionId = connection.id;
      patch.connectionVersion = connection.configVersion;
    } else if (hasConnectionVersion) {
      const version = raw["connectionVersion"];
      if (existing === undefined) throw new RoleConfigError(400, "validation_error", `${role}.connectionVersion 必须与 connectionId 一起提供。`);
      const connection = this.store.getConnection(existing.connectionId);
      if (connection === null) throw new RoleConfigError(400, "connection_not_found", `${role} 引用的连接不存在。`);
      if (version !== connection.configVersion) {
        throw new RoleConfigError(409, "connection_version_mismatch", "连接版本已变化，请重新选择并保存该角色以确认新版本。", {
          connectionId: connection.id, expectedConfigVersion: version, currentConfigVersion: connection.configVersion,
        });
      }
      patch.connectionVersion = connection.configVersion;
    }
    return patch;
  }

  private cleanFullRole(role: AgentRole, raw: unknown): RoleConfig {
    if (!isRecord(raw)) throw new RoleConfigError(400, "validation_error", `${role} 角色配置必须是对象。`);
    const patch = this.cleanRolePatch(role, raw);
    const spec = getRolePermissionSpec(role);
    if (patch.toolKind === undefined || patch.connectionId === undefined || patch.connectionVersion === undefined || patch.requestedModel === undefined) {
      throw new RoleConfigError(400, "validation_error", `${role} 必须配置执行工具、连接和请求模型。`);
    }
    return {
      toolKind: patch.toolKind,
      connectionId: patch.connectionId,
      connectionVersion: patch.connectionVersion,
      requestedModel: patch.requestedModel,
      expectedModelFamily: patch.expectedModelFamily === undefined ? null : patch.expectedModelFamily,
      strictModelVerification: patch.strictModelVerification === undefined ? true : patch.strictModelVerification,
      timeoutMs: patch.timeoutMs === undefined ? 60_000 : patch.timeoutMs,
      maxLaunches: patch.maxLaunches === undefined ? 1 : patch.maxLaunches,
      permissionMode: patch.permissionMode === undefined ? spec.defaultPermissionMode : patch.permissionMode,
      allowedTools: patch.allowedTools === undefined ? [...spec.defaultAllowedTools] : patch.allowedTools,
    };
  }

  private mergeRolePatch(base: RoleConfig, patch: RoleConfigPatch): RoleConfig {
    return {
      toolKind: patch.toolKind ?? base.toolKind,
      connectionId: patch.connectionId ?? base.connectionId,
      connectionVersion: patch.connectionVersion ?? base.connectionVersion,
      requestedModel: patch.requestedModel ?? base.requestedModel,
      expectedModelFamily: Object.hasOwn(patch, "expectedModelFamily") ? (patch.expectedModelFamily ?? null) : base.expectedModelFamily,
      strictModelVerification: patch.strictModelVerification ?? base.strictModelVerification,
      timeoutMs: patch.timeoutMs ?? base.timeoutMs,
      maxLaunches: patch.maxLaunches ?? base.maxLaunches,
      permissionMode: patch.permissionMode ?? base.permissionMode,
      allowedTools: patch.allowedTools ?? base.allowedTools,
    };
  }

  private buildRoleExecutionProfile(role: AgentRole, config: RoleConfig, connection: ConnectionConfigRecord): { readonly profile: ExecutionProfile | null; readonly errors: readonly string[]; readonly permissionValid: boolean } {
    const spec = getRolePermissionSpec(role);
    const validation = validateExecutionProfile({
      role,
      tool: { kind: config.toolKind },
      connection: toExecutionConnection(connection),
      model: {
        requestedModel: config.requestedModel,
        expectedModelFamily: config.expectedModelFamily,
        strictModelVerification: config.strictModelVerification,
      },
      policy: {
        allowRealExecution: false,
        allowSendRepoContent: false,
        workspaceMode: "disposable_temp_fixture",
        permissionMode: config.permissionMode,
        allowedTools: config.allowedTools,
        disallowedTools: spec.defaultDisallowedTools,
        isolationMode: "strict_isolated",
        timeoutMs: config.timeoutMs,
        killGraceMs: 400,
        confirmExitTimeoutMs: 1_500,
        maxOutputBytes: 256 * 1024,
        maxBudgetUsd: null,
        maxCliLaunches: 1,
      },
    });
    const errors = [...validation.errors];
    let permissionValid = true;
    if (validation.profile !== null) {
      const roleCheck = validateRoleExecutionPolicy(validation.profile, role, { allowV02TesterRole: role === "tester" });
      if (!roleCheck.ok) {
        permissionValid = false;
        errors.push(roleCheck.message);
      }
    } else {
      permissionValid = false;
    }
    return { profile: validation.profile, errors: [...new Set(errors)], permissionValid };
  }

  private validateRoleSet(roles: Readonly<Record<AgentRole, RoleConfig>>): ValidationBundle {
    const errors: Record<AgentRole, string[]> = { designer: [], developer: [], tester: [], reviewer: [] };
    const sessionVars = new Map<string, AgentRole>();
    const sessionConflicts: string[] = [];
    for (const role of ROLE_CONFIG_ROLES) {
      const config = roles[role];
      const connection = this.store.getConnection(config.connectionId);
      if (connection === null) {
        errors[role].push(`引用的连接 ${config.connectionId} 不存在。`);
        continue;
      }
      const connectionErrors = this.validateConnectionRecord(connection);
      if (connectionErrors.length > 0) errors[role].push(...connectionErrors);
      if (connection.configVersion !== config.connectionVersion) {
        errors[role].push(`连接引用版本 v${config.connectionVersion} 已过期，当前为 v${connection.configVersion}；请重新确认该角色连接。`);
      } else {
        const validation = this.buildRoleExecutionProfile(role, config, connection);
        errors[role].push(...validation.errors);
      }
      if (connection.authType === "account_session_home_env" && connection.sessionHomeEnvVar !== null) {
        const variable = connection.sessionHomeEnvVar;
        const other = sessionVars.get(variable);
        if (other !== undefined) sessionConflicts.push(`${other} 与 ${role} 共用隔离账号目录环境变量 ${variable}，独立会话目录要求冲突。`);
        else sessionVars.set(variable, role);
      }
    }
    return { errors, sessionConflicts };
  }

  private validateRolesOrThrow(roles: Readonly<Record<AgentRole, RoleConfig>>): void {
    const validation = this.validateRoleSet(roles);
    const errors = [...ROLE_CONFIG_ROLES.flatMap((role) => validation.errors[role].map((message) => `${role}: ${message}`)), ...validation.sessionConflicts];
    if (errors.length > 0) {
      throw new RoleConfigError(400, "invalid_role_configuration", "四角色配置未通过权限、连接或隔离检查。", { errors: [...new Set(errors)] });
    }
  }

  private repairValidationErrors(
    beforeRoles: Readonly<Record<AgentRole, RoleConfig>>,
    afterRoles: Readonly<Record<AgentRole, RoleConfig>>,
    changedRoles: ReadonlySet<AgentRole>,
  ): readonly string[] {
    const before = this.validateRoleSet(beforeRoles);
    const after = this.validateRoleSet(afterRoles);
    const errors: string[] = [];
    for (const role of ROLE_CONFIG_ROLES) {
      for (const message of after.errors[role]) {
        if (changedRoles.has(role) || !before.errors[role].includes(message)) errors.push(`${role}: ${message}`);
      }
    }
    for (const conflict of after.sessionConflicts) {
      if (!before.sessionConflicts.includes(conflict)) errors.push(conflict);
    }
    return [...new Set(errors)];
  }

  listTemplates(): readonly RoleTemplateRecord[] { return this.store.listTemplates(); }

  getTemplate(id: string): RoleTemplateRecord {
    const template = this.store.getTemplate(id);
    if (template === null) throw new RoleConfigError(404, "template_not_found", "角色模板不存在。");
    return template;
  }

  private cleanTemplateName(value: unknown): string { return cleanRequiredText(value, "template.name", 80); }

  private cleanTemplateDescription(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string" || value.length > 500 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new RoleConfigError(400, "validation_error", "template.description 必须是不超过 500 字符的文本或 null。");
    }
    return value.trim() || null;
  }

  createTemplate(raw: Record<string, unknown>): RoleTemplateRecord {
    const allowed = new Set(["name", "description", "independencePolicy", "roles"]);
    rejectSensitiveOrUnknownFields(raw, allowed, "role template");
    const name = this.cleanTemplateName(raw["name"]);
    const description = this.cleanTemplateDescription(raw["description"]);
    const policy = raw["independencePolicy"] === undefined ? "strict_cross_model" : raw["independencePolicy"];
    if (!isIndependencePolicy(policy)) throw new RoleConfigError(400, "validation_error", "independencePolicy 无效。");
    if (!isRecord(raw["roles"])) throw new RoleConfigError(400, "validation_error", "roles 必须包含 Designer、Developer、Tester、Reviewer。");
    const rawRoles = raw["roles"];
    for (const key of Object.keys(rawRoles)) if (!isAgentRole(key)) throw new RoleConfigError(400, "validation_error", `roles 含未知角色：${key}。`);
    const roles: Record<AgentRole, RoleConfig> = {
      designer: this.cleanFullRole("designer", rawRoles["designer"]),
      developer: this.cleanFullRole("developer", rawRoles["developer"]),
      tester: this.cleanFullRole("tester", rawRoles["tester"]),
      reviewer: this.cleanFullRole("reviewer", rawRoles["reviewer"]),
    };
    this.validateRolesOrThrow(roles);
    const now = this.now().toISOString();
    const record: RoleTemplateRecord = {
      id: `tpl-${randomUUID()}`, configVersion: 1, name, description,
      independencePolicy: policy, roles, createdAt: now, updatedAt: now,
    };
    return this.store.insertTemplate(record);
  }

  updateTemplate(id: string, raw: Record<string, unknown>): RoleTemplateRecord {
    const allowed = new Set(["name", "description", "independencePolicy", "expectedConfigVersion"]);
    rejectSensitiveOrUnknownFields(raw, allowed, "role template");
    const expected = cleanExpectedVersion(raw["expectedConfigVersion"], false);
    const name = raw["name"] === undefined ? undefined : this.cleanTemplateName(raw["name"]);
    const description = raw["description"] === undefined ? undefined : this.cleanTemplateDescription(raw["description"]);
    const policy = raw["independencePolicy"];
    if (policy !== undefined && !isIndependencePolicy(policy)) throw new RoleConfigError(400, "validation_error", "independencePolicy 无效。");
    return this.store.mutateTemplate(id, expected, (current) => ({
      ...current,
      name: name ?? current.name,
      description: description === undefined ? current.description : description,
      independencePolicy: policy === undefined ? current.independencePolicy : policy,
      configVersion: current.configVersion + 1,
      updatedAt: this.now().toISOString(),
    }));
  }

  updateTemplateRole(templateId: string, roleValue: string, raw: Record<string, unknown>): RoleTemplateRecord {
    if (!isAgentRole(roleValue)) throw new RoleConfigError(400, "validation_error", "未知角色。");
    const expected = cleanExpectedVersion(raw["expectedConfigVersion"], false);
    const rawPatch = { ...raw };
    delete rawPatch["expectedConfigVersion"];
    return this.store.mutateTemplate(templateId, expected, (current) => {
      const patch = this.cleanRolePatch(roleValue, rawPatch, current.roles[roleValue]);
      const roles: Record<AgentRole, RoleConfig> = { ...current.roles, [roleValue]: this.mergeRolePatch(current.roles[roleValue], patch) };
      const errors = this.repairValidationErrors(current.roles, roles, new Set([roleValue]));
      if (errors.length > 0) {
        throw new RoleConfigError(400, "invalid_role_configuration", "目标角色配置未通过权限、连接或隔离检查；已有过期引用不能成为引入新错误的理由。", { errors });
      }
      return { ...current, roles, configVersion: current.configVersion + 1, updatedAt: this.now().toISOString() };
    });
  }

  deleteTemplate(id: string, expectedConfigVersion?: number): void {
    const expected = cleanExpectedVersion(expectedConfigVersion, false);
    const references = this.store.listProjectBindings().filter((binding) => binding.templateId === id).map((binding) => ({
      projectId: binding.projectId, projectName: this.getProject(binding.projectId)?.name ?? null,
      templateId: id, templateVersion: binding.templateVersion,
    }));
    if (references.length > 0) {
      throw new RoleConfigError(409, "template_referenced", "模板仍被项目绑定引用，不能直接删除。", { references });
    }
    this.store.deleteTemplate(id, expected);
  }

  listProjectBindings(): readonly ProjectRoleBinding[] { return this.store.listProjectBindings(); }

  getProjectBinding(projectId: string): ProjectRoleBinding | null {
    if (this.getProject(projectId) === null) throw new RoleConfigError(404, "project_not_found", "项目档案不存在。");
    return this.store.getProjectBinding(projectId);
  }

  saveProjectBinding(projectId: string, raw: Record<string, unknown>): ProjectRoleBinding {
    const project = this.getProject(projectId);
    if (project === null) throw new RoleConfigError(404, "project_not_found", "项目档案不存在。");
    const allowed = new Set(["templateId", "templateVersion", "roleOverrides", "expectedConfigVersion"]);
    rejectSensitiveOrUnknownFields(raw, allowed, "project role configuration");
    const expected = cleanExpectedVersion(raw["expectedConfigVersion"], true);
    const templateId = cleanRequiredText(raw["templateId"], "templateId", 128);
    const template = this.getTemplate(templateId);
    const rawTemplateVersion = raw["templateVersion"];
    const templateVersion = rawTemplateVersion === undefined ? template.configVersion : rawTemplateVersion;
    if (typeof templateVersion !== "number" || !Number.isSafeInteger(templateVersion) || templateVersion !== template.configVersion) {
      throw new RoleConfigError(409, "template_version_mismatch", "所选模板版本已变化，请重新载入并确认模板。", {
        expectedTemplateVersion: templateVersion, currentTemplateVersion: template.configVersion,
      });
    }
    this.validateRolesOrThrow(template.roles);
    const existingBinding = this.store.getProjectBinding(projectId);
    const repairMode = existingBinding !== null && existingBinding.templateId === templateId;
    const previousOverrides = existingBinding !== null && existingBinding.templateId === templateId ? existingBinding.roleOverrides : {};
    const beforeRoles: Record<AgentRole, RoleConfig> = { ...template.roles };
    for (const role of ROLE_CONFIG_ROLES) {
      const previous = previousOverrides[role];
      if (previous !== undefined) beforeRoles[role] = this.mergeRolePatch(template.roles[role], previous);
    }
    const overridesRaw = raw["roleOverrides"] ?? {};
    if (!isRecord(overridesRaw)) throw new RoleConfigError(400, "validation_error", "roleOverrides 必须是对象。");
    for (const key of Object.keys(overridesRaw)) if (!isAgentRole(key)) throw new RoleConfigError(400, "validation_error", `roleOverrides 含未知角色：${key}。`);
    const roleOverrides: Partial<Record<AgentRole, RoleConfigPatch>> = {};
    const effectiveRoles: Record<AgentRole, RoleConfig> = { ...template.roles };
    for (const role of ROLE_CONFIG_ROLES) {
      const overrideRaw = overridesRaw[role];
      if (overrideRaw === undefined) continue;
      if (!isRecord(overrideRaw)) throw new RoleConfigError(400, "validation_error", `${role} 覆盖配置必须是对象。`);
      const previous = previousOverrides[role];
      const unchanged = previous !== undefined && canonicalJson(previous) === canonicalJson(overrideRaw);
      const patch = unchanged ? previous : this.cleanRolePatch(role, overrideRaw, template.roles[role]);
      if (Object.keys(patch).length > 0) roleOverrides[role] = patch;
      effectiveRoles[role] = this.mergeRolePatch(template.roles[role], patch);
    }
    if (repairMode) {
      const changedRoles = new Set<AgentRole>();
      for (const role of ROLE_CONFIG_ROLES) {
        if (canonicalJson(previousOverrides[role] ?? null) !== canonicalJson(roleOverrides[role] ?? null)) changedRoles.add(role);
      }
      const errors = this.repairValidationErrors(beforeRoles, effectiveRoles, changedRoles);
      if (errors.length > 0) {
        throw new RoleConfigError(400, "invalid_role_configuration", "项目覆盖修复未通过权限、连接或隔离检查；已有其他过期覆盖会保留，等待逐项确认。", { errors });
      }
    } else {
      this.validateRolesOrThrow(effectiveRoles);
    }
    const binding: ProjectRoleBinding = {
      projectId, configVersion: 1, templateId, templateVersion,
      roleOverrides, updatedAt: this.now().toISOString(),
    };
    return this.store.saveProjectBinding(binding, expected);
  }

  private cleanSingleOverrides(raw: unknown, baseRoles: Readonly<Record<AgentRole, RoleConfig>>): Partial<Record<AgentRole, RoleConfigPatch>> {
    if (raw === undefined) return {};
    if (!isRecord(raw)) throw new RoleConfigError(400, "validation_error", "overrides 必须是对象。");
    for (const key of Object.keys(raw)) if (!isAgentRole(key)) throw new RoleConfigError(400, "validation_error", `overrides 含未知角色：${key}。`);
    const result: Partial<Record<AgentRole, RoleConfigPatch>> = {};
    for (const role of ROLE_CONFIG_ROLES) {
      const overrideRaw = raw[role];
      if (overrideRaw === undefined) continue;
      if (!isRecord(overrideRaw)) throw new RoleConfigError(400, "validation_error", `${role} 单次覆盖必须是对象。`);
      const patch = this.cleanRolePatch(role, overrideRaw, baseRoles[role]);
      if (Object.keys(patch).length > 0) result[role] = patch;
    }
    return result;
  }

  private factForRole(role: AgentRole, config: RoleConfig, connection: ConnectionConfigRecord | null): OfflineModelVerificationFact {
    if (connection === null) return defaultVerificationFact(role, `${role}: 连接引用缺失，实际模型未核验。`);
    return this.evaluateInjectedFact(role, config, connection, this.verificationFacts({ role, config, connection }));
  }

  private sessionEvidenceStatus(
    fact: OfflineModelVerificationFact,
    config: RoleConfig,
    connection: ConnectionConfigRecord | null,
  ): "valid" | "missing_connection" | "role_connection_stale" | "invalid_source" | "missing_run_id" | "connection_mismatch" {
    if (connection === null) return "missing_connection";
    if (config.connectionVersion !== connection.configVersion) return "role_connection_stale";
    if (fact.executionMode !== "real_cli" || fact.isAi !== true) return "invalid_source";
    if (typeof fact.runId !== "string" || fact.runId.trim().length === 0) return "missing_run_id";
    if (fact.connectionId !== connection.id || fact.connectionVersion !== config.connectionVersion || fact.provider !== connection.provider) {
      return "connection_mismatch";
    }
    return "valid";
  }

  private evaluateInjectedFact(
    role: AgentRole,
    config: RoleConfig,
    connection: ConnectionConfigRecord,
    fact: OfflineModelVerificationFact,
  ): OfflineModelVerificationFact {
    const runId = typeof fact.runId === "string" && fact.runId.trim().length > 0 ? fact.runId.trim() : null;
    const normalizedBase: OfflineModelVerificationFact = {
      ...fact,
      returnedModel: fact.returnedModel,
      verifiedUpstreamModel: fact.verifiedUpstreamModel,
      canonicalModelFamily: fact.verificationStatus === "verified" ? fact.canonicalModelFamily ?? null : null,
      runId,
      connectionId: fact.connectionId ?? null,
      connectionVersion: fact.connectionVersion ?? null,
      provider: fact.provider ?? null,
      upstreamRequestId: fact.upstreamRequestId ?? null,
    };
    if (fact.verificationStatus !== "verified") return normalizedBase;
    const downgrade = (status: OfflineModelVerificationFact["verificationStatus"], reason: string): OfflineModelVerificationFact => ({
      ...normalizedBase, verificationStatus: status, verifiedUpstreamModel: null, canonicalModelFamily: null, runId: null, verificationReason: reason,
    });
    if (fact.executionMode !== "real_cli" || fact.isAi !== true) {
      return downgrade("legacy_unverified", `${role}: 核验事实缺少明确的 real_cli 与 AI 真实执行来源，不能按 verified 接受。`);
    }
    if (config.connectionVersion !== connection.configVersion) {
      return downgrade("legacy_unverified", `${role}: 角色固定连接版本 v${config.connectionVersion} 与当前连接 v${connection.configVersion} 不一致，过期引用不能核验实际模型。`);
    }
    if (
      fact.connectionId !== connection.id || fact.connectionVersion !== config.connectionVersion ||
      fact.connectionVersion !== connection.configVersion || fact.provider !== connection.provider
    ) {
      return downgrade("alias_mismatch", `${role}: 注入的核验事实与角色固定连接版本、当前连接版本、连接 ID 或 provider 不匹配。`);
    }
    const profile = this.buildRoleExecutionProfile(role, config, connection).profile;
    if (profile === null) return downgrade("legacy_unverified", `${role}: 当前角色执行配置不完整，不能接受 verified 事实。`);
    const requestId = typeof fact.upstreamRequestId === "string" && fact.upstreamRequestId.trim().length > 0 ? fact.upstreamRequestId.trim() : null;
    const upstreamAttestation = connection.viaGateway && requestId !== null && fact.verifiedUpstreamModel !== null
      ? { verifiedUpstreamModel: fact.verifiedUpstreamModel, requestId } : null;
    if (connection.viaGateway && upstreamAttestation === null) {
      return downgrade("unverified_gateway_echo", `${role}: 网关连接缺少匹配当前请求的可信 upstream attestation 与 requestId，回显不构成核验证据。`);
    }
    const evaluationProfile: ExecutionProfile = {
      ...profile,
      connection: { ...profile.connection, trustsUpstreamModelHeader: upstreamAttestation !== null },
    };
    const evaluated = evaluateModelVerification(evaluationProfile, fact.returnedModel, upstreamAttestation, fact.executionMode);
    if (evaluated.verificationStatus !== "verified") {
      return {
        ...normalizedBase,
        verificationStatus: evaluated.verificationStatus,
        returnedModel: evaluated.returnedModel,
        verifiedUpstreamModel: null,
        canonicalModelFamily: null,
        verificationReason: evaluated.verificationReason,
      };
    }
    const verifiedUpstream = evaluated.verifiedUpstreamModel;
    if (fact.verifiedUpstreamModel !== null && (
      verifiedUpstream === null ||
      (!isSameModelOrVersionSnapshot(verifiedUpstream, fact.verifiedUpstreamModel) && !isSameModelOrVersionSnapshot(fact.verifiedUpstreamModel, verifiedUpstream))
    )) {
      return downgrade("alias_mismatch", `${role}: 回传后的实际模型与注入的 verifiedUpstreamModel 不一致。`);
    }
    const canonicalFamily = verifiedUpstream === null ? null : detectCanonicalModelFamily(verifiedUpstream);
    if (fact.canonicalModelFamily !== undefined && fact.canonicalModelFamily !== null && canonicalFamily !== null && fact.canonicalModelFamily.toLowerCase() !== canonicalFamily) {
      return downgrade("alias_mismatch", `${role}: 注入的规范模型家族与实际模型推导结果不一致。`);
    }
    return {
      ...normalizedBase,
      verificationStatus: "verified",
      returnedModel: evaluated.returnedModel,
      verifiedUpstreamModel: verifiedUpstream,
      canonicalModelFamily: canonicalFamily,
      verificationReason: evaluated.verificationReason,
    };
  }

  private participantForRole(
    role: AgentRole,
    resolved: ResolvedRoleConfig,
    fact: OfflineModelVerificationFact,
    connection: ConnectionConfigRecord | null,
  ): RoleParticipantSummary {
    const modelVerified = resolved.display.modelVerified;
    const executionMode = fact.executionMode ?? "legacy_unverified";
    const isAi = fact.isAi === true;
    const usage = {
      cliLaunchCount: 0, conversationTurns: null, apiRequestCount: null, inputTokens: null, outputTokens: null,
      cacheReadInputTokens: null, cacheCreationInputTokens: null, totalTokens: null, source: "not_applicable" as const,
    };
    const billingMode = resolved.display.billingMode;
    const cost = {
      totalUsd: null, currency: "USD" as const, source: "not_applicable" as const,
      ...(billingMode !== null ? { billingMode } : {}), budgetCapUsd: null, hardCapEnforced: false,
    };
    return {
      role,
      runId: this.sessionEvidenceStatus(fact, resolved.config, connection) === "valid" && typeof fact.runId === "string" ? fact.runId.trim() : "",
      adapterName: resolved.config.toolKind,
      cliVersion: null,
      executionMode,
      isAi,
      connectionName: connection?.name ?? null,
      connectionProvider: connection?.provider ?? null,
      ...(connection !== null ? { authType: connection.authType } : {}),
      ...(billingMode !== null ? { billingMode } : {}),
      model: {
        requestedModel: resolved.config.requestedModel,
        returnedModel: fact.returnedModel,
        verifiedUpstreamModel: modelVerified ? fact.verifiedUpstreamModel : null,
        expectedModelFamily: resolved.config.expectedModelFamily,
        verificationStatus: fact.verificationStatus,
        verificationReason: fact.verificationReason,
      },
      canonicalModelFamily: resolved.display.actualModelFamily,
      usage, cost, durationMs: 0,
    };
  }

  resolve(request: unknown): RoleConfigurationResolution {
    if (!isRecord(request)) throw new RoleConfigError(400, "validation_error", "配置解析请求必须是对象。");
    const requestRecord: Record<string, unknown> = request;
    const allowed = new Set(["templateId", "projectId", "independencePolicy", "overrides"]);
    rejectSensitiveOrUnknownFields(requestRecord, allowed, "configuration resolution");
    const projectId = requestRecord["projectId"];
    const requestedTemplateId = requestRecord["templateId"];
    const requestedPolicy = requestRecord["independencePolicy"];
    let project: ProjectConfigurationContext | null = null;
    let binding: ProjectRoleBinding | null = null;
    let template: RoleTemplateRecord;
    if (projectId !== undefined) {
      if (typeof projectId !== "string" || projectId.length === 0) throw new RoleConfigError(400, "validation_error", "projectId 无效。");
      project = this.getProject(projectId);
      if (project === null) throw new RoleConfigError(404, "project_not_found", "项目档案不存在。");
      binding = this.store.getProjectBinding(projectId);
      if (binding === null) throw new RoleConfigError(409, "project_template_unbound", "项目尚未绑定角色模板。");
      if (requestedTemplateId !== undefined && requestedTemplateId !== binding.templateId) {
        throw new RoleConfigError(409, "project_template_mismatch", "请求模板与项目当前绑定模板不一致。");
      }
      template = this.getTemplate(binding.templateId);
      if (binding.templateVersion !== template.configVersion) {
        throw new RoleConfigError(409, "template_version_mismatch", "项目绑定的模板版本已失效，请重新绑定当前模板版本。", {
          templateId: template.id, boundTemplateVersion: binding.templateVersion, currentTemplateVersion: template.configVersion,
        });
      }
    } else {
      if (typeof requestedTemplateId !== "string" || requestedTemplateId.length === 0) {
        throw new RoleConfigError(400, "validation_error", "必须提供 templateId 或 projectId。");
      }
      template = this.getTemplate(requestedTemplateId);
    }

    let policy: IndependencePolicy = template.independencePolicy;
    if (requestedPolicy !== undefined) {
      if (!isIndependencePolicy(requestedPolicy)) throw new RoleConfigError(400, "validation_error", "independencePolicy 无效。");
      if (template.independencePolicy === "strict_cross_model" && requestedPolicy === "independent_session") {
        throw new RoleConfigError(403, "independence_policy_downgrade_forbidden", "单次覆盖不能把 strict_cross_model 降级为 independent_session。");
      }
      policy = requestedPolicy;
    }

    const roles: Record<AgentRole, RoleConfig> = { ...template.roles };
    const sources: Record<AgentRole, Record<RoleConfigField, ConfigurationSource>> = {
      designer: Object.fromEntries(FIELD_LABELS.map((field) => [field, "template"])) as Record<RoleConfigField, ConfigurationSource>,
      developer: Object.fromEntries(FIELD_LABELS.map((field) => [field, "template"])) as Record<RoleConfigField, ConfigurationSource>,
      tester: Object.fromEntries(FIELD_LABELS.map((field) => [field, "template"])) as Record<RoleConfigField, ConfigurationSource>,
      reviewer: Object.fromEntries(FIELD_LABELS.map((field) => [field, "template"])) as Record<RoleConfigField, ConfigurationSource>,
    };
    if (binding !== null) {
      for (const role of ROLE_CONFIG_ROLES) {
        const override = binding.roleOverrides[role];
        if (override === undefined) continue;
        roles[role] = this.mergeRolePatch(roles[role], override);
        for (const field of Object.keys(override) as RoleConfigField[]) {
          if (FIELD_LABELS.includes(field)) sources[role][field] = "project_override";
        }
      }
    }
    const singleOverrides = this.cleanSingleOverrides(requestRecord["overrides"], roles);
    for (const role of ROLE_CONFIG_ROLES) {
      const override = singleOverrides[role];
      if (override === undefined) continue;
      roles[role] = this.mergeRolePatch(roles[role], override);
      for (const field of Object.keys(override) as RoleConfigField[]) {
        if (FIELD_LABELS.includes(field)) sources[role][field] = "single_override";
      }
    }

    const validation = this.validateRoleSet(roles);
    const observeRole = (role: AgentRole) => {
      const connection = this.store.getConnection(roles[role].connectionId);
      const fact = this.factForRole(role, roles[role], connection);
      return { connection, fact, resolved: this.resolveRole(role, roles[role], sources[role], validation.errors[role], connection, fact) };
    };
    const designerObservation = observeRole("designer");
    const developerObservation = observeRole("developer");
    const testerObservation = observeRole("tester");
    const reviewerObservation = observeRole("reviewer");
    const resolvedRoles: Record<AgentRole, ResolvedRoleConfig> = {
      designer: designerObservation.resolved,
      developer: developerObservation.resolved,
      tester: testerObservation.resolved,
      reviewer: reviewerObservation.resolved,
    };
    const devConnection = developerObservation.connection;
    const revConnection = reviewerObservation.connection;
    const devFact = developerObservation.fact;
    const revFact = reviewerObservation.fact;
    const devParticipant = this.participantForRole("developer", resolvedRoles.developer, devFact, devConnection);
    const revParticipant = this.participantForRole("reviewer", resolvedRoles.reviewer, revFact, revConnection);
    const rawIndependenceReport = evaluateCrossModelIndependence(devParticipant, revParticipant, policy);
    const sessionHomeConflict = validation.sessionConflicts.length > 0;
    const independenceReport: CrossModelIndependenceReport = sessionHomeConflict ? {
      ...rawIndependenceReport,
      passed: false,
      differentSessions: false,
      effectiveLevel: "unverified",
      failureCode: "cross_model_unverified",
      reason: `会话目录配置冲突：${validation.sessionConflicts.join("；")}。冲突的会话目录不能视为独立会话或严格跨模型策略通过。`,
    } : rawIndependenceReport;
    const configuredDeveloperFamily = resolvedRoles.developer.display.configuredModelFamily;
    const configuredReviewerFamily = resolvedRoles.reviewer.display.configuredModelFamily;
    const configuredFamiliesDiffer = configuredDeveloperFamily !== null && configuredReviewerFamily !== null
      ? configuredDeveloperFamily !== configuredReviewerFamily : null;
    const developerSessionObserved = this.sessionEvidenceStatus(devFact, resolvedRoles.developer.config, devConnection) === "valid";
    const reviewerSessionObserved = this.sessionEvidenceStatus(revFact, resolvedRoles.reviewer.config, revConnection) === "valid";
    const sessionIdsObserved = developerSessionObserved && reviewerSessionObserved;
    const rawDifferentSessions = rawIndependenceReport.differentSessions;
    const hasAnyRawSessionId = (typeof devFact.runId === "string" && devFact.runId.trim().length > 0) ||
      (typeof revFact.runId === "string" && revFact.runId.trim().length > 0);
    const hasUnqualifiedSessionId = hasAnyRawSessionId && !sessionIdsObserved;
    const independence: IndependenceProjection = {
      report: independenceReport,
      configuredDeveloperModel: roles.developer.requestedModel,
      configuredReviewerModel: roles.reviewer.requestedModel,
      configuredDeveloperFamily,
      configuredReviewerFamily,
      configuredFamiliesDiffer,
      configurationPrecheck: {
        distinctRoleSlots: true,
        sessionHomeConflict,
        independentSessionConfigurationValid: !sessionHomeConflict,
        note: "仅检查角色槽位、隔离目录引用及目录环境变量名冲突，不代表真实会话已经创建。",
      },
      executionFacts: {
        observed: sessionIdsObserved,
        source: sessionIdsObserved && this.factsInjected ? "test_injected" : "not_executed",
        note: sessionIdsObserved
          ? (sessionHomeConflict
              ? (rawDifferentSessions
                  ? "已观察到不同会话标识（两个真实 AI CLI 会话，测试注入），但存在会话目录配置冲突；目录配置冲突继续阻断独立性策略。"
                  : "已观察到真实会话标识，但 Developer 与 Reviewer 使用了相同会话，且存在会话目录配置冲突。")
              : rawDifferentSessions
                ? (this.factsInjected
                    ? "观察到不同会话标识（两个真实 AI CLI 会话）；该事实来自测试注入，不等同于实际产品执行。"
                    : "已观察到不同会话标识（两个真实 AI CLI 会话）。")
                : "观察到真实 AI CLI 会话标识，但 Developer 与 Reviewer 使用了相同会话。")
          : hasUnqualifiedSessionId
            ? "存在 runId，但来源不是真实 AI CLI，或角色固定连接/事实连接归属不匹配，不能作为当前角色的真实独立会话证据。"
            : "尚未真实执行，没有真实会话标识；不会用模拟 runId 充当独立会话证据。",
      },
    };

    const tester = resolvedRoles.tester;
    const devActualFamily = resolvedRoles.developer.display.actualModelFamily;
    const testerActualFamily = tester.display.actualModelFamily;
    const testerSharesDeveloper = devActualFamily !== null && testerActualFamily !== null ? devActualFamily === testerActualFamily : null;
    const testerBinding = binding?.roleOverrides.tester;
    const testerConnection = tester.connection;
    const duplicateSession = validation.sessionConflicts.some((message) => message.includes("tester"));
    const testerFact = testerObservation.fact;
    const testerIndependence: TesterIndependenceProjection = {
      configuredModel: tester.config.requestedModel,
      configuredFamily: tester.display.configuredModelFamily,
      actualModel: tester.display.actualModel,
      actualFamily: testerActualFamily,
      verificationStatus: tester.display.verificationStatus,
      modelVerified: tester.display.modelVerified,
      sharesDeveloperVerifiedFamily: testerSharesDeveloper,
      separateSessionHome: !duplicateSession && testerConnection !== null,
      realSessionObserved: this.sessionEvidenceStatus(testerFact, tester.config, testerObservation.connection) === "valid",
      note: testerBinding === undefined
        ? "Tester 模型独立性单独展示，不替代 Developer/Reviewer 的交付独立性判定。"
        : "Tester 使用项目级覆盖，实际模型仍需独立运行证据核验。",
    };

    const structuralErrors = [
      ...ROLE_CONFIG_ROLES.flatMap((role) => validation.errors[role].map((message) => `${role}: ${message}`)),
      ...validation.sessionConflicts,
    ];
    const blockers = [...structuralErrors];
    if (!independenceReport.passed) {
      blockers.push(`independence.${independenceReport.failureCode ?? "cross_model_unverified"}: ${independenceReport.reason}`);
    }
    blockers.push("connectivity.unverified: 尚未执行真实连接探测，连接可用性未核验。");
    blockers.push("authorization.required: V03-A2 不授权真实执行，也不启动执行器。");
    const warnings: string[] = [];
    for (const role of ROLE_CONFIG_ROLES) {
      const display = resolvedRoles[role].display;
      if (!display.modelVerified) warnings.push(`${role}: 实际模型未核验（${display.verificationStatus}）。`);
    }
    if (configuredFamiliesDiffer === false && policy === "strict_cross_model") {
      warnings.push("请求模型配置家族相同；严格模式最终只接受可信实际模型证据，不会按请求名称放行。");
    }
    if (policy === "independent_session") {
      if (independenceReport.passed && independenceReport.effectiveLevel === "independent_session_only") {
        warnings.push("当前仅满足独立会话策略，未认证跨模型独立性。");
      } else if (!independenceReport.passed) {
        warnings.push(sessionHomeConflict
          ? "独立会话策略未通过：会话目录引用存在冲突。"
          : "独立会话策略尚未通过：缺少真实、不同会话的执行事实。");
      }
    }
    const configurationValid = structuralErrors.length === 0;
    const actualModelsVerified = ROLE_CONFIG_ROLES.every((role) => resolvedRoles[role].display.modelVerified);
    const strictPolicySatisfied = configurationValid && independenceReport.passed && independenceReport.effectiveLevel === "strict_cross_model_verified";
    const checks: ConfigurationChecks = {
      configurationValid,
      referencesCurrent: configurationValid,
      connectionProbePerformed: false,
      connectionAvailability: CONNECTION_VERIFICATION_UNVERIFIED,
      actualModelsVerified,
      strictPolicySatisfied,
      executionAuthorized: false,
      executable: false,
      canFreeze: configurationValid,
      blockers: [...new Set(blockers)],
      warnings: [...new Set(warnings)],
    };
    const resolutionWithoutDigest: Omit<RoleConfigurationResolution, "previewDigest"> = {
      schemaVersion: CONFIG_RESOLUTION_SCHEMA,
      resolvedAt: this.now().toISOString(),
      template: { id: template.id, name: template.name, configVersion: template.configVersion },
      project: project === null || binding === null ? null : { id: project.id, name: project.name, bindingVersion: binding.configVersion },
      independencePolicy: policy,
      roles: resolvedRoles,
      independence,
      testerIndependence,
      hardLimits: project === null ? null : { ...project.hardLimits },
      checks,
    };
    return { ...resolutionWithoutDigest, previewDigest: computePreviewDigest(resolutionWithoutDigest) };
  }

  private resolveRole(
    role: AgentRole,
    config: RoleConfig,
    sources: RoleConfigSources,
    roleErrors: readonly string[],
    connection: ConnectionConfigRecord | null,
    fact: OfflineModelVerificationFact,
  ): ResolvedRoleConfig {
    const actualModel = fact.verificationStatus === "verified" && fact.verifiedUpstreamModel !== null && fact.verifiedUpstreamModel.trim().length > 0
      ? fact.verifiedUpstreamModel.trim() : null;
    const factExecutionMode = fact.executionMode ?? "legacy_unverified";
    const factIsAi = fact.isAi === true;
    const modelVerified = fact.verificationStatus === "verified" && actualModel !== null && factExecutionMode === "real_cli" && factIsAi;
    const actualFamily = modelVerified ? (fact.canonicalModelFamily ?? detectCanonicalModelFamily(actualModel)) : null;
    const referenceStatus: EffectiveConnectionReference["referenceStatus"] = connection === null
      ? "missing" : connection.configVersion === config.connectionVersion ? "current" : "stale";
    const effectiveConnection: EffectiveConnectionReference | null = connection === null ? null : {
      id: connection.id, name: connection.name, provider: connection.provider, protocol: connection.protocol,
      authType: connection.authType, baseUrl: safeBaseUrlForDisplay(connection.baseUrl), baseUrlEnvVar: connection.baseUrlEnvVar,
      credentialEnvVar: connection.credentialEnvVar, sessionHomeEnvVar: connection.sessionHomeEnvVar,
      billingMode: connection.billingMode, viaGateway: connection.viaGateway, gatewayName: connection.gatewayName,
      declaredUpstream: connection.declaredUpstream, currentConfigVersion: connection.configVersion,
      pinnedConfigVersion: config.connectionVersion, referenceStatus,
    };
    const connectionName = connection?.name ?? null;
    const errors = [...roleErrors];
    if (connection === null) errors.push("引用的连接不存在。");
    else if (referenceStatus !== "current") errors.push(`连接引用 v${config.connectionVersion} 已过期，当前 v${connection.configVersion}。`);
    const baseUrlSafe = connection?.baseUrl === null || connection?.baseUrl === undefined || !("error" in inspectBaseUrlPolicy(connection.baseUrl));
    const reusableProfile = connection !== null && referenceStatus === "current" && baseUrlSafe
      ? this.buildRoleExecutionProfile(role, config, connection).profile : null;
    return {
      role,
      config,
      sources,
      connection: effectiveConnection,
      executionProfile: reusableProfile,
      validation: {
        configurationValid: errors.length === 0,
        permissionValid: errors.length === 0,
        errors: [...new Set(errors)],
      },
      display: {
        executionTool: config.toolKind,
        connectionName,
        requestedModel: config.requestedModel,
        expectedModelFamily: config.expectedModelFamily,
        configuredModelFamily: detectCanonicalModelFamily(config.requestedModel),
        actualModel: modelVerified ? actualModel : null,
        actualModelFamily: actualFamily,
        verificationStatus: fact.verificationStatus,
        verificationReason: fact.verificationReason,
        modelVerified,
        billingMode: connection === null ? null : resolveEffectiveBillingMode(toExecutionConnection(connection)),
        billingSource: connection === null ? "unavailable" : "connection_declared",
        connectionAvailability: CONNECTION_VERIFICATION_UNVERIFIED,
      },
    };
  }

  freezeSnapshot(request: unknown): ConfigurationSnapshotRecord {
    return this.store.transaction(() => this.freezeSnapshotInTransaction(request, (snapshot) => this.store.insertSnapshot(snapshot)));
  }

  /**
   * Validates and builds a snapshot while the caller already holds a SQLite
   * write transaction, then inserts it through the provided writer so the
   * snapshot and its owning task can commit atomically.
   */
  freezeSnapshotInTransaction(
    request: unknown,
    insert: (snapshot: ConfigurationSnapshotRecord) => void,
  ): ConfigurationSnapshotRecord {
    if (!isRecord(request)) throw new RoleConfigError(400, "validation_error", "快照冻结请求必须是对象。");
    const expectedPreviewDigest = request["expectedPreviewDigest"];
    if (typeof expectedPreviewDigest !== "string" || !/^[0-9a-f]{64}$/.test(expectedPreviewDigest)) {
      throw new RoleConfigError(400, "preview_digest_required", "冻结快照前必须先检查配置并提交服务端生成的 previewDigest。");
    }
    const resolveRequest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(request)) if (key !== "expectedPreviewDigest") resolveRequest[key] = value;
    const resolution = this.resolve(resolveRequest);
    if (!resolution.checks.canFreeze) {
      throw new RoleConfigError(409, "configuration_not_freezable", "配置存在失效引用或结构错误，不能冻结快照。", {
        blockers: resolution.checks.blockers,
      });
    }
    if (resolution.previewDigest !== expectedPreviewDigest) {
      throw new RoleConfigError(409, "preview_stale", "配置在预览后已发生变化，请重新检查配置后再冻结快照。", {
        expectedPreviewDigest, currentPreviewDigest: resolution.previewDigest,
      });
    }
    const createdAt = this.now().toISOString();
    const snapshotHash = computeSnapshotHash(CONFIG_SNAPSHOT_SCHEMA, resolution);
    const snapshot: ConfigurationSnapshotRecord = {
      id: `cfg-${randomUUID()}`, schemaVersion: CONFIG_SNAPSHOT_SCHEMA, createdAt, snapshotHash,
      immutable: true, containsCredentials: false, executionAuthorized: false, resolution,
    };
    insert(snapshot);
    return snapshot;
  }

  private validateSnapshotPayload(value: unknown, row: SnapshotPayloadRow): { readonly snapshot: ConfigurationSnapshotRecord | null; readonly reasons: readonly string[] } {
    if (!isRecord(value)) return { snapshot: null, reasons: ["snapshot_not_object"] };
    const reasons: string[] = [];
    for (const key of Object.keys(value)) {
      if (SNAPSHOT_TOP_LEVEL_FIELDS.has(key)) continue;
      reasons.push("unexpected_top_level_field");
      if (SENSITIVE_FIELD_PATTERN.test(key)) reasons.push("sensitive_top_level_field");
    }
    if (containsSensitiveSnapshotField(value)) reasons.push("sensitive_field_forbidden");
    if (value["schemaVersion"] !== CONFIG_SNAPSHOT_SCHEMA) reasons.push("schema_version_invalid");
    if (row.id.length === 0 || value["id"] !== row.id) reasons.push("sqlite_id_mismatch");
    if (typeof value["createdAt"] !== "string" || Number.isNaN(Date.parse(value["createdAt"]))) reasons.push("created_at_invalid");
    if (Number.isNaN(Date.parse(row.createdAt)) || value["createdAt"] !== row.createdAt) reasons.push("sqlite_created_at_mismatch");
    if (typeof value["snapshotHash"] !== "string" || !/^[0-9a-f]{64}$/.test(value["snapshotHash"])) reasons.push("snapshot_hash_invalid");
    if (!/^[0-9a-f]{64}$/.test(row.snapshotHash) || value["snapshotHash"] !== row.snapshotHash) reasons.push("sqlite_snapshot_hash_mismatch");
    if (value["immutable"] !== true) reasons.push("immutable_flag_invalid");
    if (value["containsCredentials"] !== false) reasons.push("credentials_flag_invalid");
    if (value["executionAuthorized"] !== false) reasons.push("authorization_flag_invalid");
    const resolution = value["resolution"];
    if (!isRecord(resolution)) {
      reasons.push("resolution_missing");
      return { snapshot: null, reasons: [...new Set(reasons)] };
    }
    for (const key of Object.keys(resolution)) {
      if (!RESOLUTION_TOP_LEVEL_FIELDS.has(key)) reasons.push("unexpected_resolution_field");
    }
    if (resolution["schemaVersion"] !== CONFIG_RESOLUTION_SCHEMA) reasons.push("resolution_schema_invalid");
    if (typeof resolution["previewDigest"] !== "string" || !/^[0-9a-f]{64}$/.test(resolution["previewDigest"]) || resolution["previewDigest"] !== computePreviewDigest(resolution)) {
      reasons.push("preview_digest_mismatch");
    }
    if (!isIndependencePolicy(resolution["independencePolicy"])) reasons.push("independence_policy_invalid");
    const template = resolution["template"];
    if (!isRecord(template) || typeof template["id"] !== "string" || typeof template["configVersion"] !== "number" || !Number.isSafeInteger(template["configVersion"])) reasons.push("template_reference_invalid");
    const roles = resolution["roles"];
    if (!isRecord(roles)) {
      reasons.push("roles_missing");
    } else {
      for (const role of ROLE_CONFIG_ROLES) {
        const roleValue = roles[role];
        if (!isRecord(roleValue) || !isRecord(roleValue["config"])) {
          reasons.push(`role_${role}_invalid`);
          continue;
        }
        const config = roleValue["config"];
        if (
          typeof config["toolKind"] !== "string" || typeof config["connectionId"] !== "string" ||
          typeof config["connectionVersion"] !== "number" || typeof config["requestedModel"] !== "string" ||
          typeof config["timeoutMs"] !== "number" || typeof config["maxLaunches"] !== "number" ||
          !Array.isArray(config["allowedTools"])
        ) reasons.push(`role_${role}_config_invalid`);
        const connection = roleValue["connection"];
        if (connection !== null) {
          if (!isRecord(connection)) reasons.push(`role_${role}_connection_invalid`);
          else if (typeof connection["baseUrl"] === "string" && "error" in inspectBaseUrlPolicy(connection["baseUrl"])) reasons.push(`role_${role}_unsafe_base_url`);
        }
        const profile = roleValue["executionProfile"];
        if (profile !== null) {
          const profileConnection = isRecord(profile) ? profile["connection"] : null;
          if (!isRecord(profileConnection) || (typeof profileConnection["baseUrl"] === "string" && "error" in inspectBaseUrlPolicy(profileConnection["baseUrl"]))) {
            reasons.push(`role_${role}_execution_profile_invalid`);
          }
        }
      }
    }
    const checks = resolution["checks"];
    if (!isRecord(checks) || typeof checks["configurationValid"] !== "boolean" || typeof checks["canFreeze"] !== "boolean" || typeof checks["strictPolicySatisfied"] !== "boolean") {
      reasons.push("checks_invalid");
    }
    if (typeof value["snapshotHash"] === "string" && value["snapshotHash"] !== computeSnapshotHash(String(value["schemaVersion"]), resolution)) {
      reasons.push("snapshot_hash_mismatch");
    }
    const uniqueReasons = [...new Set(reasons)];
    return { snapshot: uniqueReasons.length === 0 ? value as unknown as ConfigurationSnapshotRecord : null, reasons: uniqueReasons };
  }

  private readSnapshotRow(row: SnapshotPayloadRow): ConfigurationSnapshotRecord {
    let parsed: unknown;
    try { parsed = JSON.parse(row.payloadJson); } catch {
      throw new RoleConfigError(409, "snapshot_integrity_failed", "配置快照完整性校验失败，已阻断读取；原始 SQLite 记录未被删除或改写。", {
        snapshotId: row.id, reasons: ["invalid_json"], dataIntegrityOnly: true, trustedOriginVerified: false,
      });
    }
    const checked = this.validateSnapshotPayload(parsed, row);
    if (checked.snapshot === null) {
      throw new RoleConfigError(409, "snapshot_integrity_failed", "配置快照完整性校验失败，已阻断读取；原始 SQLite 记录未被删除或改写。", {
        snapshotId: row.id, reasons: checked.reasons, dataIntegrityOnly: true, trustedOriginVerified: false,
      });
    }
    return checked.snapshot;
  }

  getSnapshot(id: string): ConfigurationSnapshotRecord {
    const row = this.store.getSnapshotPayload(id);
    if (row === null) throw new RoleConfigError(404, "snapshot_not_found", "配置快照不存在。");
    return this.readSnapshotRow(row);
  }

  /**
   * Removes a snapshot created by the current request before its owning task was
   * committed. Application callers never mutate snapshots that a task references.
   */
  discardUncommittedSnapshot(id: string): boolean {
    return this.store.deleteSnapshot(id);
  }

  listSnapshotsDetailed(): { readonly snapshots: readonly ConfigurationSnapshotSummary[]; readonly invalidSnapshots: readonly SnapshotIntegrityIssue[] } {
    const snapshots: ConfigurationSnapshotSummary[] = [];
    const invalidSnapshots: SnapshotIntegrityIssue[] = [];
    for (const row of this.store.listSnapshotPayloads()) {
      try {
        const snapshot = this.readSnapshotRow(row);
        snapshots.push({
          id: snapshot.id, createdAt: snapshot.createdAt, snapshotHash: snapshot.snapshotHash,
          templateId: snapshot.resolution.template.id, templateVersion: snapshot.resolution.template.configVersion,
          projectId: snapshot.resolution.project?.id ?? null,
          independencePolicy: snapshot.resolution.independencePolicy,
          configurationValid: snapshot.resolution.checks.configurationValid,
          strictPolicySatisfied: snapshot.resolution.checks.strictPolicySatisfied,
        });
      } catch (error: unknown) {
        if (error instanceof RoleConfigError && error.code === "snapshot_integrity_failed") {
          const reasons = error.details?.["reasons"];
          invalidSnapshots.push({ snapshotId: row.id, reasons: Array.isArray(reasons) ? reasons.filter((item): item is string => typeof item === "string") : ["integrity_failed"] });
        } else {
          throw error;
        }
      }
    }
    return { snapshots, invalidSnapshots };
  }

  listSnapshots(): readonly ConfigurationSnapshotSummary[] {
    return this.listSnapshotsDetailed().snapshots;
  }

  rolePolicies(): readonly RolePolicyView[] {
    return ROLE_CONFIG_ROLES.map((role) => {
      const spec = getRolePermissionSpec(role);
      return {
        role, writeScope: spec.writeScope, description: spec.description,
        allowedPermissionModes: spec.allowedPermissionModes, defaultPermissionMode: spec.defaultPermissionMode,
        allowedTools: [...spec.allowedTools], defaultAllowedTools: spec.defaultAllowedTools,
        allowsWorkspaceModification: spec.allowsWorkspaceModification,
        dedicatedV02Only: role === "tester",
      };
    });
  }

  bundle() {
    const snapshotState = this.listSnapshotsDetailed();
    return {
      connections: this.listConnections(),
      templates: this.listTemplates(),
      projectBindings: this.listProjectBindings(),
      snapshots: snapshotState.snapshots,
      invalidSnapshots: snapshotState.invalidSnapshots,
      rolePolicies: this.rolePolicies(),
      projects: this.listProjects(),
      enums: {
        connectionProviders: CONNECTION_PROVIDERS,
        connectionProtocols: CONNECTION_PROTOCOLS,
        connectionAuthTypes: CONNECTION_AUTH_TYPES,
        billingModes: BILLING_MODES,
        tools: ["codex_cli", "claude_code_cli", "mock"] as const,
        independencePolicies: INDEPENDENCE_POLICIES,
        roles: ROLE_CONFIG_ROLES,
      },
      verification: {
        realConnectionProbeAvailable: false,
        actualModelFactsInjected: this.factsInjected,
      },
    };
  }
}
