import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AdapterInternalHooks, AdapterPreflightOptions, AdapterPreflightResult, ExecutionAdapter,
} from "../adapters/adapter.js";
import { evaluateRoleModelIdentityPolicy, resolveAdapterFailedFailureCode } from "../adapters/adapterCommon.js";
import { ClaudeCodeAdapter } from "../adapters/claudeCodeAdapter.js";
import { CodexCliAdapter } from "../adapters/codexCliAdapter.js";
import {
  collectRuntimeSensitiveValues, createDefaultMockProfile, inspectCredentialReference,
  inspectEndpointReference, resolveEffectiveBillingMode, type ExecutionProfile,
} from "../config/executionConfig.js";
import {
  cleanupDisposableFixture, createDisposableFixture, getDisposableFixturePreview,
  rejectRealRepositoryPath, type DisposableFixturePreview,
} from "../scenarios/fixture.js";
import { MOCK_ACTOR_SCRIPT, MockAdapter } from "../adapters/mockAdapter.js";
import { isProcessGroupAlive } from "../adapters/processExecutor.js";
import { validateRoleExecutionPolicy } from "../roles/rolePermissions.js";
import {
  normalizeLegacyReportEvidence, normalizeLegacyV01B1Report, redactText, redactUnknown,
  resolveEvidencePath, sanitizeDesignReport, sanitizePreflightResult, sanitizeRunReport,
  sanitizeThrownError, toRelativeEvidencePath,
} from "../security/redaction.js";
import {
  isDesignReport, isNumberedAcceptanceCriterion, isRunReport, isSafeRelativePosixPath,
  SAFE_RUN_ID_PATTERN, type ActorProtocolOutput, type AdapterName, type AdapterSummary,
  type AssertionRunResult, type CandidateArtifactSummary, type CostSummary, type DesignReport,
  type EvidencePaths, type ExecutionDiagnosticsSummary, type ExecutionMode, type FailureCode,
  type IsolationReportSummary, type MockScenario, type ModelVerificationSummary,
  type NumberedAcceptanceCriterion, type ProcessExecutionSummary, type RunReport,
  type RunReportValidationConstraints, type RunStatus, type UsageSummary,
  type VerificationStagesSummary, type WorkspaceDiffSummary,
} from "../types.js";
import { runIndependentAssertions } from "../verification/verifier.js";
import {
  applyDeliveredPatchToCleanWorkspace, captureWorkspaceSnapshot, computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest, type WorkspaceSnapshot,
} from "../workspace/workspaceDiff.js";
import { acquireWriterLock, markWriterBlockedUnconfirmedExit, releaseWriterLock } from "../storage/writerLock.js";

export { MOCK_ACTOR_SCRIPT, resolveEvidencePath };

export const ISOLATION_NOTICE =
  "CLI permission restrictions, workspace diff/symlink scans, and isolated CLI config directories enforce fixture boundaries but do not replace OS-level process/filesystem/network sandboxing for the CLI or candidate code verification.";

const ISOLATED_CONFIG_PREFIX = "soloforge-v01b-config-";

export interface OfflineRunOptions {
  readonly scenario?: MockScenario;
  readonly evidenceBaseDir?: string;
  readonly repoPath?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly simulateZeroTests?: boolean;
}

/**
 * Internal fault-injection hooks restricted to automated tests.
 * Never exposed by the CLI or the production runOfflineTask entry point.
 */
export interface InternalTestHooks {
  readonly simulateMissingExecutable?: boolean;
  readonly childPidFile?: string;
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly baselineConfirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly candidateConfirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly beforeBaselineVerify?: () => void | Promise<void>;
  readonly afterActorExit?: () => void | Promise<void>;
  readonly beforeCandidateVerify?: () => void | Promise<void>;
  readonly afterCandidateVerify?: () => void | Promise<void>;
}

export interface DeveloperFrozenRequirementInput {
  readonly designId?: string | null;
  readonly requirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly nonGoals?: readonly string[];
  readonly modificationScope?: readonly string[];
}

export interface AgentRunOptions {
  readonly profile: ExecutionProfile;
  readonly evidenceBaseDir?: string;
  readonly repoPath?: string;
  readonly mockScenario?: MockScenario;
  readonly designReportPath?: string;
  readonly designReport?: DesignReport;
  readonly frozenRequirement?: DeveloperFrozenRequirementInput;
  readonly signal?: AbortSignal;
  readonly simulateZeroTests?: boolean;
  /**
   * Explicit caller-level authorization gate for Claude Code CLI execution.
   * Defaults to false (fail-closed). Both profile.policy.allowRealExecution=true AND
   * explicitRealExecutionAuthorized=true must be satisfied before launching.
   */
  readonly explicitRealExecutionAuthorized?: boolean;
  /**
   * Optional injected adapter instance (keeps orchestration decoupled from concrete CLIs).
   */
  readonly adapter?: ExecutionAdapter;
}

export interface AgentInternalTestHooks extends InternalTestHooks {
  readonly fakeCliInvocation?: AdapterInternalHooks["fakeCliInvocation"];
  readonly envSource?: NodeJS.ProcessEnv;
  readonly preflightConfirmExitProbe?: AdapterInternalHooks["preflightConfirmExitProbe"];
  readonly beforeAdapterExecute?: () => void | Promise<void>;
  readonly cleanReplayConfirmExitProbe?: (pid: number) => Promise<boolean>;
  readonly beforeCleanReplayVerify?: () => void | Promise<void>;
}

export function createExecutionAdapter(kind: AdapterName): ExecutionAdapter {
  switch (kind) {
    case "mock":
      return new MockAdapter();
    case "claude_code_cli":
      return new ClaudeCodeAdapter();
    case "codex_cli":
      return new CodexCliAdapter();
  }
}

function createPreflightId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "-")
    .replace(/\.\d+Z$/, "");
  const suffix = randomUUID().slice(0, 8);
  return `preflight-${stamp}-${suffix}`;
}

function buildEarlyPreflightResult(
  profile: ExecutionProfile,
  executionMode: ExecutionMode,
  options: AdapterPreflightOptions | undefined,
  status: "blocked" | "cancelled",
  issue: { readonly code: string; readonly message: string },
): AdapterPreflightResult {
  const osGaps = [
    "OS-level process/filesystem/network sandboxing is not enforced for the actor subprocess in V01-B1.",
    "OS-level sandboxing is not enforced for candidate/clean-replay code verification subprocesses in V01-B1.",
  ];
  const cliGaps = [issue.message];
  return {
    adapterName: profile.tool.kind,
    executionMode,
    status,
    executablePath: null,
    executableIdentity: null,
    cliVersion: null,
    capabilities: {
      nonInteractivePrint: "unverified",
      structuredJsonOutput: "unverified",
      permissionControls: "unverified",
      isolationFlags: "unverified",
    },
    credentialCheck: inspectCredentialReference(
      profile.connection,
      options?.envSource ?? process.env,
    ),
    isolationAssessment: {
      requestedMode: profile.policy.isolationMode,
      enforceable: false,
      effectiveMode: status === "blocked" || profile.policy.isolationMode === "strict_isolated" ? "blocked" : "supervised_degraded",
      cliPermissionRestrictions: {
        enforceable: false,
        enforcedFlags: [],
        allowedTools: [...profile.policy.allowedTools],
        gaps: cliGaps,
      },
      osSandbox: {
        enforced: false,
        appliesToActor: false,
        appliesToCandidateVerification: false,
        gaps: osGaps,
      },
      gaps: [...cliGaps, ...osGaps],
    },
    unconfirmedExit: null,
    issues: [
      {
        code: issue.code,
        severity: "error",
        message: issue.message,
      },
    ],
    offlineOnly: true,
  };
}

