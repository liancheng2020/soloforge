export type AgentRole = "designer" | "developer" | "tester" | "reviewer";
export type IndependencePolicy = "strict_cross_model" | "independent_session";
export type ToolKind = "codex_cli" | "claude_code_cli" | "mock";
export type BillingMode = "subscription_quota" | "api_pay_as_you_go" | "gateway_billed" | "not_applicable" | "unknown";
export type ConnectionAuthType = "none" | "api_key_env" | "auth_token_env" | "account_session_home_env";

export const ROLE_ORDER: readonly AgentRole[] = ["designer", "developer", "tester", "reviewer"];
export const ROLE_LABELS: Readonly<Record<AgentRole, string>> = {
  designer: "设计 Designer",
  developer: "开发 Developer",
  tester: "测试 Tester",
  reviewer: "验收 Reviewer",
};
export const TOOL_LABELS: Readonly<Record<string, string>> = {
  codex_cli: "Codex CLI",
  claude_code_cli: "Claude Code CLI",
  mock: "Mock（仅离线）",
};

export interface ProviderConfig {
  id: string;
  displayName: string;
  wireApi: "responses";
  envKey: string;
  requiresOpenAiAuth: false;
}

export interface ConnectionReference {
  kind: "template_role" | "project_override";
  connectionId: string;
  role: AgentRole;
  templateId: string;
  templateName: string;
  templateVersion: number;
  projectId: string | null;
  projectName: string | null;
}

export interface ConnectionView {
  id: string;
  configVersion: number;
  name: string;
  provider: string;
  protocol: string;
  baseUrl: string | null;
  baseUrlEnvVar: string | null;
  authType: ConnectionAuthType;
  credentialEnvVar: string | null;
  sessionHomeEnvVar: string | null;
  providerConfig: ProviderConfig | null;
  billingMode: BillingMode;
  viaGateway: boolean;
  gatewayName: string | null;
  declaredUpstream: string | null;
  verification: { status: "offline_unverified"; checkedAt: null; reason: string };
  createdAt: string;
  updatedAt: string;
  configurationValid: boolean;
  configurationErrors: string[];
  references: ConnectionReference[];
}

export interface ConnectionDraft {
  name: string;
  provider: string;
  protocol: string;
  baseUrl: string;
  baseUrlEnvVar: string;
  authType: ConnectionAuthType;
  credentialEnvVar: string;
  sessionHomeEnvVar: string;
  billingMode: BillingMode;
  viaGateway: boolean;
  gatewayName: string;
  declaredUpstream: string;
}

export interface RoleConfig {
  toolKind: ToolKind;
  connectionId: string;
  connectionVersion: number;
  requestedModel: string;
  expectedModelFamily: string | null;
  strictModelVerification: boolean;
  timeoutMs: number;
  maxLaunches: number;
  permissionMode: "acceptEdits" | "dontAsk" | "plan";
  allowedTools: string[];
}

export type RoleConfigPatch = Partial<RoleConfig>;

