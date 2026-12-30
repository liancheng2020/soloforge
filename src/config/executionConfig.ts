import { CONNECTION_AUTH_TYPES, type ConnectionAuthType } from "../../shared/contracts/configuration.js";
export { CONNECTION_AUTH_TYPES, type ConnectionAuthType } from "../../shared/contracts/configuration.js";
import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getRolePermissionSpec, isReadOnlyRole } from "../roles/rolePermissions.js";
import {
  isAgentRole,
  isBillingMode,
  isIsolationEffectiveMode,
  isRecord,
  isRunSource,
  type AdapterName,
  type AgentRole,
  type BillingMode,
  type IsolationEffectiveMode,
} from "../types.js";

export const CONNECTION_PROVIDERS = [
  "mock",
  "gemini_via_compatible_gateway",
  "anthropic_compatible",
  "openai_direct",
  "openai_via_compatible_gateway",
  "deepseek_official",
] as const;
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];

export const CONNECTION_PROTOCOLS = [
  "mock",
  "anthropic_messages_compatible",
  "openai_responses_compatible",
] as const;
export type ConnectionProtocol = (typeof CONNECTION_PROTOCOLS)[number];

export const SAFE_PERMISSION_MODES = ["acceptEdits", "dontAsk", "plan"] as const;
export type SafePermissionMode = (typeof SAFE_PERMISSION_MODES)[number];

export const TRUSTED_CLAUDE_CLI_NAME = "claude";
export const TRUSTED_CODEX_CLI_NAME = "codex";

export const FIXED_FIXTURE_ALLOWED_TOOLS: ReadonlySet<string> = new Set(["Read", "Edit"]);
export const REVIEWER_READ_ONLY_ALLOWED_TOOLS: ReadonlySet<string> = new Set(["Read"]);

export const FORBIDDEN_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "PowerShell",
  "WebFetch",
  "WebSearch",
  "Write",
  "NotebookEdit",
]);

export const DEFAULT_ALLOWED_TOOLS: readonly string[] = ["Read", "Edit"] as const;
export const DEFAULT_DISALLOWED_TOOLS: readonly string[] = [
  "Bash",
  "PowerShell",
  "WebFetch",
  "WebSearch",
  "Write",
  "NotebookEdit",
] as const;
export const DEFAULT_REVIEWER_ALLOWED_TOOLS: readonly string[] = ["Read"] as const;
export const DEFAULT_REVIEWER_DISALLOWED_TOOLS: readonly string[] = [
  "Edit",
  "Write",
  "Bash",
  "PowerShell",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
] as const;

export const DEFAULT_CLAUDE_CODE_MIN_VERSION = "2.0.0";
export const TRUSTED_CLAUDE_BASENAME_PATTERN = /^(?:claude(?:\.exe|\.cmd)?|cli\.m?js)$/i;
export const DEFAULT_CODEX_CLI_MIN_VERSION = "0.100.0";
export const TRUSTED_CODEX_BASENAME_PATTERN = /^(?:codex(?:\.exe|\.cmd|\.m?js)?)$/i;

const SHORT_MODEL_ALIAS_SET: ReadonlySet<string> = new Set([
  "pro",
  "flash",
  "sonnet",
  "opus",
  "haiku",
  "fable",
  "mini",
  "lite",
  "nano",
  "fast",
  "default",
  "latest",
  "auto",
]);

export function isShortModelAlias(modelName: string): boolean {
  const normalized = modelName.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  if (SHORT_MODEL_ALIAS_SET.has(normalized)) {
    return true;
  }
  // Single-token identifier without separators or version digits (e.g. "gemini", "claude", "smart").
  return !/[-_./:@\d]/.test(normalized);
}

export interface CliToolConfig {
  readonly kind: AdapterName;
  readonly executable: string;
  readonly minVersion: string | null;
  /**
   * Optional user-explicitly-approved absolute path to a trusted CLI binary.
   * Still validated at runtime against temp/workspace/project directories and file permissions.
   */
  readonly approvedExecutablePath?: string | null;
}

export interface CustomResponsesProviderConfig {
  readonly id: string;
  readonly displayName: string;
  readonly wireApi: "responses";
  readonly envKey: string;
  readonly requiresOpenAiAuth: false;
}

export interface ConnectionConfig {
  readonly name: string;
  readonly provider: ConnectionProvider;
  readonly protocol: ConnectionProtocol;
  readonly baseUrl: string | null;
  /**
   * Optional environment variable name holding the gateway/API base URL
   * (e.g. "ANTHROPIC_BASE_URL"), avoiding hardcoded private gateway URLs in config files.
   */
  readonly baseUrlEnvVar?: string | null;
  readonly authType: ConnectionAuthType;
  readonly credentialEnvVar: string | null;
  /**
   * Environment variable name holding the path to a user-authorized, isolated
   * CLI session/auth home directory (e.g. "SOLOFORGE_CODEX_DESIGNER_HOME").
   * Required when authType === "account_session_home_env"; never points to ~/.codex.
   */
  readonly sessionHomeEnvVar?: string | null;
  /**
   * Optional custom Responses API provider configuration for non-OpenAI official APIs
   * (e.g. DeepSeek official Responses API with envKey="DEEPSEEK_API_KEY").
   */
  readonly providerConfig?: CustomResponsesProviderConfig | null;
  /**
   * Explicit billing classification distinguishing membership subscription quota
   * from pay-as-you-go API billing and third-party gateway billing.
   */
  readonly billingMode?: BillingMode;
  readonly viaGateway: boolean;
  readonly gatewayName: string | null;
  readonly declaredUpstream: string | null;
  readonly trustsUpstreamModelHeader: boolean;
}

export interface ModelConfig {
  readonly requestedModel: string;
  readonly expectedModelFamily: string | null;
  readonly strictModelVerification: boolean;
  /**
   * Optional explicit concrete model ID that a short alias is expected to resolve to
   * (e.g. requestedModel="pro" -> trustedAliasTarget="gemini-2.5-pro").
   */
  readonly trustedAliasTarget?: string | null;
}

export interface ExecutionPolicy {
  readonly allowRealExecution: boolean;
  readonly allowSendRepoContent: boolean;
  readonly workspaceMode: "disposable_temp_fixture";
  readonly permissionMode: SafePermissionMode;
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly isolationMode: IsolationEffectiveMode;
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly confirmExitTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxBudgetUsd: number | null;
  readonly maxCliLaunches: number;
}

export interface ExecutionProfile {
  readonly role: AgentRole;
  readonly tool: CliToolConfig;
  readonly connection: ConnectionConfig;
  readonly model: ModelConfig;
  readonly policy: ExecutionPolicy;
}

export const MIN_RUNTIME_CREDENTIAL_LENGTH = 4;

export interface CredentialPresenceCheck {
  readonly required: boolean;
  readonly envVarName: string | null;
  readonly present: boolean;
  readonly valid?: boolean;
  readonly reason?: string | null;
}

