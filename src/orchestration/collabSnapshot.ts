import path from "node:path";
import {
  resolveBaseUrlForIsolatedChild, resolveEffectiveBillingMode, type ExecutionProfile,
} from "../config/executionConfig.js";
import type { WorkflowMode } from "../storage/stateTypes.js";
import { computeBufferSha256, DEFAULT_WORKSPACE_KEY } from "./taskOrchestrator.js";
import { isIndependencePolicy, isRecord, type IndependencePolicy } from "../types.js";
import type { MultiRoleCollabOptions } from "./collabRunner.js";

export interface SanitizedConfigSnapshotInput {
  readonly designerProfile: ExecutionProfile;
  readonly developerProfile: ExecutionProfile;
  readonly reviewerProfile: ExecutionProfile;
  readonly designerEnvSource?: NodeJS.ProcessEnv;
  readonly developerEnvSource?: NodeJS.ProcessEnv;
  readonly reviewerEnvSource?: NodeJS.ProcessEnv;
  readonly independencePolicy: IndependencePolicy;
  readonly workflowMode?: WorkflowMode;
  readonly workspaceKey?: string;
  readonly evidenceDir?: string;
  readonly projectGuidelines?: string;
  readonly allowDiagnosticReviewOnBlockedDeveloper?: boolean;
}

export function computeConnectionIdentity(profile: ExecutionProfile, env: NodeJS.ProcessEnv): string {
  const { connection, tool } = profile;
  const sessionHomeEnvVar = connection.sessionHomeEnvVar?.trim() ?? null;
  const provider = connection.providerConfig;
  // Bind routing and auth sources without storing private URLs, paths, or credential values.
  return `v1:${computeBufferSha256(JSON.stringify({
    endpoint: resolveBaseUrlForIsolatedChild(connection, env),
    endpointSource: connection.baseUrl !== null ? "literal" : (connection.baseUrlEnvVar ?? null),
    credentialEnvVar: connection.credentialEnvVar,
    sessionHomeEnvVar,
    sessionHome: sessionHomeEnvVar === null ? null : (env[sessionHomeEnvVar]?.trim() ?? null),
    provider: provider == null ? null : [
      provider.id, provider.displayName, provider.wireApi, provider.envKey, provider.requiresOpenAiAuth,
    ],
    gatewayName: connection.gatewayName,
    declaredUpstream: connection.declaredUpstream,
    trustsUpstreamModelHeader: connection.trustsUpstreamModelHeader,
    executable: tool.executable,
    approvedExecutablePath: tool.approvedExecutablePath ?? null,
    minVersion: tool.minVersion,
  }))}`;
}

export function buildSanitizedConfigSnapshot(
  input: SanitizedConfigSnapshotInput,
): Readonly<Record<string, unknown>> {
  const summarizeProfile = (
    profile: ExecutionProfile,
    env: NodeJS.ProcessEnv = process.env,
  ): Readonly<Record<string, unknown>> => ({
    role: profile.role,
    toolKind: profile.tool.kind,
    connectionName: profile.connection.name,
    provider: profile.connection.provider,
    protocol: profile.connection.protocol,
    authType: profile.connection.authType,
    billingMode: resolveEffectiveBillingMode(profile.connection),
    viaGateway: profile.connection.viaGateway,
    connectionIdentity: computeConnectionIdentity(profile, env),
    requestedModel: profile.model.requestedModel,
    expectedModelFamily: profile.model.expectedModelFamily,
    strictModelVerification: profile.model.strictModelVerification,
    trustedAliasTarget: profile.model.trustedAliasTarget ?? null,
    isolationMode: profile.policy.isolationMode,
    permissionMode: profile.policy.permissionMode,
    allowedTools: [...profile.policy.allowedTools],
    disallowedTools: [...profile.policy.disallowedTools],
    allowRealExecution: profile.policy.allowRealExecution,
    allowSendRepoContent: profile.policy.allowSendRepoContent,
    timeoutMs: profile.policy.timeoutMs,
    killGraceMs: profile.policy.killGraceMs,
    confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
    maxOutputBytes: profile.policy.maxOutputBytes,
    maxCliLaunches: profile.policy.maxCliLaunches,
    maxBudgetUsd: profile.policy.maxBudgetUsd,
  });
  return {
    workflowMode: input.workflowMode ?? "collab_v01",
    workspaceKey: input.workspaceKey ?? DEFAULT_WORKSPACE_KEY,
    ...(input.evidenceDir !== undefined ? { evidenceDir: path.resolve(input.evidenceDir) } : {}),
    projectGuidelines: input.projectGuidelines ?? null,
    independencePolicy: input.independencePolicy,
    allowDiagnosticReviewOnBlockedDeveloper: input.allowDiagnosticReviewOnBlockedDeveloper === true,
    roles: {
      designer: summarizeProfile(input.designerProfile, input.designerEnvSource),
      developer: summarizeProfile(input.developerProfile, input.developerEnvSource),
      reviewer: summarizeProfile(input.reviewerProfile, input.reviewerEnvSource),
    },
  };
}

