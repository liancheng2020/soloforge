import type {
  CredentialPresenceCheck,
  ExecutionProfile,
  SessionHomePresenceCheck,
} from "./executionConfig.js";
import type { ProcessExecutionResult } from "./processExecutor.js";
import type {
  ActorProtocolOutput,
  AdapterName,
  CostSummary,
  ExecutionDiagnosticsSummary,
  ExecutionMode,
  IsolationEffectiveMode,
  MockScenario,
  ModelVerificationSummary,
  RunSource,
  UsageSummary,
} from "./types.js";

export type PreflightStatus =
  | "ready"
  | "not_installed"
  | "incompatible_version"
  | "config_missing"
  | "capability_unverified"
  | "blocked"
  | "cancelled";

export type CapabilityStatus = "verified" | "unsupported" | "unverified";

export interface PreflightIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
}

export interface AdapterPreflightCapabilities {
  readonly nonInteractivePrint: CapabilityStatus;
  readonly structuredJsonOutput: CapabilityStatus;
  readonly permissionControls: CapabilityStatus;
  readonly isolationFlags: CapabilityStatus;
}

export interface CliPermissionRestrictionAssessment {
  readonly enforceable: boolean;
  readonly enforcedFlags: readonly string[];
  readonly allowedTools: readonly string[];
  readonly gaps: readonly string[];
}

export interface OsSandboxAssessment {
  readonly enforced: boolean;
  readonly appliesToActor: boolean;
  readonly appliesToCandidateVerification: boolean;
  readonly gaps: readonly string[];
}

export interface IsolationAssessment {
  readonly requestedMode: IsolationEffectiveMode;
  readonly enforceable: boolean;
  readonly effectiveMode: IsolationEffectiveMode | "blocked";
  readonly cliPermissionRestrictions: CliPermissionRestrictionAssessment;
  readonly osSandbox: OsSandboxAssessment;
  readonly gaps: readonly string[];
}

export type ExecutableTrustSource =
  | "trusted_install_source"
  | "user_approved_path"
  | "test_fake_cli"
  | "mock_runtime";

export interface ExecutableIdentity {
  readonly realPath: string;
  readonly trustSource: ExecutableTrustSource;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly deviceId: number;
  readonly inode: number;
  readonly mtimeMs: number;
}

export interface UnconfirmedExitDetails {
  readonly pid: number | null;
  readonly stageLabel: string;
}

export interface AdapterPreflightResult {
  readonly adapterName: AdapterName;
  readonly executionMode: ExecutionMode;
  readonly status: PreflightStatus;
  readonly executablePath: string | null;
  readonly executableIdentity: ExecutableIdentity | null;
  readonly cliVersion: string | null;
  readonly capabilities: AdapterPreflightCapabilities;
  readonly credentialCheck: CredentialPresenceCheck;
  readonly sessionHomeCheck?: SessionHomePresenceCheck;
  readonly isolationAssessment: IsolationAssessment;
  readonly unconfirmedExit: UnconfirmedExitDetails | null;
  readonly issues: readonly PreflightIssue[];
  readonly offlineOnly: true;
}

export interface AdapterPreflightOptions {
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly envSource?: NodeJS.ProcessEnv;
  readonly evidenceBaseDir?: string;
  readonly internalHooks?: AdapterInternalHooks;
  readonly allowV02TesterRole?: boolean;
}

/**
 * Internal fault-injection and fake-CLI hooks restricted strictly to automated tests.
 * Never exposed by production CLI or production runner entry points.
 */
export interface AdapterInternalHooks {
  readonly simulateMissingExecutable?: boolean;
  readonly childPidFile?: string;
  readonly allowReadOnlyWriteCounterexample?: boolean;
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly preflightConfirmExitProbe?: (
    pid: number,
    stage: "version" | "help" | "exec_help" | "login_status" | "doctor",
  ) => Promise<boolean>;
  readonly fakeCliInvocation?: {
    readonly executable: string;
    readonly prefixArgs?: readonly string[];
    readonly extraEnv?: Readonly<Record<string, string>>;
  };
}

export interface AdapterExecutionInput {
  readonly runId: string;
  readonly workspaceDir: string;
  readonly isolatedConfigDir: string;
  readonly taskPrompt: string;
  readonly allowedPaths: readonly string[];
  readonly profile: ExecutionProfile;
  readonly explicitRealExecutionAuthorized?: boolean;
  readonly mockScenario?: MockScenario;
  readonly signal?: AbortSignal;
  readonly envSource?: NodeJS.ProcessEnv;
  readonly preflightResult?: AdapterPreflightResult;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly internalHooks?: AdapterInternalHooks;
  readonly allowV02TesterRole?: boolean;
}

export type AdapterOutcome =
  | "completed"
  | "failed"
  | "permission_denied"
  | "corrupted_output"
  | "timed_out"
  | "cancelled"
  | "unconfirmed_exit"
  | "identity_mismatch"
  | "spawn_error";

export interface AdapterExecutionOutput {
  readonly adapterName: AdapterName;
  readonly executionMode: ExecutionMode;
  readonly source: RunSource;
  readonly isAi: boolean;
  readonly cliVersion: string | null;
  readonly processResult: ProcessExecutionResult;
  readonly outcome: AdapterOutcome;
  readonly textResponse: string | null;
  readonly textResponseSucceeded: boolean;
  readonly actorClaim: ActorProtocolOutput | null;
  readonly permissionDenials: readonly string[];
  readonly warnings?: readonly string[];
  readonly modelVerification: ModelVerificationSummary;
  readonly usage: UsageSummary;
  readonly cost: CostSummary;
  readonly diagnostics?: ExecutionDiagnosticsSummary;
  readonly errorMessage: string | null;
}

export interface ExecutionAdapter {
  readonly name: AdapterName;
  readonly source: RunSource;
  readonly isAi: boolean;
  preflight(
    profile: ExecutionProfile,
    options?: AdapterPreflightOptions,
  ): Promise<AdapterPreflightResult>;
  execute(input: AdapterExecutionInput): Promise<AdapterExecutionOutput>;
}