export interface EndpointPresenceCheck {
  readonly required: boolean;
  readonly source: "literal" | "env" | "none";
  readonly envVarName: string | null;
  readonly present: boolean;
  readonly validUrl: boolean;
  readonly sanitizedDisplay: string | null;
}

export interface SessionHomePresenceCheck {
  readonly required: boolean;
  readonly envVarName: string | null;
  readonly present: boolean;
  readonly valid: boolean;
  readonly resolvedRealPath: string | null;
  readonly reason: string | null;
}

export interface ProfileValidationResult {
  readonly valid: boolean;
  readonly profile: ExecutionProfile | null;
  readonly errors: readonly string[];
}

const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,127}$/;
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SAFE_DISPLAY_NAME_PATTERN = /^[A-Za-z0-9 ._\-()/]{1,64}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string");
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function validateExecutionProfile(raw: unknown): ProfileValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, profile: null, errors: ["Execution profile must be a JSON object."] };
  }

  const rawRole = raw["role"];
  const rawTool = raw["tool"];
  const rawConnection = raw["connection"];
  const rawModel = raw["model"];
  const rawPolicy = raw["policy"];

  const role: AgentRole = isAgentRole(rawRole) ? rawRole : "developer";
  if (!isAgentRole(rawRole)) {
    errors.push("Invalid role. Expected one of: developer, designer, tester, reviewer.");
  }

  // 1. Tool validation
  let toolKind: AdapterName = "mock";
  let executable = "claude";
  let minVersion: string | null = null;
  let approvedExecutablePath: string | null = null;
  if (!isRecord(rawTool)) {
    errors.push("Missing tool configuration object.");
  } else {
    const kind = rawTool["kind"];
    if (!isRunSource(kind)) {
      errors.push("Invalid tool.kind. Expected 'mock', 'claude_code_cli', or 'codex_cli'.");
    } else {
      toolKind = kind;
    }
    const rawExec = rawTool["executable"];
    if (rawExec === undefined || rawExec === null) {
      executable =
        toolKind === "claude_code_cli"
          ? TRUSTED_CLAUDE_CLI_NAME
          : toolKind === "codex_cli"
            ? TRUSTED_CODEX_CLI_NAME
            : process.execPath;
    } else if (!isNonEmptyString(rawExec) || rawExec.includes("\0")) {
      errors.push("tool.executable must be a non-empty trusted CLI name.");
    } else {
      const trimmedExec = rawExec.trim();
      if (toolKind === "claude_code_cli") {
        if (trimmedExec !== TRUSTED_CLAUDE_CLI_NAME) {
          errors.push(
            `tool.executable for claude_code_cli must be the trusted command name "${TRUSTED_CLAUDE_CLI_NAME}" (arbitrary paths or executables are prohibited in configuration; use tool.approvedExecutablePath for an explicitly approved binary path, or internal test hooks for Fake CLI).`,
          );
        } else {
          executable = trimmedExec;
        }
      } else if (toolKind === "codex_cli") {
        if (trimmedExec !== TRUSTED_CODEX_CLI_NAME) {
          errors.push(
            `tool.executable for codex_cli must be the trusted command name "${TRUSTED_CODEX_CLI_NAME}" (arbitrary paths or executables are prohibited in configuration; use tool.approvedExecutablePath for an explicitly approved binary path, or internal test hooks for Fake CLI).`,
          );
        } else {
          executable = trimmedExec;
        }
      } else if (trimmedExec !== "node" && trimmedExec !== process.execPath) {
        errors.push("tool.executable for mock adapter must be 'node' or the current Node.js runtime.");
      } else {
        executable = process.execPath;
      }
    }
    const rawMinVer = rawTool["minVersion"];
    if (rawMinVer === undefined || rawMinVer === null) {
      minVersion =
        toolKind === "claude_code_cli"
          ? DEFAULT_CLAUDE_CODE_MIN_VERSION
          : toolKind === "codex_cli"
            ? DEFAULT_CODEX_CLI_MIN_VERSION
            : null;
    } else if (typeof rawMinVer !== "string" || !SEMVER_PATTERN.test(rawMinVer)) {
      errors.push("tool.minVersion must be a semver string like '2.0.0' or null.");
    } else {
      minVersion = rawMinVer;
    }
    const rawApprovedPath = rawTool["approvedExecutablePath"];
    if (rawApprovedPath !== undefined && rawApprovedPath !== null) {
      if (toolKind !== "claude_code_cli" && toolKind !== "codex_cli") {
        errors.push("tool.approvedExecutablePath is only supported for claude_code_cli or codex_cli.");
      } else if (!isNonEmptyString(rawApprovedPath) || rawApprovedPath.includes("\0")) {
        errors.push("tool.approvedExecutablePath must be a non-empty absolute path or null.");
      } else {
        const trimmedApproved = rawApprovedPath.trim();
        const segments = trimmedApproved.split(/[\\/]+/);
        const expectedPattern =
          toolKind === "codex_cli" ? TRUSTED_CODEX_BASENAME_PATTERN : TRUSTED_CLAUDE_BASENAME_PATTERN;
        if (!path.isAbsolute(trimmedApproved) || segments.includes("..")) {
          errors.push(
            "tool.approvedExecutablePath must be a clean absolute path without '..' traversal segments.",
          );
        } else if (!expectedPattern.test(path.basename(trimmedApproved))) {
          errors.push(
            toolKind === "codex_cli"
              ? "tool.approvedExecutablePath must point to a recognized Codex CLI executable name (codex / codex.exe / codex.js)."
              : "tool.approvedExecutablePath must point to a recognized Claude Code CLI executable name (claude / claude.exe / cli.js).",
          );
        } else {
          approvedExecutablePath = trimmedApproved;
        }
      }
    }
  }

  // 2. Connection validation
  let connName = "";
  let provider: ConnectionProvider = "mock";
  let protocol: ConnectionProtocol = "mock";
  let baseUrl: string | null = null;
  let baseUrlEnvVar: string | null = null;
  let authType: ConnectionAuthType = "none";
  let credentialEnvVar: string | null = null;
  let sessionHomeEnvVar: string | null = null;
  let providerConfig: CustomResponsesProviderConfig | null = null;
  let billingMode: BillingMode | undefined;
  let viaGateway = false;
  let gatewayName: string | null = null;
  let declaredUpstream: string | null = null;
  let trustsUpstreamModelHeader = false;

  if (!isRecord(rawConnection)) {
    errors.push("Missing connection configuration object.");
  } else {
    if (!isNonEmptyString(rawConnection["name"])) {
      errors.push("connection.name must be a non-empty string.");
    } else {
      connName = rawConnection["name"].trim();
    }
    const rawProvider = rawConnection["provider"];
    if (
      typeof rawProvider !== "string" ||
      !(CONNECTION_PROVIDERS as readonly string[]).includes(rawProvider)
    ) {
      errors.push(`Invalid connection.provider. Allowed: ${CONNECTION_PROVIDERS.join(", ")}.`);
    } else {
      provider = rawProvider as ConnectionProvider;
    }
    const rawProtocol = rawConnection["protocol"];
    if (
      typeof rawProtocol !== "string" ||
      !(CONNECTION_PROTOCOLS as readonly string[]).includes(rawProtocol)
    ) {
      errors.push(`Invalid connection.protocol. Allowed: ${CONNECTION_PROTOCOLS.join(", ")}.`);
    } else {
      protocol = rawProtocol as ConnectionProtocol;
    }
    const rawBaseUrl = rawConnection["baseUrl"];
    if (rawBaseUrl !== undefined && rawBaseUrl !== null) {
      if (typeof rawBaseUrl !== "string" || !isSafeHttpUrl(rawBaseUrl.trim())) {
        errors.push("connection.baseUrl must be a valid http:// or https:// URL when provided.");
      } else {
        baseUrl = rawBaseUrl.trim();
      }
    }
    const rawBaseUrlEnvVar = rawConnection["baseUrlEnvVar"];
    if (rawBaseUrlEnvVar !== undefined && rawBaseUrlEnvVar !== null) {
      if (typeof rawBaseUrlEnvVar !== "string" || !ENV_VAR_NAME_PATTERN.test(rawBaseUrlEnvVar)) {
        errors.push(
          "connection.baseUrlEnvVar must be an uppercase environment variable name (e.g. ANTHROPIC_BASE_URL), never a literal URL.",
        );
      } else {
        baseUrlEnvVar = rawBaseUrlEnvVar;
      }
    }
    if (baseUrl !== null && baseUrlEnvVar !== null) {
      errors.push(
        "Specify either connection.baseUrl or connection.baseUrlEnvVar, not both.",
      );
    }
    const rawAuthType = rawConnection["authType"];
    if (
      typeof rawAuthType !== "string" ||
      !(CONNECTION_AUTH_TYPES as readonly string[]).includes(rawAuthType)
    ) {
      errors.push(`Invalid connection.authType. Allowed: ${CONNECTION_AUTH_TYPES.join(", ")}.`);
    } else {
      authType = rawAuthType as ConnectionAuthType;
    }
    const rawCredVar = rawConnection["credentialEnvVar"];
    if (rawCredVar !== undefined && rawCredVar !== null) {
      if (typeof rawCredVar !== "string" || !ENV_VAR_NAME_PATTERN.test(rawCredVar)) {
        errors.push(
          "connection.credentialEnvVar must be an uppercase environment variable name (e.g. SOLOFORGE_GEMINI_GATEWAY_API_KEY), never a literal secret.",
        );
      } else {
        credentialEnvVar = rawCredVar;
      }
    }
    const rawSessionHomeEnvVar = rawConnection["sessionHomeEnvVar"];
    if (rawSessionHomeEnvVar !== undefined && rawSessionHomeEnvVar !== null) {
      if (
        typeof rawSessionHomeEnvVar !== "string" ||
        !ENV_VAR_NAME_PATTERN.test(rawSessionHomeEnvVar)
      ) {
        errors.push(
          "connection.sessionHomeEnvVar must be an uppercase environment variable name (e.g. SOLOFORGE_CODEX_DESIGNER_HOME), never a literal directory path.",
        );
      } else {
        sessionHomeEnvVar = rawSessionHomeEnvVar;
      }
    }
    const rawProviderConfig = rawConnection["providerConfig"];
    if (rawProviderConfig !== undefined && rawProviderConfig !== null) {
      if (!isRecord(rawProviderConfig)) {
        errors.push("connection.providerConfig must be an object or null.");
      } else {
        const rawId = rawProviderConfig["id"];
        const rawDisplayName = rawProviderConfig["displayName"];
        const rawWireApi = rawProviderConfig["wireApi"];
        const rawEnvKey = rawProviderConfig["envKey"];
        const rawRequiresOpenAiAuth = rawProviderConfig["requiresOpenAiAuth"];
        let cfgValid = true;
        if (
          typeof rawId !== "string" ||
          !PROVIDER_ID_PATTERN.test(rawId) ||
          rawId === "openai"
        ) {
          errors.push(
            "connection.providerConfig.id must match /^[a-z][a-z0-9_-]{0,31}$/ and must not be 'openai'.",
          );
          cfgValid = false;
        }
        if (
          typeof rawDisplayName !== "string" ||
          !SAFE_DISPLAY_NAME_PATTERN.test(rawDisplayName.trim())
        ) {
          errors.push(
            "connection.providerConfig.displayName must be a clean 1-64 char display name without quotes or control characters.",
          );
          cfgValid = false;
        }
        if (rawWireApi !== "responses") {
          errors.push(
            "connection.providerConfig.wireApi must be 'responses' (deprecated 'chat' wire API is unsupported).",
          );
          cfgValid = false;
        }
        if (
          typeof rawEnvKey !== "string" ||
          !ENV_VAR_NAME_PATTERN.test(rawEnvKey) ||
          rawEnvKey === "OPENAI_API_KEY"
        ) {
          errors.push(
            "connection.providerConfig.envKey must be an uppercase env var name (e.g. DEEPSEEK_API_KEY) and must not reuse OPENAI_API_KEY.",
          );
          cfgValid = false;
        }
        if (rawRequiresOpenAiAuth !== false) {
          errors.push("connection.providerConfig.requiresOpenAiAuth must be false for custom providers.");
          cfgValid = false;
        }
        if (cfgValid) {
          providerConfig = {
            id: rawId as string,
            displayName: (rawDisplayName as string).trim(),
            wireApi: "responses",
            envKey: rawEnvKey as string,
            requiresOpenAiAuth: false,
          };
        }
      }
    }
    const rawBillingMode = rawConnection["billingMode"];
    if (rawBillingMode !== undefined) {
      if (!isBillingMode(rawBillingMode)) {
        errors.push(
          "Invalid connection.billingMode. Allowed: subscription_quota, api_pay_as_you_go, gateway_billed, not_applicable, unknown.",
        );
      } else {
        billingMode = rawBillingMode;
      }
    }

    if (authType === "api_key_env" || authType === "auth_token_env") {
      if (credentialEnvVar === null) {
        errors.push("connection.credentialEnvVar is required when connection.authType is 'api_key_env' or 'auth_token_env'.");
      }
      if (sessionHomeEnvVar !== null) {
        errors.push("connection.sessionHomeEnvVar is only allowed when connection.authType is 'account_session_home_env'.");
      }
    } else if (authType === "account_session_home_env") {
      if (sessionHomeEnvVar === null) {
        errors.push("connection.sessionHomeEnvVar is required when connection.authType is 'account_session_home_env'.");
      }
      if (credentialEnvVar !== null) {
        errors.push("connection.credentialEnvVar must be null when connection.authType is 'account_session_home_env' (do not mix API keys with subscription auth).");
      }
      if (providerConfig !== null) {
        errors.push("connection.providerConfig is not allowed with connection.authType='account_session_home_env'.");
      }
      if (toolKind === "codex_cli" && provider !== "openai_direct") {
        errors.push("connection.authType='account_session_home_env' on codex_cli requires provider='openai_direct'.");
      }
    } else {
      // authType === "none"
      if (credentialEnvVar !== null) {
        errors.push("connection.credentialEnvVar must be null when connection.authType is 'none'.");
      }
      if (sessionHomeEnvVar !== null) {
        errors.push("connection.sessionHomeEnvVar must be null when connection.authType is 'none'.");
      }
    }
    if (typeof rawConnection["viaGateway"] === "boolean") {
      viaGateway = rawConnection["viaGateway"];
    } else if (rawConnection["viaGateway"] !== undefined) {
      errors.push("connection.viaGateway must be a boolean.");
    }
    if (authType === "account_session_home_env" && viaGateway) {
      errors.push("connection.viaGateway must be false when connection.authType is 'account_session_home_env'.");
    }
    if (rawConnection["gatewayName"] !== undefined && rawConnection["gatewayName"] !== null) {
      if (!isNonEmptyString(rawConnection["gatewayName"])) {
        errors.push("connection.gatewayName must be a non-empty string or null.");
      } else {
        gatewayName = rawConnection["gatewayName"].trim();
      }
    }
    if (
      rawConnection["declaredUpstream"] !== undefined &&
      rawConnection["declaredUpstream"] !== null
    ) {
      if (!isNonEmptyString(rawConnection["declaredUpstream"])) {
        errors.push("connection.declaredUpstream must be a non-empty string or null.");
      } else {
        declaredUpstream = rawConnection["declaredUpstream"].trim();
      }
    }
    if (typeof rawConnection["trustsUpstreamModelHeader"] === "boolean") {
      trustsUpstreamModelHeader = rawConnection["trustsUpstreamModelHeader"];
    } else if (rawConnection["trustsUpstreamModelHeader"] !== undefined) {
      errors.push("connection.trustsUpstreamModelHeader must be a boolean.");
    }
    if (viaGateway && baseUrl === null && baseUrlEnvVar === null) {
      errors.push(
        "connection.baseUrl or connection.baseUrlEnvVar is required when connection.viaGateway is true.",
      );
    }
    if (toolKind === "claude_code_cli" && protocol !== "anthropic_messages_compatible") {
      errors.push(
        "Claude Code CLI connections must use protocol 'anthropic_messages_compatible'.",
      );
    }
    if (toolKind === "codex_cli" && protocol !== "openai_responses_compatible") {
      errors.push(
        "Codex CLI connections must use protocol 'openai_responses_compatible'.",
      );
    }
    if (
      toolKind === "claude_code_cli" &&
      provider === "gemini_via_compatible_gateway" &&
      !viaGateway
    ) {
      errors.push(
        "provider 'gemini_via_compatible_gateway' requires viaGateway=true and a verified compatible gateway baseUrl.",
      );
    }
    if (
      toolKind === "codex_cli" &&
      provider === "openai_via_compatible_gateway" &&
      !viaGateway
    ) {
      errors.push(
        "provider 'openai_via_compatible_gateway' requires viaGateway=true and a verified compatible gateway baseUrl or baseUrlEnvVar.",
      );
    }
    if (provider === "deepseek_official") {
      if (toolKind !== "codex_cli" || protocol !== "openai_responses_compatible") {
        errors.push(
          "provider 'deepseek_official' requires codex_cli with protocol 'openai_responses_compatible'.",
        );
      }
      if (viaGateway) {
        errors.push("provider 'deepseek_official' is an official direct API and requires viaGateway=false.");
      }
      if (authType !== "api_key_env") {
        errors.push("provider 'deepseek_official' requires authType='api_key_env'.");
      }
      if (baseUrl === null && baseUrlEnvVar === null) {
        errors.push(
          "provider 'deepseek_official' requires connection.baseUrl (e.g. https://api.deepseek.com) or connection.baseUrlEnvVar.",
        );
      }
      if (providerConfig === null) {
        errors.push(
          "provider 'deepseek_official' requires connection.providerConfig (id, displayName, wireApi='responses', envKey, requiresOpenAiAuth=false).",
        );
      }
    }
    if (providerConfig !== null) {
      if (toolKind !== "codex_cli" || protocol !== "openai_responses_compatible") {
        errors.push(
          "connection.providerConfig is only supported for codex_cli with protocol 'openai_responses_compatible'.",
        );
      }
      if (authType !== "api_key_env") {
        errors.push("connection.providerConfig requires connection.authType='api_key_env'.");
      }
      if (baseUrl === null && baseUrlEnvVar === null) {
        errors.push(
          "connection.providerConfig requires connection.baseUrl or connection.baseUrlEnvVar.",
        );
      }
    }
    if (billingMode !== undefined) {
      if (billingMode === "subscription_quota" && authType !== "account_session_home_env") {
        errors.push(
          "connection.billingMode='subscription_quota' requires connection.authType='account_session_home_env'.",
        );
      }
      if (
        authType === "account_session_home_env" &&
        billingMode !== "subscription_quota"
      ) {
        errors.push(
          "connection.authType='account_session_home_env' requires connection.billingMode='subscription_quota'.",
        );
      }
      if (
        (billingMode === "api_pay_as_you_go" || billingMode === "gateway_billed") &&
        authType === "none"
      ) {
        errors.push(
          `connection.billingMode='${billingMode}' cannot be combined with connection.authType='none'.`,
        );
      }
      if (billingMode === "api_pay_as_you_go" && viaGateway) {
        errors.push(
          "connection.billingMode='api_pay_as_you_go' cannot be combined with viaGateway=true (use 'gateway_billed').",
        );
      }
    }
  }

  // 3. Model validation
  let requestedModel = "";
  let expectedModelFamily: string | null = null;
  let strictModelVerification = true;
  let trustedAliasTarget: string | null = null;
  if (!isRecord(rawModel)) {
    errors.push("Missing model configuration object.");
  } else {
    if (toolKind === "claude_code_cli" || toolKind === "codex_cli") {
      if (!isNonEmptyString(rawModel["requestedModel"])) {
        errors.push(`model.requestedModel must be a non-empty string for ${toolKind}.`);
      } else {
        requestedModel = rawModel["requestedModel"].trim();
      }
    } else if (typeof rawModel["requestedModel"] === "string") {
      requestedModel = rawModel["requestedModel"].trim();
    }
    const rawFamily = rawModel["expectedModelFamily"];
    if (rawFamily !== undefined && rawFamily !== null) {
      if (!isNonEmptyString(rawFamily)) {
        errors.push("model.expectedModelFamily must be a non-empty string or null.");
      } else {
        expectedModelFamily = rawFamily.trim().toLowerCase();
      }
    }
    if (typeof rawModel["strictModelVerification"] === "boolean") {
      strictModelVerification = rawModel["strictModelVerification"];
    } else if (rawModel["strictModelVerification"] !== undefined) {
      errors.push("model.strictModelVerification must be a boolean.");
    }
    const rawAliasTarget = rawModel["trustedAliasTarget"];
    if (rawAliasTarget !== undefined && rawAliasTarget !== null) {
      if (!isNonEmptyString(rawAliasTarget)) {
        errors.push("model.trustedAliasTarget must be a non-empty concrete model ID or null.");
      } else {
        const trimmedTarget = rawAliasTarget.trim();
        if (isShortModelAlias(trimmedTarget)) {
          errors.push(
            `model.trustedAliasTarget ("${trimmedTarget}") must be a concrete model ID, not another short alias.`,
          );
        } else {
          trustedAliasTarget = trimmedTarget;
        }
      }
    }
  }

  // 4. Policy validation (enforces role permission matrix regardless of selected CLI tool)
  const roleSpec = getRolePermissionSpec(role);
  const roleIsReadOnly = isReadOnlyRole(role);
  let allowRealExecution = false;
  let allowSendRepoContent = false;
  let permissionMode: SafePermissionMode = roleSpec.defaultPermissionMode;
  let allowedTools: readonly string[] = roleSpec.defaultAllowedTools;
  let disallowedTools: readonly string[] = roleSpec.defaultDisallowedTools;
  let isolationMode: IsolationEffectiveMode = "strict_isolated";
  let timeoutMs = 60_000;
  let killGraceMs = 400;
  let confirmExitTimeoutMs = 1500;
  let maxOutputBytes = 256 * 1024;
  let maxBudgetUsd: number | null = null;
  let maxCliLaunches = 1;

  if (!isRecord(rawPolicy)) {
    errors.push("Missing policy configuration object.");
  } else {
    if (typeof rawPolicy["allowRealExecution"] === "boolean") {
      allowRealExecution = rawPolicy["allowRealExecution"];
    } else if (rawPolicy["allowRealExecution"] !== undefined) {
      errors.push("policy.allowRealExecution must be a boolean.");
    }
    if (typeof rawPolicy["allowSendRepoContent"] === "boolean") {
      allowSendRepoContent = rawPolicy["allowSendRepoContent"];
    } else if (rawPolicy["allowSendRepoContent"] !== undefined) {
      errors.push("policy.allowSendRepoContent must be a boolean.");
    }
    const wsMode = rawPolicy["workspaceMode"];
    if (wsMode !== undefined && wsMode !== "disposable_temp_fixture") {
      errors.push("policy.workspaceMode must be 'disposable_temp_fixture' in V01-B1/C1.");
    }
    const rawPerm = rawPolicy["permissionMode"];
    if (rawPerm !== undefined) {
      if (
        typeof rawPerm !== "string" ||
        !(SAFE_PERMISSION_MODES as readonly string[]).includes(rawPerm)
      ) {
        errors.push(
          `Invalid or forbidden policy.permissionMode '${String(rawPerm)}'. Allowed: ${SAFE_PERMISSION_MODES.join(", ")} (bypassPermissions/skip-permissions are strictly prohibited).`,
        );
      } else if (!(roleSpec.allowedPermissionModes as readonly string[]).includes(rawPerm)) {
        errors.push(
          roleIsReadOnly
            ? `Role '${role}' is strictly read-only and requires policy.permissionMode='plan' (received '${rawPerm}').`
            : `Role '${role}' (${roleSpec.writeScope}) forbids policy.permissionMode='${rawPerm}'; allowed: ${roleSpec.allowedPermissionModes.join(", ")}.`,
        );
      } else {
        permissionMode = rawPerm as SafePermissionMode;
      }
    }
    if (rawPolicy["allowedTools"] !== undefined) {
      if (
        !isStringArray(rawPolicy["allowedTools"]) ||
        rawPolicy["allowedTools"].length === 0 ||
        !rawPolicy["allowedTools"].every((tool) => TOOL_NAME_PATTERN.test(tool))
      ) {
        errors.push("policy.allowedTools must be a non-empty array of valid tool names.");
      } else {
        const disallowed = rawPolicy["allowedTools"].filter((tool) => !roleSpec.allowedTools.has(tool));
        if (disallowed.length > 0) {
          errors.push(
            roleIsReadOnly
              ? `Role '${role}' is strictly read-only and only permits policy.allowedTools whitelist [Read]; rejected: ${disallowed.join(", ")}.`
              : `Role '${role}' (${roleSpec.writeScope}) only permits policy.allowedTools whitelist [${[...roleSpec.allowedTools].join(", ")}]; rejected: ${disallowed.join(", ")}.`,
          );
        } else {
          allowedTools = [...new Set(rawPolicy["allowedTools"])];
        }
      }
    }
    if (rawPolicy["disallowedTools"] !== undefined) {
      if (
        !isStringArray(rawPolicy["disallowedTools"]) ||
        !rawPolicy["disallowedTools"].every((tool) => TOOL_NAME_PATTERN.test(tool))
      ) {
        errors.push("policy.disallowedTools must be an array of valid tool names.");
      } else {
        disallowedTools = [...new Set(rawPolicy["disallowedTools"])];
      }
    }
    if (rawPolicy["isolationMode"] !== undefined) {
      if (!isIsolationEffectiveMode(rawPolicy["isolationMode"])) {
        errors.push(
          "policy.isolationMode must be 'strict_isolated' or 'supervised_degraded'.",
        );
      } else {
        isolationMode = rawPolicy["isolationMode"];
      }
    }
    if (rawPolicy["timeoutMs"] !== undefined) {
      if (!isPositiveInteger(rawPolicy["timeoutMs"])) {
        errors.push("policy.timeoutMs must be a positive integer.");
      } else {
        timeoutMs = rawPolicy["timeoutMs"];
      }
    }
    if (rawPolicy["killGraceMs"] !== undefined) {
      if (!isPositiveInteger(rawPolicy["killGraceMs"])) {
        errors.push("policy.killGraceMs must be a positive integer.");
      } else {
        killGraceMs = rawPolicy["killGraceMs"];
      }
    }
    if (rawPolicy["confirmExitTimeoutMs"] !== undefined) {
      if (!isPositiveInteger(rawPolicy["confirmExitTimeoutMs"])) {
        errors.push("policy.confirmExitTimeoutMs must be a positive integer.");
      } else {
        confirmExitTimeoutMs = rawPolicy["confirmExitTimeoutMs"];
      }
    }
    if (rawPolicy["maxOutputBytes"] !== undefined) {
      if (!isPositiveInteger(rawPolicy["maxOutputBytes"])) {
        errors.push("policy.maxOutputBytes must be a positive integer.");
      } else {
        maxOutputBytes = rawPolicy["maxOutputBytes"];
      }
    }
    if (rawPolicy["maxBudgetUsd"] !== undefined && rawPolicy["maxBudgetUsd"] !== null) {
      if (
        typeof rawPolicy["maxBudgetUsd"] !== "number" ||
        !Number.isFinite(rawPolicy["maxBudgetUsd"]) ||
        rawPolicy["maxBudgetUsd"] <= 0
      ) {
        errors.push("policy.maxBudgetUsd must be a positive finite number or null.");
      } else {
        maxBudgetUsd = rawPolicy["maxBudgetUsd"];
      }
    }
    if (rawPolicy["maxCliLaunches"] !== undefined) {
      if (!isPositiveInteger(rawPolicy["maxCliLaunches"]) || rawPolicy["maxCliLaunches"] > 1) {
        errors.push("policy.maxCliLaunches must be 1 in V01-B1 (automatic paid retries are disabled).");
      } else {
        maxCliLaunches = rawPolicy["maxCliLaunches"];
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, profile: null, errors };
  }

  return {
    valid: true,
    profile: {
      role,
      tool: {
        kind: toolKind,
        executable,
        minVersion,
        ...(approvedExecutablePath !== null ? { approvedExecutablePath } : {}),
      },
      connection: {
        name: connName,
        provider,
        protocol,
        baseUrl,
        ...(baseUrlEnvVar !== null ? { baseUrlEnvVar } : {}),
        authType,
        credentialEnvVar,
        ...(sessionHomeEnvVar !== null ? { sessionHomeEnvVar } : {}),
        ...(providerConfig !== null ? { providerConfig } : {}),
        ...(billingMode !== undefined ? { billingMode } : {}),
        viaGateway,
        gatewayName,
        declaredUpstream,
        trustsUpstreamModelHeader,
      },
      model: {
        requestedModel,
        expectedModelFamily,
        strictModelVerification,
        ...(trustedAliasTarget !== null ? { trustedAliasTarget } : {}),
      },
      policy: {
        allowRealExecution,
        allowSendRepoContent,
        workspaceMode: "disposable_temp_fixture",
        permissionMode,
        allowedTools,
        disallowedTools,
        isolationMode,
        timeoutMs,
        killGraceMs,
        confirmExitTimeoutMs,
        maxOutputBytes,
        maxBudgetUsd,
        maxCliLaunches,
      },
    },
    errors: [],
  };
}