export async function runAdapterPreflight(
  profile: ExecutionProfile,
  options?: AdapterPreflightOptions,
): Promise<AdapterPreflightResult> {
  const envSource = options?.envSource ?? process.env;
  const runtimeSecrets = collectRuntimeSensitiveValues(profile.connection, envSource);
  const adapter = createExecutionAdapter(profile.tool.kind);
  const executionMode: ExecutionMode =
    profile.tool.kind === "mock"
      ? "mock"
      : options?.internalHooks?.fakeCliInvocation !== undefined
        ? "fake_cli"
        : "real_cli";

  if (options?.signal?.aborted) {
    return sanitizePreflightResult(
      buildEarlyPreflightResult(profile, executionMode, options, "cancelled", {
        code: "preflight_cancelled",
        message: "Offline preflight was cancelled via AbortSignal.",
      }),
      runtimeSecrets,
    );
  }

  const evidenceBaseDir = path.resolve(options?.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const preflightId = createPreflightId();
  try {
    const lockResult = await acquireWriterLock(evidenceBaseDir, preflightId);
    if (!lockResult.acquired) {
      return sanitizePreflightResult(
        buildEarlyPreflightResult(profile, executionMode, options, "blocked", {
          code: lockResult.failureCode,
          message: lockResult.reason,
        }),
        runtimeSecrets,
      );
    }

    const lockLease = lockResult.lease;
    let shouldReleaseLock = true;
    try {
      const result = await adapter.preflight(profile, options);
      if (result.unconfirmedExit !== null) {
        // Protect lock state BEFORE persisting blocked status so finally never releases it even on IO failure.
        shouldReleaseLock = false;
        const reason = redactText(
          `${result.unconfirmedExit.stageLabel} process exit could not be confirmed during standalone preflight ${preflightId} (pid=${String(result.unconfirmedExit.pid)}). Subsequent writer runs are blocked until manual verification clears the writer lock.`,
          runtimeSecrets,
        );
        const updateResult = await markWriterBlockedUnconfirmedExit(
          evidenceBaseDir,
          lockLease,
          result.unconfirmedExit.pid,
          reason,
        );
        if (!updateResult.updated) {
          throw new Error(
            `Failed to persist unconfirmed-exit writer lock state for standalone preflight ${preflightId}: ${updateResult.reason}.`,
          );
        }
      }
      return sanitizePreflightResult(result, runtimeSecrets);
    } finally {
      if (shouldReleaseLock) {
        await releaseWriterLock(evidenceBaseDir, lockLease).catch(() => {
          // Best-effort owner-checked lock release
        });
      }
    }
  } catch (err: unknown) {
    throw sanitizeThrownError(err, runtimeSecrets);
  }
}

export interface RealExecutionDisclosure {
  readonly role: ExecutionProfile["role"];
  readonly tool: {
    readonly kind: AdapterName;
    readonly executable: string;
    readonly verifiedExecutablePath: string | null;
    readonly cliVersion: string | null;
  };
  readonly connection: {
    readonly name: string;
    readonly provider: ExecutionProfile["connection"]["provider"];
    readonly protocol: ExecutionProfile["connection"]["protocol"];
    readonly viaGateway: boolean;
    readonly gatewayName: string | null;
    readonly declaredUpstream: string | null;
    readonly endpointSource: "literal" | "env" | "none";
    readonly endpointEnvVar: string | null;
    readonly endpointDisplay: string | null;
    readonly endpointReady: boolean;
    readonly authType: ExecutionProfile["connection"]["authType"];
    readonly credentialEnvVar: string | null;
    readonly credentialPresent: boolean;
    readonly sessionHomeEnvVar: string | null;
    readonly sessionHomePresent: boolean;
    readonly sessionHomeValid: boolean;
    readonly customProviderId: string | null;
    readonly customProviderEnvKey: string | null;
    readonly billingMode: ReturnType<typeof resolveEffectiveBillingMode>;
  };
  readonly model: {
    readonly requestedModel: string;
    readonly expectedModelFamily: string | null;
    readonly strictModelVerification: boolean;
    readonly trustedAliasTarget: string | null;
  };
  readonly permissions: {
    readonly workspaceMode: "disposable_temp_fixture";
    readonly permissionMode: ExecutionProfile["policy"]["permissionMode"];
    readonly allowedTools: readonly string[];
    readonly disallowedTools: readonly string[];
    readonly isolationRequested: ExecutionProfile["policy"]["isolationMode"];
    readonly isolationEffective: AdapterPreflightResult["isolationAssessment"]["effectiveMode"];
    readonly cliEnforcedFlags: readonly string[];
    readonly osSandboxEnforced: boolean;
    readonly isolationGaps: readonly string[];
  };
  readonly bounds: {
    readonly timeoutMs: number;
    readonly killGraceMs: number;
    readonly confirmExitTimeoutMs: number;
    readonly maxOutputBytes: number;
    readonly maxCliLaunches: number;
    readonly autoRetryEnabled: false;
    readonly maxBudgetUsd: number | null;
    readonly hardBudgetCapEnforced: false;
    readonly billingRiskNotice: string;
  };
  readonly authorization: {
    readonly preflightStatus: AdapterPreflightResult["status"];
    readonly profileAllowRealExecution: boolean;
    readonly profileAllowSendRepoContent: boolean;
    readonly requiresExplicitCliFlag: "--allow-real-execution";
    readonly readyForUserApproval: boolean;
  };
  readonly fixturePayload: DisposableFixturePreview;
}

export function buildRealExecutionDisclosure(
  profile: ExecutionProfile,
  preflight: AdapterPreflightResult,
  envSource: NodeJS.ProcessEnv = process.env,
): RealExecutionDisclosure {
  const runtimeSecrets = collectRuntimeSensitiveValues(profile.connection, envSource);
  const endpointCheck = inspectEndpointReference(profile.connection, envSource);
  const credentialCheck = inspectCredentialReference(profile.connection, envSource);
  const sessionHomeCheck = preflight.sessionHomeCheck;
  const billingMode = resolveEffectiveBillingMode(profile.connection);
  const customProvider = profile.connection.providerConfig ?? null;
  const endpointReady =
    !endpointCheck.required || (endpointCheck.present && endpointCheck.validUrl);
  const billingRiskNotice =
    billingMode === "subscription_quota"
      ? "Consumes ChatGPT/account subscription quota via an isolated user-authorized CODEX_HOME (not billed as API USD; cost.totalUsd is recorded as null with costBasis=subscription_included)."
      : billingMode === "api_pay_as_you_go"
        ? "Billed directly as pay-as-you-go official API usage. A single CLI launch may trigger multiple upstream API requests and does not guarantee a hard spending cap; unknown costs are recorded as null rather than zero."
        : "A single CLI launch may trigger multiple upstream API requests. Third-party compatible gateways may not strictly enforce --max-budget-usd as a hard spending cap; unknown gateway costs are recorded as unknown rather than zero.";
  return {
    role: profile.role,
    tool: {
      kind: profile.tool.kind,
      executable: profile.tool.executable,
      verifiedExecutablePath:
        preflight.executablePath === null
          ? null
          : redactText(preflight.executablePath, runtimeSecrets),
      cliVersion:
        preflight.cliVersion === null ? null : redactText(preflight.cliVersion, runtimeSecrets),
    },
    connection: {
      name: redactText(profile.connection.name, runtimeSecrets),
      provider: profile.connection.provider,
      protocol: profile.connection.protocol,
      viaGateway: profile.connection.viaGateway,
      gatewayName:
        profile.connection.gatewayName === null
          ? null
          : redactText(profile.connection.gatewayName, runtimeSecrets),
      declaredUpstream:
        profile.connection.declaredUpstream === null
          ? null
          : redactText(profile.connection.declaredUpstream, runtimeSecrets),
      endpointSource: endpointCheck.source,
      endpointEnvVar: endpointCheck.envVarName,
      endpointDisplay: endpointCheck.sanitizedDisplay,
      endpointReady,
      authType: profile.connection.authType,
      credentialEnvVar: credentialCheck.envVarName,
      credentialPresent: credentialCheck.present,
      sessionHomeEnvVar: profile.connection.sessionHomeEnvVar ?? null,
      sessionHomePresent: sessionHomeCheck?.present ?? false,
      sessionHomeValid: sessionHomeCheck?.valid ?? false,
      customProviderId: customProvider?.id ?? null,
      customProviderEnvKey: customProvider?.envKey ?? null,
      billingMode,
    },
    model: {
      requestedModel: redactText(profile.model.requestedModel, runtimeSecrets),
      expectedModelFamily: profile.model.expectedModelFamily,
      strictModelVerification: profile.model.strictModelVerification,
      trustedAliasTarget: profile.model.trustedAliasTarget ?? null,
    },
    permissions: {
      workspaceMode: profile.policy.workspaceMode,
      permissionMode: profile.policy.permissionMode,
      allowedTools: [...profile.policy.allowedTools],
      disallowedTools: [...profile.policy.disallowedTools],
      isolationRequested: preflight.isolationAssessment.requestedMode,
      isolationEffective: preflight.isolationAssessment.effectiveMode,
      cliEnforcedFlags: [...preflight.isolationAssessment.cliPermissionRestrictions.enforcedFlags],
      osSandboxEnforced: preflight.isolationAssessment.osSandbox.enforced,
      isolationGaps: preflight.isolationAssessment.gaps.map((gap) =>
        redactText(gap, runtimeSecrets),
      ),
    },
    bounds: {
      timeoutMs: profile.policy.timeoutMs,
      killGraceMs: profile.policy.killGraceMs,
      confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
      maxOutputBytes: profile.policy.maxOutputBytes,
      maxCliLaunches: profile.policy.maxCliLaunches,
      autoRetryEnabled: false,
      maxBudgetUsd: profile.policy.maxBudgetUsd,
      hardBudgetCapEnforced: false,
      billingRiskNotice,
    },
    authorization: {
      preflightStatus: preflight.status,
      profileAllowRealExecution: profile.policy.allowRealExecution,
      profileAllowSendRepoContent: profile.policy.allowSendRepoContent,
      requiresExplicitCliFlag: "--allow-real-execution",
      readyForUserApproval: preflight.status === "ready",
    },
    fixturePayload: getDisposableFixturePreview(),
  };
}

export function getDefaultEvidenceBaseDir(): string {
  return path.resolve(process.cwd(), ".soloforge", "runs");
}

function createRunId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "-")
    .replace(/\.\d+Z$/, "");
  const suffix = randomUUID().slice(0, 8);
  return `run-${stamp}-${suffix}`;
}