export interface RoleTemplate {
  id: string;
  configVersion: number;
  name: string;
  description: string | null;
  independencePolicy: IndependencePolicy;
  roles: Record<AgentRole, RoleConfig>;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRoleBinding {
  projectId: string;
  configVersion: number;
  templateId: string;
  templateVersion: number;
  roleOverrides: Partial<Record<AgentRole, RoleConfigPatch>>;
  updatedAt: string;
}

export interface RolePolicyView {
  role: AgentRole;
  writeScope: string;
  description: string;
  allowedPermissionModes: ("acceptEdits" | "dontAsk" | "plan")[];
  defaultPermissionMode: "acceptEdits" | "dontAsk" | "plan";
  allowedTools: string[];
  defaultAllowedTools: string[];
  allowsWorkspaceModification: boolean;
  dedicatedV02Only: boolean;
}

export interface ConfigurationBundle {
  connections: ConnectionView[];
  templates: RoleTemplate[];
  projectBindings: ProjectRoleBinding[];
  snapshots: SnapshotSummary[];
  invalidSnapshots: SnapshotIntegrityIssue[];
  rolePolicies: RolePolicyView[];
  projects: { id: string; name: string }[];
  enums: {
    connectionProviders: string[];
    connectionProtocols: string[];
    connectionAuthTypes: ConnectionAuthType[];
    billingModes: BillingMode[];
    tools: ToolKind[];
    independencePolicies: IndependencePolicy[];
    roles: AgentRole[];
  };
  verification: { realConnectionProbeAvailable: false; actualModelFactsInjected: boolean };
}

export interface EffectiveConnection {
  id: string;
  name: string;
  provider: string;
  protocol: string;
  authType: ConnectionAuthType;
  baseUrl: string | null;
  baseUrlEnvVar: string | null;
  credentialEnvVar: string | null;
  sessionHomeEnvVar: string | null;
  billingMode: BillingMode;
  viaGateway: boolean;
  gatewayName: string | null;
  declaredUpstream: string | null;
  currentConfigVersion: number;
  pinnedConfigVersion: number;
  referenceStatus: "current" | "stale" | "missing";
}

export interface ResolvedRole {
  role: AgentRole;
  config: RoleConfig;
  sources: Record<keyof RoleConfig, "template" | "project_override" | "single_override">;
  connection: EffectiveConnection | null;
  validation: { configurationValid: boolean; permissionValid: boolean; errors: string[] };
  display: {
    executionTool: ToolKind;
    connectionName: string | null;
    requestedModel: string;
    expectedModelFamily: string | null;
    configuredModelFamily: string | null;
    actualModel: string | null;
    actualModelFamily: string | null;
    verificationStatus: string;
    verificationReason: string;
    modelVerified: boolean;
    billingMode: BillingMode | null;
    billingSource: "connection_declared" | "unavailable";
    connectionAvailability: "offline_unverified";
  };
}

export interface RoleResolution {
  schemaVersion: "v03a2.config-resolution.1";
  resolvedAt: string;
  previewDigest: string;
  template: { id: string; name: string; configVersion: number };
  project: { id: string; name: string; bindingVersion: number } | null;
  independencePolicy: IndependencePolicy;
  roles: Record<AgentRole, ResolvedRole>;
  independence: {
    report: {
      policy: IndependencePolicy;
      passed: boolean;
      effectiveLevel: string;
      failureCode: string | null;
      differentTools: boolean;
      differentSessions: boolean;
      differentModels: boolean | null;
      differentModelFamilies: boolean | null;
      developerModelVerified: boolean;
      reviewerModelVerified: boolean;
      developerCanonicalFamily: string | null;
      reviewerCanonicalFamily: string | null;
      autoDowngraded: false;
      reason: string;
    };
    configuredDeveloperModel: string;
    configuredReviewerModel: string;
    configuredDeveloperFamily: string | null;
    configuredReviewerFamily: string | null;
    configuredFamiliesDiffer: boolean | null;
    configurationPrecheck: {
      distinctRoleSlots: true;
      sessionHomeConflict: boolean;
      independentSessionConfigurationValid: boolean;
      note: string;
    };
    executionFacts: {
      observed: boolean;
      source: "test_injected" | "not_executed";
      note: string;
    };
  };
  testerIndependence: {
    configuredModel: string;
    configuredFamily: string | null;
    actualModel: string | null;
    actualFamily: string | null;
    verificationStatus: string;
    modelVerified: boolean;
    sharesDeveloperVerifiedFamily: boolean | null;
    separateSessionHome: boolean;
    realSessionObserved: boolean;
    note: string;
  };
  hardLimits: {
    allowOutboundRepoContent: false;
    allowDependencyInstall: false;
    allowRepositoryScriptExecution: false;
    protectedPaths: string[];
  } | null;
  checks: {
    configurationValid: boolean;
    referencesCurrent: boolean;
    connectionProbePerformed: false;
    connectionAvailability: "offline_unverified";
    actualModelsVerified: boolean;
    strictPolicySatisfied: boolean;
    executionAuthorized: false;
    executable: false;
    canFreeze: boolean;
    blockers: string[];
    warnings: string[];
  };
}

export interface SnapshotSummary {
  id: string;
  createdAt: string;
  snapshotHash: string;
  templateId: string;
  templateVersion: number;
  projectId: string | null;
  independencePolicy: IndependencePolicy;
  configurationValid: boolean;
  strictPolicySatisfied: boolean;
}

export interface SnapshotIntegrityIssue {
  snapshotId: string;
  reasons: string[];
}

export interface ConfigurationSnapshot {
  id: string;
  schemaVersion: "v03a2.config-snapshot.1";
  createdAt: string;
  snapshotHash: string;
  immutable: true;
  containsCredentials: false;
  executionAuthorized: false;
  resolution: RoleResolution;
}