export async function loadExecutionProfileFromFile(filePath: string): Promise<ExecutionProfile> {
  const resolved = path.resolve(filePath);
  return parseExecutionProfileJson(await readFile(resolved, "utf8"), resolved);
}

export function parseExecutionProfileJson(rawText: string, resolved: string): ExecutionProfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Execution config file is not valid JSON: ${path.basename(resolved)}`);
  }
  const validation = validateExecutionProfile(parsed);
  if (!validation.valid || validation.profile === null) {
    throw new Error(`Invalid execution profile: ${validation.errors.join(" ")}`);
  }
  return validation.profile;
}

export function createDefaultMockProfile(overrides?: {
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly maxOutputBytes?: number;
}): ExecutionProfile {
  return {
    role: "developer",
    tool: {
      kind: "mock",
      executable: process.execPath,
      minVersion: null,
    },
    connection: {
      name: "offline-mock",
      provider: "mock",
      protocol: "mock",
      baseUrl: null,
      authType: "none",
      credentialEnvVar: null,
      viaGateway: false,
      gatewayName: null,
      declaredUpstream: null,
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: "mock-deterministic",
      expectedModelFamily: null,
      strictModelVerification: false,
    },
    policy: {
      allowRealExecution: false,
      allowSendRepoContent: false,
      workspaceMode: "disposable_temp_fixture",
      permissionMode: "acceptEdits",
      allowedTools: DEFAULT_ALLOWED_TOOLS,
      disallowedTools: DEFAULT_DISALLOWED_TOOLS,
      isolationMode: "supervised_degraded",
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 400,
      confirmExitTimeoutMs: overrides?.confirmExitTimeoutMs ?? 1500,
      maxOutputBytes: overrides?.maxOutputBytes ?? 256 * 1024,
      maxBudgetUsd: null,
      maxCliLaunches: 1,
    },
  };
}

export function createDefaultMockRoleProfile(
  role: "designer" | "developer" | "reviewer",
  overrides?: {
    readonly timeoutMs?: number;
    readonly killGraceMs?: number;
    readonly confirmExitTimeoutMs?: number;
    readonly maxOutputBytes?: number;
  },
): ExecutionProfile {
  const base = createDefaultMockProfile(overrides);
  if (role === "developer") {
    return base;
  }
  return {
    ...base,
    role,
    connection: {
      ...base.connection,
      name: `offline-mock-${role}`,
    },
    policy: {
      ...base.policy,
      permissionMode: "plan",
      allowedTools: DEFAULT_REVIEWER_ALLOWED_TOOLS,
      disallowedTools: DEFAULT_REVIEWER_DISALLOWED_TOOLS,
    },
  };
}

export function resolveEffectiveBillingMode(connection: ConnectionConfig): BillingMode {
  if (connection.billingMode !== undefined) {
    return connection.billingMode;
  }
  if (connection.provider === "mock" || connection.protocol === "mock") {
    return "not_applicable";
  }
  if (connection.authType === "account_session_home_env") {
    return "subscription_quota";
  }
  if (connection.viaGateway) {
    return "gateway_billed";
  }
  if (connection.authType === "api_key_env" || connection.authType === "auth_token_env") {
    return "api_pay_as_you_go";
  }
  return "unknown";
}

function isSameOrSubPath(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function findNearestGitRoot(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    try {
      await stat(path.join(current, ".git"));
      return await safeRealpath(current);
    } catch {
      // walk upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Inspects a user-provided isolated session/auth home directory referenced via
 * connection.sessionHomeEnvVar. Strictly rejects ~/.codex, ~/.claude, $HOME,
 * repository directories, and non-owner-only permissions without ever reading
 * credential files inside the directory.
 */
export async function inspectSessionHomeReference(
  connection: ConnectionConfig,
  envSource: NodeJS.ProcessEnv = process.env,
): Promise<SessionHomePresenceCheck> {
  if (connection.authType !== "account_session_home_env") {
    return {
      required: false,
      envVarName: null,
      present: true,
      valid: true,
      resolvedRealPath: null,
      reason: null,
    };
  }
  const envVarName = connection.sessionHomeEnvVar?.trim() ?? null;
  if (envVarName === null || envVarName.length === 0) {
    return {
      required: true,
      envVarName: null,
      present: false,
      valid: false,
      resolvedRealPath: null,
      reason: "connection.sessionHomeEnvVar is not configured for account_session_home_env.",
    };
  }
  const raw = envSource[envVarName];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) {
    return {
      required: true,
      envVarName,
      present: false,
      valid: false,
      resolvedRealPath: null,
      reason: `Required isolated session home env var "${envVarName}" is not set or is empty.`,
    };
  }
  if (trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Isolated session home env var "${envVarName}" must contain a clean absolute directory path.`,
    };
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Isolated session home env var "${envVarName}" must not contain '..' traversal segments.`,
    };
  }
  const userHome = await safeRealpath(os.homedir());
  const defaultCodexDir = await safeRealpath(path.join(os.homedir(), ".codex"));
  const defaultClaudeDir = await safeRealpath(path.join(os.homedir(), ".claude"));
  const rawNormalized = path.resolve(trimmed);
  if (
    isSameOrSubPath(defaultCodexDir, rawNormalized) ||
    isSameOrSubPath(path.join(os.homedir(), ".codex"), rawNormalized)
  ) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing personal ~/.codex directory for "${envVarName}": SoloForge must never read, copy, or reuse personal ~/.codex credentials.`,
    };
  }
  if (
    isSameOrSubPath(defaultClaudeDir, rawNormalized) ||
    isSameOrSubPath(path.join(os.homedir(), ".claude"), rawNormalized)
  ) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing personal ~/.claude directory for "${envVarName}".`,
    };
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(trimmed);
  } catch {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Isolated session home directory referenced by "${envVarName}" does not exist. Create a dedicated chmod 700 directory and authorize it explicitly (never point to ~/.codex).`,
    };
  }
  if (!info.isDirectory()) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Path referenced by "${envVarName}" must be a directory.`,
    };
  }
  const resolved = await safeRealpath(trimmed);
  const parsedRoot = path.parse(resolved).root;
  if (resolved === parsedRoot) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Path referenced by "${envVarName}" must not be the filesystem root.`,
    };
  }

  const systemTmpDir = await safeRealpath(os.tmpdir());
  const cwdReal = await safeRealpath(process.cwd());
  const repoRoot = await findNearestGitRoot(cwdReal);

  if (resolved === userHome) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing to use $HOME itself as isolated session home ("${envVarName}"). Use a dedicated subdirectory such as ~/.soloforge-auth/codex-designer.`,
    };
  }
  if (isSameOrSubPath(defaultCodexDir, resolved)) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing personal ~/.codex directory for "${envVarName}": SoloForge must never read, copy, or reuse personal ~/.codex credentials.`,
    };
  }
  if (isSameOrSubPath(defaultClaudeDir, resolved)) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing personal ~/.claude directory for "${envVarName}".`,
    };
  }
  if (resolved === systemTmpDir) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing shared temp root for "${envVarName}". Use a dedicated owner-only (0700) directory.`,
    };
  }
  if (isSameOrSubPath(cwdReal, resolved) || (repoRoot !== null && isSameOrSubPath(repoRoot, resolved))) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Refusing repository directory for "${envVarName}": isolated auth directories must live outside the source repository.`,
    };
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    return {
      required: true,
      envVarName,
      present: true,
      valid: false,
      resolvedRealPath: null,
      reason: `Isolated session home directory referenced by "${envVarName}" has overly permissive permissions (mode 0${(info.mode & 0o777).toString(8)}); run 'chmod 700' so only the owner can access it.`,
    };
  }
  return {
    required: true,
    envVarName,
    present: true,
    valid: true,
    resolvedRealPath: resolved,
    reason: null,
  };
}

// Check the original bytes before trimming so pasted control characters cannot
// become an HTTP header. Preserve existing padding with ordinary ASCII spaces.
function credentialIssue(raw: string, envVarName: string): string | null {
  const value = raw.trim();
  if (/[^\x20-\x7e]/.test(raw) || value.includes(" ")) {
    return `Credential environment variable "${envVarName}" contains invalid HTTP token characters. Re-enter the raw key without a prefix, spaces or terminal control sequences.`;
  }
  if (value.length < MIN_RUNTIME_CREDENTIAL_LENGTH) {
    return `Required credential environment variable "${envVarName}" is too short (minimum ${String(MIN_RUNTIME_CREDENTIAL_LENGTH)} characters) to safely inject and redact.`;
  }
  return null;
}

export function inspectCredentialReference(
  connection: ConnectionConfig,
  envSource: NodeJS.ProcessEnv = process.env,
): CredentialPresenceCheck {
  if (connection.authType === "none" || connection.authType === "account_session_home_env") {
    return { required: false, envVarName: null, present: true, valid: true, reason: null };
  }
  const envVarName = connection.credentialEnvVar;
  if (envVarName === null) {
    return {
      required: true,
      envVarName: null,
      present: false,
      valid: false,
      reason: "Credential environment variable name is not configured.",
    };
  }
  const raw = envSource[envVarName];
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      required: true,
      envVarName,
      present: false,
      valid: false,
      reason: `Required credential environment variable "${envVarName}" is not set or is empty.`,
    };
  }
  const reason = credentialIssue(raw, envVarName);
  return { required: true, envVarName, present: true, valid: reason === null, reason };
}

/** Only for isolated child injection. Revalidate even after preflight. Never log this value. */
export function resolveCredentialValueForIsolatedChild(
  connection: ConnectionConfig,
  envSource: NodeJS.ProcessEnv = process.env,
): string | null {
  if (
    connection.authType === "none" ||
    connection.authType === "account_session_home_env" ||
    connection.credentialEnvVar === null
  ) {
    return null;
  }
  const raw = envSource[connection.credentialEnvVar];
  if (typeof raw !== "string" || credentialIssue(raw, connection.credentialEnvVar) !== null) {
    return null;
  }
  return raw.trim();
}

export interface ExecutionProfileOverrides {
  readonly timeoutMs?: number;
}

export function applyExecutionProfileOverrides(
  profile: ExecutionProfile,
  overrides?: ExecutionProfileOverrides,
): ExecutionProfile {
  if (overrides === undefined) {
    return profile;
  }
  if (overrides.timeoutMs === undefined) {
    return profile;
  }
  if (!isPositiveInteger(overrides.timeoutMs)) {
    throw new Error(
      `Invalid timeoutMs override: expected a positive integer, received ${String(overrides.timeoutMs)}.`,
    );
  }
  return {
    ...profile,
    policy: {
      ...profile.policy,
      timeoutMs: overrides.timeoutMs,
    },
  };
}

export function inspectEndpointReference(
  connection: ConnectionConfig,
  envSource: NodeJS.ProcessEnv = process.env,
): EndpointPresenceCheck {
  const hasExplicitBaseUrl = connection.baseUrl !== null;
  const hasExplicitBaseUrlEnvVar =
    connection.baseUrlEnvVar !== undefined && connection.baseUrlEnvVar !== null;
  const hasCustomProvider =
    connection.provider === "deepseek_official" ||
    (connection.providerConfig !== undefined && connection.providerConfig !== null);
  const required =
    connection.viaGateway || hasCustomProvider || hasExplicitBaseUrl || hasExplicitBaseUrlEnvVar;
  if (connection.baseUrl !== null) {
    const trimmed = connection.baseUrl.trim();
    const validUrl = isSafeHttpUrl(trimmed);
    let sanitizedDisplay: string | null = null;
    if (validUrl) {
      const parsed = new URL(trimmed);
      sanitizedDisplay = `${parsed.protocol}//${parsed.host}`;
    }
    return {
      required,
      source: "literal",
      envVarName: null,
      present: trimmed.length > 0,
      validUrl,
      sanitizedDisplay,
    };
  }
  if (hasExplicitBaseUrlEnvVar) {
    const envVarName = connection.baseUrlEnvVar!.trim();
    if (envVarName.length === 0) {
      return {
        required: true,
        source: "env",
        envVarName: null,
        present: false,
        validUrl: false,
        sanitizedDisplay: "env:(empty) (invalid)",
      };
    }
    const raw = envSource[envVarName];
    const present = typeof raw === "string" && raw.trim().length > 0;
    if (!present) {
      return {
        required,
        source: "env",
        envVarName,
        present: false,
        validUrl: false,
        sanitizedDisplay: `env:${envVarName} (unset)`,
      };
    }
    const trimmed = raw.trim();
    const validUrl = isSafeHttpUrl(trimmed);
    const protocolLabel = validUrl ? new URL(trimmed).protocol.replace(/:$/, "") : "invalid";
    return {
      required,
      source: "env",
      envVarName,
      present: true,
      validUrl,
      sanitizedDisplay: validUrl
        ? `env:${envVarName} (valid ${protocolLabel} URL)`
        : `env:${envVarName} (invalid URL)`,
    };
  }
  return {
    required,
    source: "none",
    envVarName: null,
    present: false,
    validUrl: false,
    sanitizedDisplay: null,
  };
}