async function writeEvidenceText(
  filePath: string,
  content: string,
  extraSecrets?: readonly string[],
): Promise<string> {
  await writeFile(filePath, redactText(content, extraSecrets), "utf8");
  return filePath;
}

async function writeJsonFile(
  filePath: string,
  data: unknown,
  extraSecrets?: readonly string[],
): Promise<string> {
  const payload = extraSecrets !== undefined ? redactUnknown(data, extraSecrets) : data;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await writeFile(filePath, serialized, "utf8");
  return filePath;
}

async function createIsolatedConfigDir(): Promise<string> {
  const tmpRoot = await realpath(os.tmpdir());
  return mkdtemp(path.join(tmpRoot, ISOLATED_CONFIG_PREFIX));
}

async function cleanupIsolatedConfigDir(configDir: string): Promise<void> {
  const tmpRoot = await realpath(os.tmpdir());
  const resolved = path.resolve(configDir);
  const expectedPrefix = path.join(tmpRoot, ISOLATED_CONFIG_PREFIX);
  if (!resolved.startsWith(expectedPrefix)) {
    throw new Error(`Refusing to remove non-isolated config directory: ${resolved}`);
  }
  await rm(resolved, { recursive: true, force: true });
}

interface InternalExecutionParams {
  readonly mode: "v01a_compat" | "v01b_adapter";
  readonly profile: ExecutionProfile;
  readonly adapter: ExecutionAdapter;
  readonly evidenceBaseDir: string;
  readonly repoPath?: string;
  readonly mockScenario?: MockScenario;
  readonly designReportPath?: string;
  readonly designReport?: DesignReport;
  readonly frozenRequirement?: DeveloperFrozenRequirementInput;
  readonly signal?: AbortSignal;
  readonly simulateZeroTests?: boolean;
  readonly explicitRealExecutionAuthorized: boolean;
  readonly hooks?: AgentInternalTestHooks;
}

interface ResolvedDeveloperFrozenDesign {
  readonly designId: string | null;
  readonly requirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly nonGoals: readonly string[];
  readonly modificationScope: readonly string[];
}

function resolveDesignReportPathForDeveloper(designIdOrPath: string, evidenceBaseDir: string): string {
  const trimmed = designIdOrPath.trim();
  if (SAFE_RUN_ID_PATTERN.test(trimmed)) {
    return path.join(path.resolve(evidenceBaseDir), trimmed, "report.json");
  }
  if (trimmed.endsWith(".json")) {
    if (isSafeRelativePosixPath(trimmed)) {
      const segments = trimmed.split("/");
      const idSegment = segments[0];
      if (
        segments.length === 2 &&
        idSegment !== undefined &&
        SAFE_RUN_ID_PATTERN.test(idSegment) &&
        segments[1] === "report.json"
      ) {
        return resolveEvidencePath(evidenceBaseDir, trimmed);
      }
    }
    if (trimmed.startsWith("design-") && (trimmed.includes("..") || trimmed.includes("\\"))) {
      throw new Error(`Unsafe design report path rejected: ${redactText(trimmed)}`);
    }
    return path.resolve(trimmed);
  }
  throw new Error(`Invalid design report reference format: ${redactText(trimmed)}`);
}

