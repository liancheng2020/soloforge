import type { CrossModelIndependenceReport, AgentRole, IndependencePolicy } from "./types.js";
import type { AdapterName, BillingMode, ModelVerificationStatus, ExecutionMode } from "./types.js";
import type {
  ConnectionAuthType,
  ConnectionProtocol,
  ConnectionProvider,
  CustomResponsesProviderConfig,
  SafePermissionMode,
  ExecutionProfile,
} from "./executionConfig.js";

export const ROLE_CONFIG_ROLES: readonly AgentRole[] = ["designer", "developer", "tester", "reviewer"] as const;
export const ROLE_CONFIG_SCHEMA = "v03a2.role-config.1" as const;
export const CONFIG_RESOLUTION_SCHEMA = "v03a2.config-resolution.1" as const;
export const CONFIG_SNAPSHOT_SCHEMA = "v03a2.config-snapshot.1" as const;

export const CONNECTION_VERIFICATION_UNVERIFIED = "offline_unverified" as const;

export class RoleConfigError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export interface ConnectionVerificationState {
  readonly status: typeof CONNECTION_VERIFICATION_UNVERIFIED;
  readonly checkedAt: null;
  readonly reason: string;
}

export interface ConnectionConfigRecord {
  readonly id: string;
  readonly configVersion: number;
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
  readonly verification: ConnectionVerificationState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ConnectionReference {
  readonly kind: "template_role" | "project_override";
  readonly connectionId: string;
  readonly role: AgentRole;
  readonly templateId: string;
  readonly templateName: string;
  readonly templateVersion: number;
  readonly projectId: string | null;
  readonly projectName: string | null;
}

export interface ConnectionView extends ConnectionConfigRecord {
  readonly configurationValid: boolean;
  readonly configurationErrors: readonly string[];
  readonly references: readonly ConnectionReference[];
}

export interface RoleConfig {
  readonly toolKind: AdapterName;
  readonly connectionId: string;
  readonly connectionVersion: number;
  readonly requestedModel: string;
  readonly expectedModelFamily: string | null;
  readonly strictModelVerification: boolean;
  readonly timeoutMs: number;
  readonly maxLaunches: number;
  readonly permissionMode: SafePermissionMode;
  readonly allowedTools: readonly string[];
}

export interface RoleConfigPatch {
  readonly toolKind?: AdapterName;
  readonly connectionId?: string;
  readonly connectionVersion?: number;
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly strictModelVerification?: boolean;
  readonly timeoutMs?: number;
  readonly maxLaunches?: number;
  readonly permissionMode?: SafePermissionMode;
  readonly allowedTools?: readonly string[];
}

export type RoleConfigField = keyof RoleConfig;

export interface RoleTemplateRecord {
  readonly id: string;
  readonly configVersion: number;
  readonly name: string;
  readonly description: string | null;
  readonly independencePolicy: IndependencePolicy;
  readonly roles: Readonly<Record<AgentRole, RoleConfig>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectRoleBinding {
  readonly projectId: string;
  readonly configVersion: number;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly roleOverrides: Readonly<Partial<Record<AgentRole, RoleConfigPatch>>>;
  readonly updatedAt: string;
}

export type ConfigurationSource = "template" | "project_override" | "single_override";
export type RoleConfigSources = Readonly<Record<RoleConfigField, ConfigurationSource>>;

export interface OfflineModelVerificationFact {
  readonly verificationStatus: ModelVerificationStatus;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly canonicalModelFamily?: string | null;
  readonly verificationReason: string;
  readonly executionMode?: ExecutionMode;
  readonly isAi?: boolean;
  readonly runId?: string | null;
  readonly connectionId?: string | null;
  readonly connectionVersion?: number | null;
  readonly provider?: string | null;
  readonly upstreamRequestId?: string | null;
}

export type VerificationFactsProvider = (input: {
  readonly role: AgentRole;
  readonly config: RoleConfig;
  readonly connection: ConnectionConfigRecord;
}) => OfflineModelVerificationFact;

export interface EffectiveConnectionReference {
  readonly id: string;
  readonly name: string;
  readonly provider: ConnectionProvider;
  readonly protocol: ConnectionProtocol;
  readonly authType: ConnectionAuthType;
  readonly baseUrl: string | null;
  readonly baseUrlEnvVar: string | null;
  readonly credentialEnvVar: string | null;
  readonly sessionHomeEnvVar: string | null;
  readonly billingMode: BillingMode;
  readonly viaGateway: boolean;
  readonly gatewayName: string | null;
  readonly declaredUpstream: string | null;
  readonly currentConfigVersion: number;
  readonly pinnedConfigVersion: number;
  readonly referenceStatus: "current" | "stale" | "missing";
}

export interface ResolvedRoleConfig {
  readonly role: AgentRole;
  readonly config: RoleConfig;
  readonly sources: RoleConfigSources;
  readonly connection: EffectiveConnectionReference | null;
  readonly executionProfile: ExecutionProfile | null;
  readonly validation: {
    readonly configurationValid: boolean;
    readonly permissionValid: boolean;
    readonly errors: readonly string[];
  };
  readonly display: {
    readonly executionTool: AdapterName;
    readonly connectionName: string | null;
    readonly requestedModel: string;
    readonly expectedModelFamily: string | null;
    readonly configuredModelFamily: string | null;
    readonly actualModel: string | null;
    readonly actualModelFamily: string | null;
    readonly verificationStatus: ModelVerificationStatus;
    readonly verificationReason: string;
    readonly modelVerified: boolean;
    readonly billingMode: BillingMode | null;
    readonly billingSource: "connection_declared" | "unavailable";
    readonly connectionAvailability: "offline_unverified";
  };
}

export interface ConfigurationChecks {
  readonly configurationValid: boolean;
  readonly referencesCurrent: boolean;
  readonly connectionProbePerformed: false;
  readonly connectionAvailability: "offline_unverified";
  readonly actualModelsVerified: boolean;
  readonly strictPolicySatisfied: boolean;
  readonly executionAuthorized: false;
  readonly executable: false;
  readonly canFreeze: boolean;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
}

export interface IndependenceProjection {
  readonly report: CrossModelIndependenceReport;
  readonly configuredDeveloperModel: string;
  readonly configuredReviewerModel: string;
  readonly configuredDeveloperFamily: string | null;
  readonly configuredReviewerFamily: string | null;
  readonly configuredFamiliesDiffer: boolean | null;
  readonly configurationPrecheck: {
    readonly distinctRoleSlots: true;
    readonly sessionHomeConflict: boolean;
    readonly independentSessionConfigurationValid: boolean;
    readonly note: string;
  };
  readonly executionFacts: {
    readonly observed: boolean;
    readonly source: "test_injected" | "not_executed";
    readonly note: string;
  };
}

export interface TesterIndependenceProjection {
  readonly configuredModel: string;
  readonly configuredFamily: string | null;
  readonly actualModel: string | null;
  readonly actualFamily: string | null;
  readonly verificationStatus: ModelVerificationStatus;
  readonly modelVerified: boolean;
  readonly sharesDeveloperVerifiedFamily: boolean | null;
  readonly separateSessionHome: boolean;
  readonly realSessionObserved: boolean;
  readonly note: string;
}

export interface HardLimitProjection {
  readonly allowOutboundRepoContent: false;
  readonly allowDependencyInstall: false;
  readonly allowRepositoryScriptExecution: false;
  readonly protectedPaths: readonly string[];
}

export interface RoleConfigurationResolution {
  readonly schemaVersion: typeof CONFIG_RESOLUTION_SCHEMA;
  readonly resolvedAt: string;
  readonly previewDigest: string;
  readonly template: {
    readonly id: string;
    readonly name: string;
    readonly configVersion: number;
  };
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly bindingVersion: number;
  } | null;
  readonly independencePolicy: IndependencePolicy;
  readonly roles: Readonly<Record<AgentRole, ResolvedRoleConfig>>;
  readonly independence: IndependenceProjection;
  readonly testerIndependence: TesterIndependenceProjection;
  readonly hardLimits: HardLimitProjection | null;
  readonly checks: ConfigurationChecks;
}

export interface ResolveConfigurationRequest {
  readonly templateId?: string;
  readonly projectId?: string;
  readonly independencePolicy?: IndependencePolicy;
  readonly overrides?: Readonly<Partial<Record<AgentRole, RoleConfigPatch>>>;
}

export interface ConfigurationSnapshotRecord {
  readonly id: string;
  readonly schemaVersion: typeof CONFIG_SNAPSHOT_SCHEMA;
  readonly createdAt: string;
  readonly snapshotHash: string;
  readonly immutable: true;
  readonly containsCredentials: false;
  readonly executionAuthorized: false;
  readonly resolution: RoleConfigurationResolution;
}

export interface ConfigurationSnapshotSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly snapshotHash: string;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly projectId: string | null;
  readonly independencePolicy: IndependencePolicy;
  readonly configurationValid: boolean;
  readonly strictPolicySatisfied: boolean;
}

export interface SnapshotIntegrityIssue {
  readonly snapshotId: string;
  readonly reasons: readonly string[];
}

export interface RolePolicyView {
  readonly role: AgentRole;
  readonly writeScope: string;
  readonly description: string;
  readonly allowedPermissionModes: readonly SafePermissionMode[];
  readonly defaultPermissionMode: SafePermissionMode;
  readonly allowedTools: readonly string[];
  readonly defaultAllowedTools: readonly string[];
  readonly allowsWorkspaceModification: boolean;
  readonly dedicatedV02Only: boolean;
}

export const DEFAULT_CONNECTION_VERIFICATION: ConnectionVerificationState = {
  status: CONNECTION_VERIFICATION_UNVERIFIED,
  checkedAt: null,
  reason: "V03-A2 只执行离线结构检查，未探测真实连接、账号或模型路由。",
};