/**
 * Internal helper that reads the configured gateway/API base URL ONLY for passing
 * into the isolated child process environment. Never logs or serializes env values.
 */
export function resolveBaseUrlForIsolatedChild(
  connection: ConnectionConfig,
  envSource: NodeJS.ProcessEnv = process.env,
): string | null {
  if (connection.baseUrl !== null) {
    const trimmed = connection.baseUrl.trim();
    return isSafeHttpUrl(trimmed) ? trimmed : null;
  }
  const envVarName = connection.baseUrlEnvVar?.trim() ?? null;
  if (envVarName === null || envVarName.length === 0) {
    return null;
  }
  const raw = envSource[envVarName];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  const trimmed = raw.trim();
  return isSafeHttpUrl(trimmed) ? trimmed : null;
}

const GENERIC_NON_SENSITIVE_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);

/**
 * Collects exact runtime-injected sensitive values (credentials and custom/private endpoint URLs)
 * so that logs, reports, diffs, and errors redact them even when they lack standard prefixes.
 */
export function collectRuntimeSensitiveValues(
  connection: ConnectionConfig,
  envSource: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const collected = new Set<string>();
  const addWithEscapedVariants = (value: string | null | undefined, minLength = 4): void => {
    if (typeof value !== "string") {
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length < minLength) {
      return;
    }
    collected.add(trimmed);
    const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
    if (jsonEscaped !== trimmed) {
      collected.add(jsonEscaped);
    }
    const slashEscaped = jsonEscaped.replace(/\//g, "\\/");
    if (slashEscaped !== jsonEscaped) {
      collected.add(slashEscaped);
    }
    const doubleJsonEscaped = JSON.stringify(jsonEscaped).slice(1, -1);
    if (doubleJsonEscaped !== jsonEscaped) {
      collected.add(doubleJsonEscaped);
    }
  };

  const addUrlVariants = (rawUrl: string | null | undefined): void => {
    if (typeof rawUrl !== "string") {
      return;
    }
    const trimmed = rawUrl.trim();
    if (trimmed.length < 4) {
      return;
    }
    addWithEscapedVariants(trimmed);
    addWithEscapedVariants(trimmed.replace(/\/+$/, ""));
    try {
      const parsed = new URL(trimmed);
      addWithEscapedVariants(parsed.href);
      addWithEscapedVariants(parsed.href.replace(/\/+$/, ""));
      if (parsed.origin && parsed.origin !== "null") {
        addWithEscapedVariants(parsed.origin);
      }
      if (parsed.host && !GENERIC_NON_SENSITIVE_HOSTS.has(parsed.host.toLowerCase())) {
        addWithEscapedVariants(parsed.host);
      }
      if (parsed.hostname && !GENERIC_NON_SENSITIVE_HOSTS.has(parsed.hostname.toLowerCase())) {
        addWithEscapedVariants(parsed.hostname);
      }
      if (parsed.username.length > 0) {
        addWithEscapedVariants(parsed.username, 2);
      }
      if (parsed.password.length > 0) {
        addWithEscapedVariants(parsed.password, 2);
      }
      if (parsed.search.length >= 4) {
        addWithEscapedVariants(parsed.search);
      }
    } catch {
      // Even invalid raw URLs from baseUrlEnvVar are already added as literal candidates.
    }
  };

  // 1. Actually-injected runtime credential (never skipped by generic length limits;
  // overly short credentials are rejected before execution by resolveCredentialValueForIsolatedChild).
  const credValue = resolveCredentialValueForIsolatedChild(connection, envSource);
  if (credValue !== null) {
    addWithEscapedVariants(credValue, 1);
    try {
      const encoded = encodeURIComponent(credValue);
      if (encoded !== credValue) {
        addWithEscapedVariants(encoded, 1);
      }
    } catch {
      // Ignore encoding errors
    }
  }

  // 2. Runtime custom/private gateway URLs (both literal baseUrl and baseUrlEnvVar value;
  // skip redacting bare official public API origins when viaGateway=false and no credentials/query exist)
  if (connection.baseUrl !== null) {
    let isBareOfficialPublicEndpoint = false;
    if (!connection.viaGateway) {
      try {
        const parsed = new URL(connection.baseUrl.trim());
        const host = parsed.hostname.toLowerCase();
        if (
          (host === "api.deepseek.com" ||
            host === "api.openai.com" ||
            host === "api.anthropic.com") &&
          parsed.username.length === 0 &&
          parsed.password.length === 0 &&
          parsed.search.length === 0
        ) {
          isBareOfficialPublicEndpoint = true;
        }
      } catch {
        isBareOfficialPublicEndpoint = false;
      }
    }
    if (!isBareOfficialPublicEndpoint) {
      addUrlVariants(connection.baseUrl);
    }
  }
  const baseUrlEnvName = connection.baseUrlEnvVar?.trim() ?? null;
  if (baseUrlEnvName !== null && baseUrlEnvName.length > 0) {
    const rawEnvUrl = envSource[baseUrlEnvName];
    if (typeof rawEnvUrl === "string") {
      addUrlVariants(rawEnvUrl);
    }
  }

  return [...collected].sort((a, b) => b.length - a.length);
}