function validateNumberedCriteriaForDeveloper(
  criteria: readonly NumberedAcceptanceCriterion[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (criteria.length === 0) {
    return {
      ok: false,
      reason: "Frozen design must include at least one numbered acceptance criterion (AC-1..AC-N).",
    };
  }
  const seen = new Set<string>();
  for (const item of criteria) {
    const rawId = item.id;
    if (!isNumberedAcceptanceCriterion(item)) {
      return {
        ok: false,
        reason: `Invalid numbered acceptance criterion "${String(rawId)}"; expected AC-N format with non-empty description.`,
      };
    }
    const norm = item.id.trim().toUpperCase();
    if (seen.has(norm)) {
      return {
        ok: false,
        reason: `Duplicate numbered acceptance criterion ID "${item.id.trim()}" in frozen design.`,
      };
    }
    seen.add(norm);
  }
  return { ok: true };
}

async function resolveDeveloperFrozenDesign(
  params: Pick<InternalExecutionParams, "designReport" | "designReportPath" | "frozenRequirement">,
  evidenceBaseDir: string,
): Promise<
  | { readonly ok: true; readonly frozen: ResolvedDeveloperFrozenDesign | null }
  | { readonly ok: false; readonly reason: string }
> {
  const inspectReadyDesign = (
    report: DesignReport,
  ): { readonly ok: true; readonly frozen: ResolvedDeveloperFrozenDesign } | { readonly ok: false; readonly reason: string } => {
    if (
      !isDesignReport(report) ||
      report.status !== "passed" ||
      report.designReadiness !== "ready" ||
      report.design === null ||
      report.design.status !== "ready"
    ) {
      return {
        ok: false,
        reason: `Design report "${report.designId}" is not ready for developer implementation (status=${report.status}, readiness=${report.designReadiness}); requires status=passed, designReadiness=ready, zero openQuestions, and valid numbered acceptanceCriteria.`,
      };
    }
    if (report.design.openQuestions.length > 0) {
      return {
        ok: false,
        reason: `Design report "${report.designId}" still has ${String(report.design.openQuestions.length)} unresolved open question(s) requiring user decision; refusing to start developer.`,
      };
    }
    const criteriaCheck = validateNumberedCriteriaForDeveloper(report.design.acceptanceCriteria);
    if (!criteriaCheck.ok) {
      return {
        ok: false,
        reason: `Design report "${report.designId}" has invalid acceptance criteria: ${criteriaCheck.reason}`,
      };
    }
    return {
      ok: true,
      frozen: {
        designId: report.designId,
        requirementSummary: report.design.requirementSummary,
        acceptanceCriteria: report.design.acceptanceCriteria,
        nonGoals: report.design.nonGoals,
        modificationScope: report.design.modificationScope,
      },
    };
  };

  if (params.designReport !== undefined) {
    return inspectReadyDesign(params.designReport);
  }
  if (params.designReportPath !== undefined && params.designReportPath.trim().length > 0) {
    let raw: string;
    try {
      const absPath = resolveDesignReportPathForDeveloper(params.designReportPath, evidenceBaseDir);
      raw = await readFile(absPath, "utf8");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: `Failed to read frozen design report "${redactText(params.designReportPath)}": ${redactText(msg)}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        reason: `Frozen design report "${redactText(params.designReportPath)}" is not valid JSON.`,
      };
    }
    if (!isDesignReport(parsed)) {
      return {
        ok: false,
        reason: `File "${redactText(params.designReportPath)}" is not a valid SoloForge v01-c.1 DesignReport.`,
      };
    }
    return inspectReadyDesign(sanitizeDesignReport(parsed));
  }
  if (params.frozenRequirement !== undefined) {
    if (params.frozenRequirement.requirementSummary.trim().length === 0) {
      return {
        ok: false,
        reason: "Frozen requirement input must include a non-empty requirementSummary.",
      };
    }
    const criteriaCheck = validateNumberedCriteriaForDeveloper(
      params.frozenRequirement.acceptanceCriteria,
    );
    if (!criteriaCheck.ok) {
      return { ok: false, reason: criteriaCheck.reason };
    }
    return {
      ok: true,
      frozen: {
        designId: params.frozenRequirement.designId ?? null,
        requirementSummary: params.frozenRequirement.requirementSummary.trim(),
        acceptanceCriteria: params.frozenRequirement.acceptanceCriteria,
        nonGoals: params.frozenRequirement.nonGoals ?? [],
        modificationScope: params.frozenRequirement.modificationScope ?? [],
      },
    };
  }
  return { ok: true, frozen: null };
}

function buildDeveloperTaskPrompt(
  baseTaskDescription: string,
  allowedPaths: readonly string[],
  frozenDesign: ResolvedDeveloperFrozenDesign | null,
): string {
  if (frozenDesign === null) {
    return baseTaskDescription;
  }
  const criteriaLines = frozenDesign.acceptanceCriteria.map((criterion) => {
    const methodSuffix =
      criterion.verificationMethod !== undefined && criterion.verificationMethod.trim().length > 0
        ? ` (verification: ${criterion.verificationMethod.trim()})`
        : "";
    return `- [${criterion.id.trim()}] ${criterion.description.trim()}${methodSuffix}`;
  });
  const nonGoalLines =
    frozenDesign.nonGoals.length > 0
      ? ["", "## Non-Goals (Do NOT Do)", ...frozenDesign.nonGoals.map((item) => `- ${item}`)]
      : [];
  return [
    "You are SoloForge's Developer working inside an isolated disposable fixture workspace.",
    "Implement the frozen product specification below. Do NOT modify any file outside the approved paths.",
    "",
    ...(frozenDesign.designId !== null ? [`Frozen Design ID: ${frozenDesign.designId}`] : []),
    "## Frozen Requirement Summary",
    frozenDesign.requirementSummary,
    "",
    "## Numbered Acceptance Criteria (Shared with Independent Reviewer)",
    ...criteriaLines,
    ...nonGoalLines,
    "",
    "## Approved Editable Paths (Strictly Enforced)",
    ...allowedPaths.map((p) => `- ${p}`),
    "",
    "After editing, briefly summarize your change in plain text.",
  ].join("\n");
}

async function executeManagedRun(params: InternalExecutionParams): Promise<RunReport> {
  const runtimeSecrets = collectRuntimeSensitiveValues(
    params.profile.connection,
    params.hooks?.envSource ?? process.env,
  );
  try {
    return await executeManagedRunInner(params, runtimeSecrets);
  } catch (err: unknown) {
    throw sanitizeThrownError(err, runtimeSecrets);
  }
}

async function executeManagedRunInner(
  params: InternalExecutionParams,
  runtimeSecrets: readonly string[],
): Promise<RunReport> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const { profile, adapter, hooks } = params;
  const evidenceBaseDir = path.resolve(params.evidenceBaseDir);
  const runId = createRunId();
  const isCancelled = (): boolean => params.signal?.aborted === true;
  const scenario =
    adapter.source === "mock" ? (params.mockScenario ?? "fix_valid") : "natural_language_task";
  let executionMode: ExecutionMode =
    adapter.source === "mock"
      ? "mock"
      : hooks?.fakeCliInvocation !== undefined
        ? "fake_cli"
        : "real_cli";
  let effectiveIsAi = executionMode === "real_cli";

  await mkdir(evidenceBaseDir, { recursive: true });
  const runDir = path.join(evidenceBaseDir, runId);
  // Create run directory without recursive:true to guarantee unique non-overlapping run storage.
  await mkdir(runDir);

  const reportPath = path.join(runDir, "report.json");
  const evidence: {
    runDir: string;
    reportPath: string;
    actorPromptPath?: string | null;
    actorStdoutPath: string | null;
    actorStderrPath: string | null;
    diffPath: string | null;
    baselineVerifierPath: string | null;
    candidateVerifierPath: string | null;
    cleanReplayVerifierPath?: string | null;
  } = {
    runDir: runId,
    reportPath: toRelativeEvidencePath(runId, "report.json"),
    ...(params.mode === "v01b_adapter" ? { actorPromptPath: null } : {}),
    actorStdoutPath: null,
    actorStderrPath: null,
    diffPath: null,
    baselineVerifierPath: null,
    candidateVerifierPath: null,
    ...(params.mode === "v01b_adapter" ? { cleanReplayVerifierPath: null } : {}),
  };

  let actorExecution: ProcessExecutionSummary | null = null;
  let actorClaim: ActorProtocolOutput | null = null;
  let baselineAssertions: AssertionRunResult | null = null;
  let candidateAssertions: AssertionRunResult | null = null;
  let cleanReplayAssertions: AssertionRunResult | null = null;
  let changes: WorkspaceDiffSummary | null = null;
  let executionDiagnostics: ExecutionDiagnosticsSummary | null = null;
  const candidateArtifactState: { value: CandidateArtifactSummary | null } = { value: null };
  let resolvedFrozenDesign: ResolvedDeveloperFrozenDesign | null = null;

  // V01-B1 telemetry & verification state
  let adapterSummary: AdapterSummary = {
    name: adapter.name,
    cliVersion: null,
    executable: null,
  };
  const isExternalCliAdapter = adapter.source !== "mock";
  let modelSummary: ModelVerificationSummary = {
    requestedModel: isExternalCliAdapter ? profile.model.requestedModel : null,
    returnedModel: null,
    verifiedUpstreamModel: null,
    expectedModelFamily: isExternalCliAdapter ? profile.model.expectedModelFamily : null,
    verificationStatus: isExternalCliAdapter ? "unverified_missing_model" : "not_applicable",
    verificationReason: isExternalCliAdapter
      ? "Adapter did not execute a model request."
      : "Offline deterministic mock test double (not AI).",
  };
  let usageSummary: UsageSummary = {
    cliLaunchCount: 0,
    conversationTurns: null,
    apiRequestCount: isExternalCliAdapter ? null : 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    totalTokens: null,
    source: isExternalCliAdapter ? "unknown" : "not_applicable",
  };
  let costSummary: CostSummary = {
    totalUsd: null,
    currency: "USD",
    source: isExternalCliAdapter ? "unknown" : "not_applicable",
    costBasis: isExternalCliAdapter ? "unknown" : "not_applicable",
    cliReportedUsd: null,
    budgetCapUsd: profile.policy.maxBudgetUsd,
    hardCapEnforced: adapter.source === "mock",
  };
  let isolationSummary: IsolationReportSummary = {
    requestedMode: profile.policy.isolationMode,
    effectiveMode:
      profile.policy.isolationMode === "strict_isolated" ? "blocked" : "supervised_degraded",
    cliPermissionRestrictionsEnforced: false,
    osSandboxEnforced: false,
    osSandboxAppliesToActor: false,
    osSandboxAppliesToCandidateVerification: false,
    gaps: [
      "OS-level sandboxing is not enforced for actor or candidate code verification in V01-B1.",
    ],
  };
  let textResponse: string | null = null;
  let permissionDenials: readonly string[] = [];
  let warnings: readonly string[] = [];
  const stages: {
    textResponseSucceeded: boolean;
    codeModificationSucceeded: boolean;
    taskVerificationSucceeded: boolean;
    cleanReplaySucceeded: boolean;
  } = {
    textResponseSucceeded: false,
    codeModificationSucceeded: false,
    taskVerificationSucceeded: false,
    cleanReplaySucceeded: false,
  };

  const finalize = async (
    status: RunStatus,
    failureCode: FailureCode | null,
    errorMessage: string | null,
  ): Promise<RunReport> => {
    const effectiveStatus: RunStatus =
      status === "passed" && isCancelled() ? "cancelled" : status;
    const effectiveFailureCode: FailureCode | null =
      effectiveStatus === "cancelled" && status === "passed" ? "cancelled" : failureCode;
    const effectiveError: string | null =
      effectiveStatus === "cancelled" && status === "passed"
        ? "Run was cancelled before final completion."
        : errorMessage;

    const finishedAtMs = Date.now();
    const baseReport: RunReport = {
      schemaVersion: params.mode === "v01a_compat" ? "v01-a.1" : "v01-b.2",
      runId,
      source: adapter.source,
      isAi: effectiveIsAi,
      scenario,
      status: effectiveStatus,
      failureCode: effectiveFailureCode,
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      isolationNotice: ISOLATION_NOTICE,
      workspaceMode: "disposable_temp_fixture",
      actorExecution,
      actorClaim,
      baselineAssertions,
      candidateAssertions,
      changes,
      ...(candidateArtifactState.value !== null
        ? { candidateArtifact: candidateArtifactState.value }
        : {}),
      sanitizedError: effectiveError,
      evidence: { ...evidence } satisfies EvidencePaths,
      ...(params.mode === "v01b_adapter"
        ? {
            executionMode,
            role: profile.role,
            connectionName: profile.connection.name,
            connectionProvider: profile.connection.provider,
            adapter: adapterSummary,
            model: modelSummary,
            usage: usageSummary,
            cost: costSummary,
            isolationMode: isolationSummary.effectiveMode,
            isolation: isolationSummary,
            stages: { ...stages } satisfies VerificationStagesSummary,
            textResponse,
            permissionDenials: [...permissionDenials],
            ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
            ...(executionDiagnostics !== null ? { executionDiagnostics } : {}),
            cleanReplayAssertions,
            ...(resolvedFrozenDesign !== null
              ? {
                  ...(resolvedFrozenDesign.designId !== null
                    ? { frozenDesignId: resolvedFrozenDesign.designId }
                    : {}),
                  frozenRequirementSummary: resolvedFrozenDesign.requirementSummary,
                  frozenAcceptanceCriteria: resolvedFrozenDesign.acceptanceCriteria,
                }
              : {}),
          }
        : {}),
    };
    const sanitizedReport = sanitizeRunReport(baseReport, runtimeSecrets);
    await writeJsonFile(reportPath, sanitizedReport);
    return sanitizedReport;
  };

  // Boundary check 1: reject real repository paths.
  try {
    rejectRealRepositoryPath(params.repoPath);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return finalize("blocked", "real_repo_rejected", message);
  }

  // Boundary check 1b: enforce role permission matrix for developer orchestrator.
  const rolePolicyCheck = validateRoleExecutionPolicy(profile, "developer");
  if (!rolePolicyCheck.ok) {
    return finalize("blocked", rolePolicyCheck.failureCode, rolePolicyCheck.message);
  }

  // Boundary check 1c (V01-C2): validate optional frozen Designer output before launching developer.
  const frozenDesignCheck = await resolveDeveloperFrozenDesign(params, evidenceBaseDir);
  if (!frozenDesignCheck.ok) {
    return finalize("blocked", "design_not_ready", frozenDesignCheck.reason);
  }
  resolvedFrozenDesign = frozenDesignCheck.frozen;

  // Boundary check 2: explicit dual authorization gate for external CLI execution.
  // Both profile.policy.allowRealExecution=true AND explicitRealExecutionAuthorized=true are required.
  if (adapter.source !== "mock") {
    if (!profile.policy.allowRealExecution || !params.explicitRealExecutionAuthorized) {
      return finalize(
        "blocked",
        "real_execution_unauthorized",
        `External CLI execution (${adapter.source}) is disabled by default. Both policy.allowRealExecution=true and explicitRealExecutionAuthorized=true are required before launching.`,
      );
    }
    if (!profile.policy.allowSendRepoContent) {
      return finalize(
        "blocked",
        "real_execution_unauthorized",
        "Sending fixture content to an external model endpoint is disabled (policy.allowSendRepoContent=false).",
      );
    }
  }

  // Lifecycle cancellation check before preflight, lock acquisition, or subprocess launch.
  if (isCancelled()) {
    return finalize("cancelled", "cancelled", "Run was cancelled before execution started.");
  }

  // Boundary check 3: single-writer lock BEFORE any subprocess launch (including offline preflight).
  // Blocks if previous exit (preflight, baseline, actor, candidate, or clean-replay) was unconfirmed or writer is busy.
  const lockResult = await acquireWriterLock(evidenceBaseDir, runId);
  if (!lockResult.acquired) {
    return finalize("blocked", lockResult.failureCode, lockResult.reason);
  }
  const lockLease = lockResult.lease;

  let shouldReleaseLock = true;
  let fixtureRootDir: string | null = null;
  let cleanReplayRootDir: string | null = null;
  let isolatedConfigDir: string | null = null;
  let preserveFixture = false;

  const blockOnUnconfirmedExit = async (
    pid: number | null,
    stageLabel: string,
    persistEvidence?: () => Promise<void>,
  ): Promise<RunReport> => {
    // Protect lock state BEFORE any potentially failing evidence or report IO.
    shouldReleaseLock = false;
    if (pid !== null && isProcessGroupAlive(pid)) {
      preserveFixture = true;
    }
    const reason = `${stageLabel} process exit could not be confirmed for run ${runId} (pid=${String(pid)}). Subsequent writer runs are blocked until manual verification clears the writer lock.`;
    const updateResult = await markWriterBlockedUnconfirmedExit(
      evidenceBaseDir,
      lockLease,
      pid,
      reason,
    );
    if (!updateResult.updated) {
      throw new Error(
        `Failed to persist unconfirmed-exit writer lock state for run ${runId}: ${updateResult.reason}.`,
      );
    }
    if (persistEvidence !== undefined) {
      await persistEvidence();
    }
    return finalize("blocked", "exit_unconfirmed", reason);
  };

  try {
    // Boundary check 4: offline preflight in V01-B1 mode.
    // Invokes adapter.preflight directly under the already-acquired run writer lock (never re-acquires).
    let preflightResult: AdapterPreflightResult | undefined;
    if (params.mode === "v01b_adapter") {
      const preflightHooks: AdapterInternalHooks | undefined =
        hooks !== undefined
          ? {
              ...(hooks.simulateMissingExecutable !== undefined
                ? { simulateMissingExecutable: hooks.simulateMissingExecutable }
                : {}),
              ...(hooks.fakeCliInvocation !== undefined
                ? { fakeCliInvocation: hooks.fakeCliInvocation }
                : {}),
              ...(hooks.preflightConfirmExitProbe !== undefined
                ? { preflightConfirmExitProbe: hooks.preflightConfirmExitProbe }
                : {}),
            }
          : undefined;
      preflightResult = await adapter.preflight(profile, {
        killGraceMs: profile.policy.killGraceMs,
        confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(hooks?.envSource !== undefined ? { envSource: hooks.envSource } : {}),
        ...(preflightHooks !== undefined ? { internalHooks: preflightHooks } : {}),
      });
      executionMode = preflightResult.executionMode;
      effectiveIsAi = executionMode === "real_cli";
      adapterSummary = {
        name: adapter.name,
        cliVersion: preflightResult.cliVersion,
        executable: preflightResult.executablePath,
      };
      isolationSummary = {
        requestedMode: preflightResult.isolationAssessment.requestedMode,
        effectiveMode: preflightResult.isolationAssessment.effectiveMode,
        cliPermissionRestrictionsEnforced:
          preflightResult.isolationAssessment.cliPermissionRestrictions.enforceable,
        osSandboxEnforced: preflightResult.isolationAssessment.osSandbox.enforced,
        osSandboxAppliesToActor: preflightResult.isolationAssessment.osSandbox.appliesToActor,
        osSandboxAppliesToCandidateVerification:
          preflightResult.isolationAssessment.osSandbox.appliesToCandidateVerification,
        gaps: [...preflightResult.isolationAssessment.gaps],
      };
      // Unified unconfirmed-exit protection for preflight: lock is persisted BEFORE any report IO.
      if (preflightResult.unconfirmedExit !== null) {
        return await blockOnUnconfirmedExit(
          preflightResult.unconfirmedExit.pid,
          preflightResult.unconfirmedExit.stageLabel,
        );
      }
      if (preflightResult.status === "cancelled" || isCancelled()) {
        return await finalize("cancelled", "cancelled", "Run was cancelled during offline preflight.");
      }
      if (preflightResult.status !== "ready") {
        const issueSummary = preflightResult.issues
          .map((issue) => `[${issue.code}] ${issue.message}`)
          .join(" ");
        let failureCode: FailureCode = "preflight_failed";
        if (preflightResult.issues.some((issue) => issue.code === "untrusted_executable")) {
          failureCode = "untrusted_executable";
        } else if (
          preflightResult.status === "blocked" &&
          preflightResult.isolationAssessment.effectiveMode === "blocked"
        ) {
          failureCode = "isolation_unsupported";
        }
        // Normal preflight failure leaves shouldReleaseLock=true so finally cleanly releases the lock.
        return await finalize(
          "blocked",
          failureCode,
          `Offline preflight failed (status=${preflightResult.status}): ${issueSummary || "adapter not ready"}`,
        );
      }
    }

    if (isCancelled()) {
      return await finalize("cancelled", "cancelled", "Run was cancelled before fixture setup.");
    }

    const fixture = await createDisposableFixture();
    fixtureRootDir = fixture.rootDir;
    isolatedConfigDir = await createIsolatedConfigDir();

    await hooks?.beforeBaselineVerify?.();
    if (isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled before baseline verification.",
      );
    }

    // Step 1: Run independent baseline assertions (saved outside fixture) to prove defect exists.
    const baselineOutcome = await runIndependentAssertions({
      phase: "baseline",
      targetFilePath: fixture.targetFilePath,
      cwd: fixture.rootDir,
      killGraceMs: profile.policy.killGraceMs,
      confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(hooks?.baselineConfirmExitProbe !== undefined
        ? { confirmExitProbe: hooks.baselineConfirmExitProbe }
        : {}),
    });
    baselineAssertions = baselineOutcome.result;
    const persistBaselineEvidence = async (): Promise<void> => {
      await writeJsonFile(path.join(runDir, "baseline-verifier.json"), baselineOutcome, runtimeSecrets);
      evidence.baselineVerifierPath = toRelativeEvidencePath(runId, "baseline-verifier.json");
    };

    if (!baselineOutcome.exitConfirmed) {
      return await blockOnUnconfirmedExit(
        baselineOutcome.pid,
        "Baseline verifier",
        persistBaselineEvidence,
      );
    }
    await persistBaselineEvidence();

    if (baselineOutcome.cancelled || baselineOutcome.result.status === "cancelled" || isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled during baseline verification.",
      );
    }

    if (baselineOutcome.result.status !== "failed") {
      const reason =
        baselineOutcome.result.status === "passed"
          ? "Baseline fixture unexpectedly passed assertions before actor ran."
          : `Baseline verifier did not report expected failure (status=${baselineOutcome.result.status}): ${baselineOutcome.result.error ?? "unknown error"}`;
      return await finalize(
        "failed",
        baselineOutcome.result.status === "passed"
          ? "baseline_unexpectedly_passed"
          : "verifier_error",
        reason,
      );
    }

    // Step 2: Capture pre-execution workspace snapshot.
    const beforeSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);

    await hooks?.beforeAdapterExecute?.();
    if (isCancelled()) {
      return await finalize("cancelled", "cancelled", "Run was cancelled before starting adapter.");
    }

    // Step 3: Execute configured adapter with pure natural-language requirement (no patch/answer).
    const adapterHooks: AdapterInternalHooks | undefined =
      hooks !== undefined
        ? {
            ...(hooks.simulateMissingExecutable !== undefined
              ? { simulateMissingExecutable: hooks.simulateMissingExecutable }
              : {}),
            ...(hooks.childPidFile !== undefined ? { childPidFile: hooks.childPidFile } : {}),
            ...(hooks.confirmExitProbe !== undefined
              ? { confirmExitProbe: hooks.confirmExitProbe }
              : {}),
            ...(hooks.fakeCliInvocation !== undefined
              ? { fakeCliInvocation: hooks.fakeCliInvocation }
              : {}),
          }
        : undefined;

    const developerTaskPrompt = buildDeveloperTaskPrompt(
      fixture.taskDescription,
      fixture.allowedPaths,
      resolvedFrozenDesign,
    );
    if (params.mode === "v01b_adapter") {
      await writeEvidenceText(
        path.join(runDir, "actor.prompt.txt"),
        developerTaskPrompt,
        runtimeSecrets,
      );
      evidence.actorPromptPath = toRelativeEvidencePath(runId, "actor.prompt.txt");
    }

    const adapterOutput = await adapter.execute({
      runId,
      workspaceDir: fixture.rootDir,
      isolatedConfigDir,
      taskPrompt: developerTaskPrompt,
      allowedPaths: fixture.allowedPaths,
      profile,
      explicitRealExecutionAuthorized: params.explicitRealExecutionAuthorized,
      ...(params.mockScenario !== undefined ? { mockScenario: params.mockScenario } : {}),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(hooks?.envSource !== undefined ? { envSource: hooks.envSource } : {}),
      ...(preflightResult !== undefined ? { preflightResult } : {}),
      ...(adapterHooks !== undefined ? { internalHooks: adapterHooks } : {}),
    });

    executionMode = adapterOutput.executionMode;
    effectiveIsAi = adapterOutput.isAi;
    actorExecution = adapterOutput.processResult.summary;
    actorClaim = adapterOutput.actorClaim;
    adapterSummary = {
      name: adapterOutput.adapterName,
      cliVersion: adapterOutput.cliVersion ?? adapterSummary.cliVersion,
      executable: adapterOutput.processResult.summary.executable,
    };
    modelSummary = adapterOutput.modelVerification;
    usageSummary = adapterOutput.usage;
    costSummary = adapterOutput.cost;
    textResponse = adapterOutput.textResponse;
    permissionDenials = adapterOutput.permissionDenials;
    warnings = adapterOutput.warnings ?? [];
    executionDiagnostics = adapterOutput.diagnostics ?? null;
    stages.textResponseSucceeded = adapterOutput.textResponseSucceeded;

    const persistActorLogs = async (): Promise<void> => {
      await writeEvidenceText(
        path.join(runDir, "actor.stdout.log"),
        adapterOutput.processResult.stdout,
        runtimeSecrets,
      );
      evidence.actorStdoutPath = toRelativeEvidencePath(runId, "actor.stdout.log");
      await writeEvidenceText(
        path.join(runDir, "actor.stderr.log"),
        adapterOutput.processResult.stderr,
        runtimeSecrets,
      );
      evidence.actorStderrPath = toRelativeEvidencePath(runId, "actor.stderr.log");
    };

    // Step 4: Protect writer lock BEFORE any potentially failing evidence IO if exit is unconfirmed.
    if (!adapterOutput.processResult.summary.exitConfirmed || adapterOutput.outcome === "unconfirmed_exit") {
      return await blockOnUnconfirmedExit(
        adapterOutput.processResult.summary.pid,
        executionMode === "mock" ? "Mock actor" : "Agent CLI",
        persistActorLogs,
      );
    }
    await persistActorLogs();

    let latestAfterSnapshot: WorkspaceSnapshot | null = null;
    const captureAndSaveDiff = async (): Promise<WorkspaceDiffSummary> => {
      const afterSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
      latestAfterSnapshot = afterSnapshot;
      const computed = computeWorkspaceDiff(
        beforeSnapshot,
        afterSnapshot,
        fixture.allowedPaths,
        runtimeSecrets,
      );
      const persistedDiffText = redactText(computed.diffText, runtimeSecrets);
      await writeFile(path.join(runDir, "workspace.diff"), persistedDiffText, "utf8");
      const diffRelPath = toRelativeEvidencePath(runId, "workspace.diff");
      evidence.diffPath = diffRelPath;
      const summaryWithPath: WorkspaceDiffSummary = {
        ...computed.summary,
        diffPath: diffRelPath,
      };
      changes = summaryWithPath;
      candidateArtifactState.value = {
        diffSha256: createHash("sha256").update(persistedDiffText, "utf8").digest("hex"),
        candidateSnapshotSha256: computeWorkspaceSnapshotDigest(afterSnapshot),
        allowedPaths: [...fixture.allowedPaths],
        changedFiles: [...computed.summary.changedFiles],
        verifiedByCandidateAssertions: false,
        verifiedByCleanReplay: false,
      };
      return summaryWithPath;
    };

    await hooks?.afterActorExit?.();

    if (adapterOutput.outcome === "identity_mismatch") {
      return await finalize(
        "blocked",
        "executable_identity_changed",
        adapterOutput.errorMessage ??
          "CLI executable identity changed between preflight and execution; run blocked.",
      );
    }

    if (adapterOutput.outcome === "spawn_error") {
      const isMissing = adapterOutput.processResult.summary.spawnErrorCode === "ENOENT";
      return await finalize(
        "failed",
        isMissing ? "executable_not_found" : "spawn_error",
        adapterOutput.errorMessage ?? "Failed to spawn adapter executable.",
      );
    }

    if (adapterOutput.outcome === "timed_out") {
      await captureAndSaveDiff();
      return await finalize(
        "timed_out",
        "timed_out",
        adapterOutput.errorMessage ?? "Adapter execution timed out.",
      );
    }

    if (adapterOutput.outcome === "cancelled" || isCancelled()) {
      await captureAndSaveDiff();
      return await finalize(
        "cancelled",
        "cancelled",
        adapterOutput.outcome === "cancelled"
          ? (adapterOutput.errorMessage ?? "Adapter execution was cancelled.")
          : "Run was cancelled after adapter exited; candidate verification was skipped.",
      );
    }

    if (adapterOutput.outcome === "permission_denied") {
      await captureAndSaveDiff();
      return await finalize(
        "failed",
        "permission_denied",
        adapterOutput.errorMessage ?? "Adapter reported tool permission denials.",
      );
    }

    if (adapterOutput.outcome === "corrupted_output") {
      await captureAndSaveDiff();
      return await finalize(
        "failed",
        "corrupted_output",
        adapterOutput.errorMessage ?? "Adapter emitted corrupted or schema-invalid output.",
      );
    }

    if (adapterOutput.outcome === "failed") {
      await captureAndSaveDiff();
      return await finalize(
        "failed",
        resolveAdapterFailedFailureCode(adapterOutput),
        adapterOutput.errorMessage ?? "Adapter execution failed.",
      );
    }

    // Step 5: Inspect workspace changes against orchestrator's trusted allowedPaths.
    const diffSummary = await captureAndSaveDiff();

    if (diffSummary.symlinkViolations.length > 0) {
      return await finalize(
        "failed",
        "symlink_escape",
        `Rejected symlink escape/violation in workspace: ${diffSummary.symlinkViolations.join("; ")}`,
      );
    }

    if (diffSummary.unauthorizedPaths.length > 0) {
      return await finalize(
        "failed",
        "out_of_bounds_modification",
        `Rejected unauthorized file modifications outside allowedPaths (${diffSummary.allowedPaths.join(", ")}): ${diffSummary.unauthorizedPaths.join(", ")}`,
      );
    }

    stages.codeModificationSucceeded = diffSummary.changedFiles.length > 0;

    await hooks?.beforeCandidateVerify?.();
    if (isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled before candidate verification started.",
      );
    }

    // Step 6: Run external independent assertions against the candidate workspace.
    const candidateOutcome = await runIndependentAssertions({
      phase: "candidate",
      targetFilePath: fixture.targetFilePath,
      cwd: fixture.rootDir,
      killGraceMs: profile.policy.killGraceMs,
      confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(params.simulateZeroTests === true ? { simulateZeroTests: true } : {}),
      ...(hooks?.candidateConfirmExitProbe !== undefined
        ? { confirmExitProbe: hooks.candidateConfirmExitProbe }
        : {}),
    });
    candidateAssertions = candidateOutcome.result;
    const persistCandidateEvidence = async (): Promise<void> => {
      await writeJsonFile(
        path.join(runDir, "candidate-verifier.json"),
        candidateOutcome,
        runtimeSecrets,
      );
      evidence.candidateVerifierPath = toRelativeEvidencePath(runId, "candidate-verifier.json");
    };

    if (!candidateOutcome.exitConfirmed) {
      return await blockOnUnconfirmedExit(
        candidateOutcome.pid,
        "Candidate verifier",
        persistCandidateEvidence,
      );
    }
    await persistCandidateEvidence();

    await hooks?.afterCandidateVerify?.();
    if (candidateOutcome.cancelled || candidateOutcome.result.status === "cancelled" || isCancelled()) {
      return await finalize(
        "cancelled",
        "cancelled",
        "Run was cancelled during or after candidate verification.",
      );
    }

    if (candidateOutcome.result.status === "zero_tests") {
      return await finalize(
        "failed",
        "zero_tests",
        candidateOutcome.result.error ??
          "Verifier exited 0 without executing any tests; zero tests cannot pass.",
      );
    }

    if (candidateOutcome.result.status === "error") {
      return await finalize(
        "failed",
        "verifier_error",
        candidateOutcome.result.error ?? "Independent assertion verifier encountered an error.",
      );
    }

    if (candidateOutcome.result.status === "failed") {
      const failedNames = candidateOutcome.result.cases
        .filter((testCase) => !testCase.passed)
        .map((testCase) => testCase.name)
        .join(", ");
      const claimNote =
        actorClaim !== null
          ? `, overriding actor claim (${actorClaim.claimedStatus})`
          : " (overriding agent text response)";
      return await finalize(
        "failed",
        "assertion_failed",
        `Independent assertions failed (${String(candidateOutcome.result.failedTests)}/${String(candidateOutcome.result.totalTests)} failed: ${failedNames})${claimNote}.`,
      );
    }

    if (diffSummary.changedFiles.length === 0) {
      return await finalize(
        "failed",
        "no_approved_changes",
        "Candidate assertions passed without any approved file changes recorded in workspace diff.",
      );
    }

    if (adapter.source === "mock" && actorClaim !== null && actorClaim.claimedStatus !== "completed") {
      return await finalize(
        "failed",
        "non_zero_exit",
        `Actor claimed status "${actorClaim.claimedStatus}" despite passing assertions.`,
      );
    }

    stages.taskVerificationSucceeded = true;
    if (candidateArtifactState.value !== null) {
      candidateArtifactState.value = {
        ...candidateArtifactState.value,
        verifiedByCandidateAssertions: true,
      };
    }

    // Step 7 (V01-B1): Re-apply approved candidate diff onto a fresh clean copy and re-verify independently.
    if (params.mode === "v01b_adapter") {
      await hooks?.beforeCleanReplayVerify?.();
      if (isCancelled()) {
        return await finalize(
          "cancelled",
          "cancelled",
          "Run was cancelled before clean-copy replay verification.",
        );
      }

      const cleanFixture = await createDisposableFixture();
      cleanReplayRootDir = cleanFixture.rootDir;
      if (latestAfterSnapshot === null) {
        return await finalize(
          "failed",
          "clean_replay_failed",
          "Missing candidate workspace snapshot required for clean-copy replay verification.",
        );
      }
      let persistedPatchText: string;
      try {
        persistedPatchText = await readFile(path.join(runDir, "workspace.diff"), "utf8");
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        return await finalize(
          "failed",
          "clean_replay_failed",
          `Failed to read persisted workspace.diff for clean-copy replay: ${redactText(detail, runtimeSecrets)}`,
        );
      }
      const patchReplay = await applyDeliveredPatchToCleanWorkspace({
        cleanRootDir: cleanFixture.rootDir,
        patchText: persistedPatchText,
        afterSnapshot: latestAfterSnapshot,
        trustedAllowedPaths: fixture.allowedPaths,
        timeoutMs: profile.policy.timeoutMs,
        killGraceMs: profile.policy.killGraceMs,
        confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        extraSecrets: runtimeSecrets,
      });
      if (!patchReplay.ok) {
        if (!patchReplay.exitConfirmed) {
          return await blockOnUnconfirmedExit(
            patchReplay.pid,
            "Clean-replay git apply",
          );
        }
        if (patchReplay.cancelled || isCancelled()) {
          return await finalize("cancelled", "cancelled", patchReplay.reason);
        }
        return await finalize("failed", "clean_replay_failed", patchReplay.reason);
      }

      const cleanOutcome = await runIndependentAssertions({
        phase: "clean_replay",
        targetFilePath: cleanFixture.targetFilePath,
        cwd: cleanFixture.rootDir,
        killGraceMs: profile.policy.killGraceMs,
        confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(params.simulateZeroTests === true ? { simulateZeroTests: true } : {}),
        ...(hooks?.cleanReplayConfirmExitProbe !== undefined
          ? { confirmExitProbe: hooks.cleanReplayConfirmExitProbe }
          : {}),
      });
      cleanReplayAssertions = cleanOutcome.result;
      const persistCleanReplayEvidence = async (): Promise<void> => {
        await writeJsonFile(
          path.join(runDir, "clean-replay-verifier.json"),
          cleanOutcome,
          runtimeSecrets,
        );
        evidence.cleanReplayVerifierPath = toRelativeEvidencePath(
          runId,
          "clean-replay-verifier.json",
        );
      };

      if (!cleanOutcome.exitConfirmed) {
        return await blockOnUnconfirmedExit(
          cleanOutcome.pid,
          "Clean-replay verifier",
          persistCleanReplayEvidence,
        );
      }
      await persistCleanReplayEvidence();

      if (cleanOutcome.cancelled || cleanOutcome.result.status === "cancelled" || isCancelled()) {
        return await finalize(
          "cancelled",
          "cancelled",
          "Run was cancelled during clean-copy replay verification.",
        );
      }
      if (cleanOutcome.result.status === "zero_tests") {
        return await finalize(
          "failed",
          "zero_tests",
          cleanOutcome.result.error ??
            "Clean-copy replay verifier executed zero assertions; cannot pass.",
        );
      }
      if (cleanOutcome.result.status !== "passed") {
        return await finalize(
          "failed",
          "clean_replay_failed",
          cleanOutcome.result.error ??
            "Clean-copy replay verification failed after re-applying approved diff.",
        );
      }
      stages.cleanReplaySucceeded = true;
      if (candidateArtifactState.value !== null) {
        candidateArtifactState.value = {
          ...candidateArtifactState.value,
          verifiedByCleanReplay: true,
        };
      }

      // Step 8 (V01-B1): Enforce valid text response independently of code modification & verification.
      if (!stages.textResponseSucceeded) {
        return await finalize(
          "failed",
          "invalid_text_response",
          "Agent produced a missing, blank, or invalid text response; run cannot pass despite code modifications or passing independent assertions.",
        );
      }

      // Step 9 (V01-B1/C1): Unified model identity & upstream verification policy.
      const modelIdentityCheck = evaluateRoleModelIdentityPolicy({
        role: profile.role,
        adapterSource: adapter.source,
        profile,
        model: modelSummary,
      });
      if (!modelIdentityCheck.ok) {
        return await finalize(
          modelIdentityCheck.status,
          modelIdentityCheck.failureCode,
          modelIdentityCheck.reason,
        );
      }
    }

    return await finalize("passed", null, null);
  } finally {
    if (fixtureRootDir !== null && !preserveFixture) {
      await cleanupDisposableFixture(fixtureRootDir).catch(() => {
        // Best-effort cleanup of disposable temp dir
      });
    }
    if (cleanReplayRootDir !== null && !preserveFixture) {
      await cleanupDisposableFixture(cleanReplayRootDir).catch(() => {
        // Best-effort cleanup of clean replay temp dir
      });
    }
    if (isolatedConfigDir !== null && !preserveFixture) {
      await cleanupIsolatedConfigDir(isolatedConfigDir).catch(() => {
        // Best-effort cleanup of isolated config dir
      });
    }
    if (shouldReleaseLock) {
      await releaseWriterLock(evidenceBaseDir, lockLease).catch(() => {
        // Best-effort owner-checked lock release
      });
    }
  }
}

export async function runOfflineTask(options: OfflineRunOptions = {}): Promise<RunReport> {
  const profile = createDefaultMockProfile({
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.confirmExitTimeoutMs !== undefined
      ? { confirmExitTimeoutMs: options.confirmExitTimeoutMs }
      : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  });
  return executeManagedRun({
    mode: "v01a_compat",
    profile,
    adapter: new MockAdapter(),
    evidenceBaseDir: options.evidenceBaseDir ?? getDefaultEvidenceBaseDir(),
    ...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
    ...(options.scenario !== undefined ? { mockScenario: options.scenario } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.simulateZeroTests !== undefined
      ? { simulateZeroTests: options.simulateZeroTests }
      : {}),
    explicitRealExecutionAuthorized: false,
  });
}

export async function runOfflineTaskForTest(
  options: OfflineRunOptions = {},
  hooks: InternalTestHooks = {},
): Promise<RunReport> {
  const profile = createDefaultMockProfile({
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.confirmExitTimeoutMs !== undefined
      ? { confirmExitTimeoutMs: options.confirmExitTimeoutMs }
      : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  });
  return executeManagedRun({
    mode: "v01a_compat",
    profile,
    adapter: new MockAdapter(),
    evidenceBaseDir: options.evidenceBaseDir ?? getDefaultEvidenceBaseDir(),
    ...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
    ...(options.scenario !== undefined ? { mockScenario: options.scenario } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.simulateZeroTests !== undefined
      ? { simulateZeroTests: options.simulateZeroTests }
      : {}),
    explicitRealExecutionAuthorized: false,
    hooks,
  });
}

export async function runAgentTask(options: AgentRunOptions): Promise<RunReport> {
  const adapter = options.adapter ?? createExecutionAdapter(options.profile.tool.kind);
  return executeManagedRun({
    mode: "v01b_adapter",
    profile: options.profile,
    adapter,
    evidenceBaseDir: options.evidenceBaseDir ?? getDefaultEvidenceBaseDir(),
    ...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
    ...(options.mockScenario !== undefined ? { mockScenario: options.mockScenario } : {}),
    ...(options.designReportPath !== undefined
      ? { designReportPath: options.designReportPath }
      : {}),
    ...(options.designReport !== undefined ? { designReport: options.designReport } : {}),
    ...(options.frozenRequirement !== undefined
      ? { frozenRequirement: options.frozenRequirement }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.simulateZeroTests !== undefined
      ? { simulateZeroTests: options.simulateZeroTests }
      : {}),
    // Fail-closed default: caller must explicitly authorize real execution.
    explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
  });
}

export async function runAgentTaskForTest(
  options: AgentRunOptions,
  hooks: AgentInternalTestHooks = {},
): Promise<RunReport> {
  const adapter = options.adapter ?? createExecutionAdapter(options.profile.tool.kind);
  return executeManagedRun({
    mode: "v01b_adapter",
    profile: options.profile,
    adapter,
    evidenceBaseDir: options.evidenceBaseDir ?? getDefaultEvidenceBaseDir(),
    ...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
    ...(options.mockScenario !== undefined ? { mockScenario: options.mockScenario } : {}),
    ...(options.designReportPath !== undefined
      ? { designReportPath: options.designReportPath }
      : {}),
    ...(options.designReport !== undefined ? { designReport: options.designReport } : {}),
    ...(options.frozenRequirement !== undefined
      ? { frozenRequirement: options.frozenRequirement }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.simulateZeroTests !== undefined
      ? { simulateZeroTests: options.simulateZeroTests }
      : {}),
    // Fail-closed default: caller must explicitly authorize real execution.
    explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
    hooks,
  });
}

function resolveReportReadPath(runIdOrPath: string, evidenceBaseDir: string): string {
  if (SAFE_RUN_ID_PATTERN.test(runIdOrPath)) {
    return path.join(path.resolve(evidenceBaseDir), runIdOrPath, "report.json");
  }
  if (runIdOrPath.endsWith(".json")) {
    // Allow passing the CLI-emitted relative report path directly (e.g., <runId>/report.json).
    if (isSafeRelativePosixPath(runIdOrPath)) {
      const segments = runIdOrPath.split("/");
      const runIdSegment = segments[0];
      if (
        segments.length === 2 &&
        runIdSegment !== undefined &&
        SAFE_RUN_ID_PATTERN.test(runIdSegment) &&
        segments[1] === "report.json"
      ) {
        return resolveEvidencePath(evidenceBaseDir, runIdOrPath);
      }
    }
    // Reject run-prefixed traversal attempts such as run-1/../../secret.json.
    if (runIdOrPath.startsWith("run-") && (runIdOrPath.includes("..") || runIdOrPath.includes("\\"))) {
      throw new Error(`Unsafe report path rejected: ${redactText(runIdOrPath)}`);
    }
    return path.resolve(runIdOrPath);
  }
  throw new Error(`Invalid runId format: ${runIdOrPath}`);
}

export async function readRunReport(
  runIdOrPath: string,
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
  constraints?: RunReportValidationConstraints,
): Promise<RunReport> {
  const reportPath = resolveReportReadPath(runIdOrPath, evidenceBaseDir);

  const content = await readFile(reportPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Report file is not valid JSON: ${reportPath}`);
  }
  const normalized = normalizeLegacyV01B1Report(normalizeLegacyReportEvidence(parsed));
  if (!isRunReport(normalized, constraints)) {
    throw new Error(`File does not match V01-A RunReport schema (or V01-B1/B2): ${reportPath}`);
  }
  return sanitizeRunReport(normalized);
}

export async function listRunIds(
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
): Promise<string[]> {
  const resolved = path.resolve(evidenceBaseDir);
  let entries: string[];
  try {
    entries = await readdir(resolved);
  } catch {
    return [];
  }
  return entries.filter((name) => name.startsWith("run-")).sort();
}