interface ResumedConfigValidationResult {
  readonly ok: boolean;
  readonly effectiveIndependencePolicy: IndependencePolicy;
  readonly effectiveWorkspaceKey: string;
  readonly effectiveRequirement: string;
  readonly effectiveProjectGuidelines: string | undefined;
  readonly effectiveAllowDiagnosticReviewOnBlockedDeveloper: boolean;
  readonly failureCode?: string;
  readonly reason?: string;
}

function sameStringArray(saved: unknown, actual: readonly string[]): boolean {
  return (
    Array.isArray(saved) &&
    saved.length === actual.length &&
    saved.every((item, index) => item === actual[index])
  );
}

export function validateResumedTaskConfig(
  existingTask: {
    readonly taskId: string;
    readonly workflowMode: WorkflowMode;
    readonly workspaceKey: string;
    readonly evidenceDir: string;
    readonly configSnapshot: Readonly<Record<string, unknown>>;
  },
  persistedRawRequirement: string | null,
  options: MultiRoleCollabOptions,
  evidenceBaseDir: string,
  defaultRequirement: string,
): ResumedConfigValidationResult {
  const snap = existingTask.configSnapshot;
  const persistedPolicy = isIndependencePolicy(snap["independencePolicy"])
    ? snap["independencePolicy"]
    : null;
  const fallbackPolicy: IndependencePolicy =
    persistedPolicy ?? options.independencePolicy ?? "strict_cross_model";
  const persistedGuidelines =
    typeof snap["projectGuidelines"] === "string" && snap["projectGuidelines"].trim().length > 0
      ? snap["projectGuidelines"]
      : undefined;
  const persistedAllowDiag = snap["allowDiagnosticReviewOnBlockedDeveloper"] === true;
  const effectiveReq = persistedRawRequirement ?? options.requirement ?? defaultRequirement;

  const fail = (failureCode: string, reason: string): ResumedConfigValidationResult => ({
    ok: false,
    effectiveIndependencePolicy: fallbackPolicy,
    effectiveWorkspaceKey: existingTask.workspaceKey,
    effectiveRequirement: effectiveReq,
    effectiveProjectGuidelines: persistedGuidelines,
    effectiveAllowDiagnosticReviewOnBlockedDeveloper: persistedAllowDiag,
    failureCode,
    reason,
  });

  // 1. Validate evidenceDir matches persisted task evidenceDir (when explicitly supplied)
  const shouldCheckEvidenceDir =
    options.evidenceBaseDirExplicit === true ||
    (options.evidenceBaseDirExplicit === undefined && options.evidenceBaseDir !== undefined);
  if (
    shouldCheckEvidenceDir &&
    path.resolve(existingTask.evidenceDir) !== path.resolve(evidenceBaseDir)
  ) {
    return fail(
      "config_snapshot_mismatch",
      `Resume evidenceDir (${path.resolve(evidenceBaseDir)}) conflicts with persisted task evidenceDir (${path.resolve(existingTask.evidenceDir)}).`,
    );
  }

  // 1b. Validate workflowMode if explicitly supplied on resume
  if (options.workflowMode !== undefined && options.workflowMode !== existingTask.workflowMode) {
    return fail(
      "config_snapshot_mismatch",
      `Resume workflowMode (${options.workflowMode}) conflicts with persisted task workflowMode (${existingTask.workflowMode}).`,
    );
  }

  // 2. Validate workspaceKey if explicitly supplied or non-default
  if (
    options.workspaceKey !== undefined &&
    (options.workspaceKeyExplicit === true || options.workspaceKey !== DEFAULT_WORKSPACE_KEY) &&
    options.workspaceKey !== existingTask.workspaceKey
  ) {
    return fail(
      "config_snapshot_mismatch",
      `Resume workspaceKey (${options.workspaceKey}) conflicts with persisted task workspaceKey (${existingTask.workspaceKey}).`,
    );
  }

  // 3. Validate raw requirement if supplied on resume
  if (
    options.requirement !== undefined &&
    persistedRawRequirement !== null &&
    options.requirement.trim() !== persistedRawRequirement.trim()
  ) {
    return fail(
      "requirement_mismatch",
      `Resume requirement conflicts with persisted task requirement for ${existingTask.taskId}. Create a new requirement version or omit --requirement to resume original intent.`,
    );
  }

  // 4. Validate projectGuidelines if supplied on resume
  if (options.projectGuidelines !== undefined) {
    const suppliedTrimmed = options.projectGuidelines.trim();
    const persistedTrimmed = persistedGuidelines?.trim() ?? "";
    if (suppliedTrimmed !== persistedTrimmed) {
      return fail(
        "config_snapshot_mismatch",
        `Resume projectGuidelines conflict with persisted task guidelines for ${existingTask.taskId}.`,
      );
    }
  }

  // 5. Validate independencePolicy if persisted and explicitly supplied
  if (
    persistedPolicy !== null &&
    options.independencePolicy !== undefined &&
    options.independencePolicyExplicit !== false &&
    options.independencePolicy !== persistedPolicy
  ) {
    return fail(
      "config_snapshot_mismatch",
      `Resume independencePolicy (${options.independencePolicy}) conflicts with persisted task independencePolicy (${persistedPolicy}).`,
    );
  }

  // 5b. Validate allowDiagnosticReviewOnBlockedDeveloper if explicitly supplied
  if (
    "allowDiagnosticReviewOnBlockedDeveloper" in snap &&
    options.allowDiagnosticReviewOnBlockedDeveloper !== undefined &&
    options.allowDiagnosticReviewOnBlockedDeveloper !== persistedAllowDiag
  ) {
    return fail(
      "config_snapshot_mismatch",
      `Resume allowDiagnosticReviewOnBlockedDeveloper (${String(options.allowDiagnosticReviewOnBlockedDeveloper)}) conflicts with persisted task setting (${String(persistedAllowDiag)}).`,
    );
  }

  // 6. Enforce paid-execution authorization BEFORE role mismatch if persisted snapshot requires non-mock CLI.
  const rawRoles = snap["roles"];
  if (!isRecord(rawRoles)) {
    return fail(
      "config_snapshot_mismatch",
      `Persisted task ${existingTask.taskId} is missing role configuration snapshot; refusing to fall back silently to default profiles.`,
    );
  }
  const hasPersistedNonMockRole = (["designer", "developer", "reviewer"] as const).some((roleName) => {
    const saved = rawRoles[roleName];
    return (
      isRecord(saved) &&
      typeof saved["toolKind"] === "string" &&
      saved["toolKind"] !== "mock"
    );
  });
  if (hasPersistedNonMockRole && options.explicitRealExecutionAuthorized !== true) {
    return fail(
      "real_execution_unauthorized",
      "Resuming a task configured with non-mock CLI roles requires explicit --allow-real-execution authorization; restart will never auto-trigger paid calls.",
    );
  }
  const rolePairs = [
    ["designer", options.designerProfile, options.designerEnvSource],
    ["developer", options.developerProfile, options.developerEnvSource],
    ["reviewer", options.reviewerProfile, options.reviewerEnvSource],
  ] as const;
  for (const [roleName, profile, env] of rolePairs) {
    const saved = rawRoles[roleName];
    if (!isRecord(saved)) {
      return fail(
        "config_snapshot_mismatch",
        `Persisted task ${existingTask.taskId} is missing "${roleName}" role snapshot; refusing to fall back silently.`,
      );
    }
    const savedConnectionIdentity = saved["connectionIdentity"];
    if (savedConnectionIdentity === undefined && saved["toolKind"] !== "mock") {
      return fail(
        "config_snapshot_mismatch",
        `Persisted "${roleName}" profile has no connection identity; create a new task to confirm its connection before execution.`,
      );
    }
    if (
      savedConnectionIdentity !== undefined &&
      savedConnectionIdentity !== computeConnectionIdentity(profile, env ?? process.env)
    ) {
      return fail(
        "config_snapshot_mismatch",
        `Resume "${roleName}" connection identity does not match the persisted task. Use the original connection or create a new task.`,
      );
    }
    const mismatches: string[] = [];
    const checkField = (field: string, actual: unknown): void => {
      if (field in saved && saved[field] !== actual) {
        mismatches.push(`${field}: expected=${JSON.stringify(saved[field])} actual=${JSON.stringify(actual)}`);
      }
    };
    const checkStringArrayField = (field: string, actual: readonly string[]): void => {
      if (field in saved && !sameStringArray(saved[field], actual)) {
        mismatches.push(`${field}: expected=${JSON.stringify(saved[field])} actual=${JSON.stringify(actual)}`);
      }
    };
    checkField("toolKind", profile.tool.kind);
    checkField("connectionName", profile.connection.name);
    checkField("provider", profile.connection.provider);
    checkField("protocol", profile.connection.protocol);
    checkField("authType", profile.connection.authType);
    checkField("billingMode", resolveEffectiveBillingMode(profile.connection));
    checkField("viaGateway", profile.connection.viaGateway);
    checkField("requestedModel", profile.model.requestedModel);
    checkField("expectedModelFamily", profile.model.expectedModelFamily);
    checkField("strictModelVerification", profile.model.strictModelVerification);
    checkField("trustedAliasTarget", profile.model.trustedAliasTarget ?? null);
    checkField("isolationMode", profile.policy.isolationMode);
    checkField("permissionMode", profile.policy.permissionMode);
    checkStringArrayField("allowedTools", profile.policy.allowedTools);
    checkStringArrayField("disallowedTools", profile.policy.disallowedTools);
    checkField("allowRealExecution", profile.policy.allowRealExecution);
    checkField("allowSendRepoContent", profile.policy.allowSendRepoContent);
    checkField("timeoutMs", profile.policy.timeoutMs);
    checkField("killGraceMs", profile.policy.killGraceMs);
    checkField("confirmExitTimeoutMs", profile.policy.confirmExitTimeoutMs);
    checkField("maxOutputBytes", profile.policy.maxOutputBytes);
    checkField("maxCliLaunches", profile.policy.maxCliLaunches);
    checkField("maxBudgetUsd", profile.policy.maxBudgetUsd);
    if (mismatches.length > 0) {
      return fail(
        "config_snapshot_mismatch",
        `Resume "${roleName}" profile does not match persisted task configSnapshot (${mismatches.join("; ")}). Refusing to silently fall back or override role config.`,
      );
    }
  }

  return {
    ok: true,
    effectiveIndependencePolicy: fallbackPolicy,
    effectiveWorkspaceKey: existingTask.workspaceKey,
    effectiveRequirement: effectiveReq,
    effectiveProjectGuidelines: persistedGuidelines,
    effectiveAllowDiagnosticReviewOnBlockedDeveloper: persistedAllowDiag,
  };
}
