import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterInternalHooks, ExecutionAdapter } from "../adapters/adapter.js";
import {
  evaluateRoleModelIdentityPolicy,
  resolveAdapterFailedFailureCode,
} from "../adapters/adapterCommon.js";
import { ClaudeCodeAdapter } from "../adapters/claudeCodeAdapter.js";
import { CodexCliAdapter } from "../adapters/codexCliAdapter.js";
import { resolveParticipantCanonicalFamily } from "./crossModelIndependence.js";
import {
  collectRuntimeSensitiveValues,
  resolveEffectiveBillingMode,
  type ExecutionProfile,
} from "../config/executionConfig.js";
import {
  cleanupDisposableFixture,
  createDisposableFixture,
  rejectRealRepositoryPath,
} from "../scenarios/fixture.js";
import { MockAdapter } from "../adapters/mockAdapter.js";
import { isProcessGroupAlive } from "../adapters/processExecutor.js";
import {
  redactText,
  resolveEvidencePath,
  sanitizeDesignReport,
  sanitizeThrownError,
  toRelativeEvidencePath,
} from "../security/redaction.js";
import { validateRoleExecutionPolicy } from "./rolePermissions.js";
import { ISOLATION_NOTICE } from "../orchestration/runner.js";
import {
  isDesignReport,
  isSafeRelativePosixPath,
  isStructuredDesignOutput,
  SAFE_RUN_ID_PATTERN,
  type AdapterName,
  type CostSummary,
  type DesignEvidencePaths,
  type DesignReadinessState,
  type DesignReport,
  type ExecutionMode,
  type FailureCode,
  type IsolationReportSummary,
  type ModelVerificationSummary,
  type ProcessExecutionSummary,
  type ReviewerReadOnlyCheckSummary,
  type RoleParticipantSummary,
  type RunStatus,
  type StructuredDesignOutput,
  type UsageSummary,
} from "../types.js";
import { captureWorkspaceSnapshot, computeWorkspaceDiff } from "../workspace/workspaceDiff.js";
import {
  acquireWriterLock,
  markWriterBlockedUnconfirmedExit,
  releaseWriterLock,
} from "../storage/writerLock.js";

const ISOLATED_DESIGNER_CONFIG_PREFIX = "soloforge-v01c-designer-config-";

export const DEFAULT_DESIGN_PROJECT_GUIDELINES = [
  "1. Keep changes strictly scoped to the approved fixture target (src/tags.mjs) without introducing external dependencies.",
  "2. Preserve existing function signatures, input validation (TypeError on non-array), and deterministic behavior.",
  "3. Every ready design MUST define explicit numbered acceptance criteria (AC-1, AC-2, ...) that can be objectively verified.",
  "4. When key product requirements are ambiguous or conflicting, return status=needs_clarification with openQuestions; NEVER decide on behalf of the user.",
  "5. Designer role is strictly READ-ONLY and must never modify, create, or delete workspace files.",
].join("\n");

export const DESIGN_OUTPUT_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "requirementSummary",
    "technicalPlan",
    "modificationScope",
    "nonGoals",
    "risks",
    "openQuestions",
    "acceptanceCriteria",
  ],
  properties: {
    status: {
      type: "string",
      enum: ["ready", "needs_clarification"],
    },
    requirementSummary: {
      type: "string",
      minLength: 1,
    },
    technicalPlan: {
      type: "string",
      minLength: 1,
    },
    modificationScope: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    nonGoals: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    risks: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    openQuestions: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    acceptanceCriteria: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "description", "verificationMethod"],
        properties: {
          id: { type: "string", minLength: 1, pattern: "^[A-Z]{2,10}-[1-9][0-9]*$" },
          description: { type: "string", minLength: 1 },
          verificationMethod: { type: ["string", "null"] },
        },
      },
    },
  },
};

export interface DesignAnalysisOptions {
  readonly designerProfile: ExecutionProfile;
  readonly requirement?: string;
  readonly projectGuidelines?: string;
  readonly evidenceBaseDir?: string;
  readonly repoPath?: string;
  readonly signal?: AbortSignal;
  readonly designerEnvSource?: NodeJS.ProcessEnv;
  readonly explicitRealExecutionAuthorized?: boolean;
}

export interface DesignTestHooks {
  readonly adapterHooks?: AdapterInternalHooks;
}

function createDesignId(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  const suffix = randomUUID().slice(0, 8);
  return `design-${stamp}-${suffix}`;
}

function resolveDefaultEvidenceBaseDir(): string {
  return path.resolve(process.cwd(), ".soloforge", "runs");
}

function createDesignerAdapter(name: AdapterName): ExecutionAdapter {
  switch (name) {
    case "codex_cli":
      return new CodexCliAdapter();
    case "claude_code_cli":
      return new ClaudeCodeAdapter();
    case "mock":
      return new MockAdapter();
  }
}

export function parseStructuredDesignOutput(
  rawText: string | null,
): StructuredDesignOutput | null {
  if (rawText === null) {
    return null;
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as Record<string, unknown>)["acceptanceCriteria"])
  ) {
    const rawRecord = parsed as Record<string, unknown>;
    const normalizedCriteria = (rawRecord["acceptanceCriteria"] as unknown[]).map((item) => {
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (rec["verificationMethod"] === null) {
          const copy: Record<string, unknown> = { ...rec };
          delete copy["verificationMethod"];
          return copy;
        }
      }
      return item;
    });
    parsed = {
      ...rawRecord,
      acceptanceCriteria: normalizedCriteria,
    };
  }
  if (!isStructuredDesignOutput(parsed)) {
    return null;
  }
  return {
    status: parsed.status,
    requirementSummary: parsed.requirementSummary.trim(),
    technicalPlan: parsed.technicalPlan.trim(),
    modificationScope: parsed.modificationScope.map((item) => item.trim()),
    nonGoals: parsed.nonGoals.map((item) => item.trim()),
    risks: parsed.risks.map((item) => item.trim()),
    openQuestions: parsed.openQuestions.map((item) => item.trim()),
    acceptanceCriteria: parsed.acceptanceCriteria.map((criterion) => ({
      id: criterion.id.trim(),
      description: criterion.description.trim(),
      ...(criterion.verificationMethod !== undefined
        ? { verificationMethod: criterion.verificationMethod.trim() }
        : {}),
    })),
  };
}

function buildDesignPrompt(params: {
  readonly requirement: string;
  readonly projectGuidelines: string;
  readonly baselineFiles: readonly string[];
}): string {
  return [
    "You are SoloForge's READ-ONLY Product & Technical Designer.",
    "Do NOT modify, create, or delete any files in the workspace. Inspect the existing codebase read-only to assess feasibility and impact scope.",
    "If the requirement contains critical ambiguities or conflicting expectations, you MUST return status=\"needs_clarification\" with concrete openQuestions and MUST NOT decide on behalf of the user.",
    "If the requirement is clear and ready for implementation, you MUST return status=\"ready\" with explicit numbered acceptanceCriteria (e.g. AC-1, AC-2, ...).",
    "",
    "## Raw Requirement",
    params.requirement,
    "",
    "## Project Guidelines",
    params.projectGuidelines,
    "",
    "## Code Baseline Files",
    params.baselineFiles.length > 0
      ? params.baselineFiles.map((filePath) => `- ${filePath}`).join("\n")
      : "(no files listed)",
    "",
    "## Required Output Format",
    "Respond with ONLY a single valid JSON object (no markdown fences, no surrounding prose) matching this schema:",
    JSON.stringify(
      {
        status: "ready | needs_clarification",
        requirementSummary: "clear specification of the requirement",
        technicalPlan: "feasible technical design based on existing code baseline",
        modificationScope: ["src/tags.mjs"],
        nonGoals: ["explicitly out-of-scope items"],
        risks: ["identified technical or compatibility risks"],
        openQuestions: ["unresolved questions requiring user decision, empty if ready"],
        acceptanceCriteria: [
          {
            id: "AC-1",
            description: "concrete verifiable acceptance criterion",
            verificationMethod: "automated unit test or inspection",
          },
        ],
      },
      null,
      2,
    ),
  ].join("\n");
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function runDesignAnalysisInternal(
  options: DesignAnalysisOptions,
  testHooks?: DesignTestHooks,
): Promise<DesignReport> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const designId = createDesignId();
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? resolveDefaultEvidenceBaseDir());
  const designDir = path.join(evidenceBaseDir, designId);
  await mkdir(designDir, { recursive: true });

  const profile = options.designerProfile;
  const envSource = options.designerEnvSource ?? process.env;
  const runtimeSecrets = collectRuntimeSensitiveValues(profile.connection, envSource);
  const adapter = createDesignerAdapter(profile.tool.kind);
  const reportPath = path.join(designDir, "report.json");
  const initialExecutionMode: ExecutionMode =
    adapter.source === "mock"
      ? "mock"
      : testHooks?.adapterHooks?.fakeCliInvocation !== undefined
        ? "fake_cli"
        : "real_cli";

  let requirementText =
    options.requirement?.trim() ||
    "Fix removeEmptyTags(tags) in src/tags.mjs so it drops empty and whitespace-only string tags while keeping original non-empty string values, order, and TypeError validation.";
  const projectGuidelines =
    options.projectGuidelines?.trim() || DEFAULT_DESIGN_PROJECT_GUIDELINES;
  let baselineFiles: readonly string[] = [];

  let designerExecution: ProcessExecutionSummary | null = null;
  let designerStdoutPath: string | null = null;
  let designerStderrPath: string | null = null;
  let designerPromptPath: string | null = null;
  let readOnlyCheck: ReviewerReadOnlyCheckSummary | null = null;
  let parsedDesign: StructuredDesignOutput | null = null;
  let permissionDenials: readonly string[] = [];
  let warnings: readonly string[] = [];
  let designerCliVersion: string | null = null;
  let designerExecutionMode: ExecutionMode = initialExecutionMode;
  let designerModel: ModelVerificationSummary = {
    requestedModel: profile.model.requestedModel || null,
    returnedModel: null,
    verifiedUpstreamModel: null,
    expectedModelFamily: profile.model.expectedModelFamily,
    verificationStatus: adapter.source === "mock" ? "not_applicable" : "unverified_missing_model",
    verificationReason:
      adapter.source === "mock"
        ? "Offline deterministic mock test double (not AI)."
        : "Designer process was not launched.",
  };
  let designerUsage: UsageSummary = {
    cliLaunchCount: 0,
    conversationTurns: null,
    apiRequestCount: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    totalTokens: null,
    source: adapter.source === "mock" ? "not_applicable" : "unknown",
  };
  const designerBillingMode = resolveEffectiveBillingMode(profile.connection);
  let designerCost: CostSummary = {
    totalUsd: null,
    currency: "USD",
    source: adapter.source === "mock" ? "not_applicable" : "unknown",
    costBasis: adapter.source === "mock" ? "not_applicable" : "unknown",
    billingMode: designerBillingMode,
    cliReportedUsd: null,
    budgetCapUsd: profile.policy.maxBudgetUsd,
    hardCapEnforced: false,
  };
  let designerIsolation: IsolationReportSummary = {
    requestedMode: profile.policy.isolationMode,
    effectiveMode:
      profile.policy.isolationMode === "strict_isolated" ? "blocked" : "supervised_degraded",
    cliPermissionRestrictionsEnforced: false,
    osSandboxEnforced: false,
    osSandboxAppliesToActor: false,
    osSandboxAppliesToCandidateVerification: false,
    gaps: [
      "OS-level process/filesystem/network sandboxing is not enforced in V01-C1.",
    ],
  };

  const finalize = async (
    status: RunStatus,
    designReadiness: DesignReadinessState,
    failureCode: FailureCode | null,
    orchestratorDecision: string,
    sanitizedError: string | null,
  ): Promise<DesignReport> => {
    const finishedMs = Date.now();
    const finishedAt = new Date(finishedMs).toISOString();
    const durationMs = Math.max(0, finishedMs - startedMs);
    const effectiveDesignerCost: CostSummary =
      designerCost.billingMode !== undefined
        ? designerCost
        : { ...designerCost, billingMode: designerBillingMode };
    const designerParticipant: RoleParticipantSummary = {
      role: "designer",
      runId: designId,
      adapterName: adapter.name,
      cliVersion: designerCliVersion,
      executionMode: designerExecutionMode,
      isAi: designerExecutionMode === "real_cli",
      connectionName: profile.connection.name,
      connectionProvider: profile.connection.provider,
      authType: profile.connection.authType,
      billingMode: effectiveDesignerCost.billingMode ?? designerBillingMode,
      model: designerModel,
      canonicalModelFamily: resolveParticipantCanonicalFamily(designerModel),
      usage: designerUsage,
      cost: effectiveDesignerCost,
      durationMs,
    };
    const evidence: DesignEvidencePaths = {
      designDir: designId,
      reportPath: toRelativeEvidencePath(designId, "report.json"),
      designerStdoutPath,
      designerStderrPath,
      designerPromptPath,
    };
    const report: DesignReport = {
      schemaVersion: "v01-c.1",
      designId,
      status,
      designReadiness,
      failureCode,
      startedAt,
      finishedAt,
      durationMs,
      isolationNotice: ISOLATION_NOTICE,
      workspaceMode: "disposable_temp_fixture",
      requirement: requirementText,
      projectGuidelines,
      baselineFiles,
      orchestratorDecision,
      designer: designerParticipant,
      designerExecution,
      designerIsolation,
      readOnlyCheck,
      design: parsedDesign,
      permissionDenials,
      ...(warnings.length > 0 ? { warnings } : {}),
      sanitizedError,
      evidence,
    };
    const sanitized = sanitizeDesignReport(report, runtimeSecrets);
    if (!isDesignReport(sanitized)) {
      throw new Error(
        `Internal invariant violation: generated DesignReport failed schema validation (status=${report.status}, designReadiness=${report.designReadiness}, failureCode=${String(report.failureCode)}).`,
      );
    }
    await writeJsonFile(reportPath, sanitized);
    return sanitized;
  };

  // 1. Real repository boundary check.
  try {
    rejectRealRepositoryPath(options.repoPath);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return finalize("blocked", "not_ready", "real_repo_rejected", `Blocked: ${msg}`, msg);
  }

  // 2. Role permission matrix enforcement (tool-agnostic, independent of prompt wording).
  const rolePolicyCheck = validateRoleExecutionPolicy(profile, "designer");
  if (!rolePolicyCheck.ok) {
    return finalize(
      "blocked",
      "not_ready",
      rolePolicyCheck.failureCode,
      `Blocked: ${rolePolicyCheck.message}`,
      rolePolicyCheck.message,
    );
  }

  // 3. Explicit dual authorization gate for external CLI execution.
  if (adapter.source !== "mock") {
    if (!profile.policy.allowRealExecution || options.explicitRealExecutionAuthorized !== true) {
      const msg =
        "External Designer CLI execution is disabled by default. Both policy.allowRealExecution=true and explicitRealExecutionAuthorized=true (--allow-real-execution) are required.";
      return finalize(
        "blocked",
        "not_ready",
        "real_execution_unauthorized",
        `Blocked: ${msg}`,
        msg,
      );
    }
    if (!profile.policy.allowSendRepoContent) {
      const msg =
        "Sending fixture/design content to external model endpoints is disabled (policy.allowSendRepoContent=false).";
      return finalize(
        "blocked",
        "not_ready",
        "real_execution_unauthorized",
        `Blocked: ${msg}`,
        msg,
      );
    }
  }

  if (options.signal?.aborted) {
    const msg = "Design analysis was cancelled before execution started.";
    return finalize("cancelled", "not_ready", "cancelled", `Cancelled: ${msg}`, msg);
  }

  // 4. Unified writer lock before any subprocess launch.
  const lockResult = await acquireWriterLock(evidenceBaseDir, designId);
  if (!lockResult.acquired) {
    return finalize(
      "blocked",
      "not_ready",
      lockResult.failureCode,
      `Blocked: ${lockResult.reason}`,
      lockResult.reason,
    );
  }
  const lockLease = lockResult.lease;
  let shouldReleaseLock = true;
  let workspaceRootDir: string | null = null;
  let isolatedConfigDir: string | null = null;
  let preserveWorkspace = false;

  const blockOnUnconfirmedExit = async (
    pid: number | null,
    stageLabel: string,
    persistEvidence?: () => Promise<void>,
  ): Promise<DesignReport> => {
    shouldReleaseLock = false;
    if (pid !== null && isProcessGroupAlive(pid)) {
      preserveWorkspace = true;
    }
    const reason = `${stageLabel} process exit could not be confirmed for design ${designId} (pid=${String(pid)}). Subsequent runs are blocked until manual verification clears the writer lock.`;
    const updateResult = await markWriterBlockedUnconfirmedExit(
      evidenceBaseDir,
      lockLease,
      pid,
      reason,
    );
    if (!updateResult.updated) {
      throw new Error(
        `Failed to persist unconfirmed-exit writer lock state for design ${designId}: ${updateResult.reason}.`,
      );
    }
    if (persistEvidence !== undefined) {
      await persistEvidence();
    }
    return finalize("blocked", "not_ready", "exit_unconfirmed", `Blocked: ${reason}`, reason);
  };

  try {
    // 5. Offline preflight under writer lock.
    const preflightResult = await adapter.preflight(profile, {
      killGraceMs: profile.policy.killGraceMs,
      confirmExitTimeoutMs: profile.policy.confirmExitTimeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      envSource,
      ...(testHooks?.adapterHooks !== undefined ? { internalHooks: testHooks.adapterHooks } : {}),
    });
    designerExecutionMode = preflightResult.executionMode;
    designerCliVersion = preflightResult.cliVersion;
    designerIsolation = {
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
    if (preflightResult.unconfirmedExit !== null) {
      return await blockOnUnconfirmedExit(
        preflightResult.unconfirmedExit.pid,
        preflightResult.unconfirmedExit.stageLabel,
      );
    }
    if (preflightResult.status === "cancelled" || options.signal?.aborted) {
      const msg = "Design analysis was cancelled during offline preflight.";
      return await finalize("cancelled", "not_ready", "cancelled", `Cancelled: ${msg}`, msg);
    }
    if (preflightResult.status !== "ready") {
      const detail =
        preflightResult.issues.map((issue) => `${issue.code}: ${issue.message}`).join("; ") ||
        `Offline preflight failed with status=${preflightResult.status}.`;
      const failureCode: FailureCode =
        preflightResult.issues.some((i) => i.code === "role_not_implemented")
          ? "role_not_implemented"
          : preflightResult.issues.some(
                (i) => i.code === "role_permission_violation" || i.code === "role_mismatch",
              )
            ? "role_permission_violation"
            : preflightResult.issues.some((i) => i.code === "untrusted_executable")
              ? "untrusted_executable"
              : preflightResult.issues.some((i) => i.code === "isolation_unsupported")
                ? "isolation_unsupported"
                : "preflight_failed";
      return await finalize("blocked", "not_ready", failureCode, `Blocked: ${detail}`, detail);
    }

    // 6. Create clean disposable fixture baseline & fresh isolated config dir.
    const fixture = await createDisposableFixture();
    workspaceRootDir = fixture.rootDir;
    if (options.requirement === undefined || options.requirement.trim().length === 0) {
      requirementText = fixture.taskDescription;
    }
    const beforeSnapshot = await captureWorkspaceSnapshot(workspaceRootDir);
    baselineFiles = [...beforeSnapshot.files.keys()].sort();

    isolatedConfigDir = await mkdtemp(path.join(os.tmpdir(), ISOLATED_DESIGNER_CONFIG_PREFIX));
    const designPrompt = buildDesignPrompt({
      requirement: requirementText,
      projectGuidelines,
      baselineFiles,
    });
    const promptAbsPath = path.join(designDir, "designer.prompt.txt");
    await writeFile(promptAbsPath, redactText(designPrompt, runtimeSecrets), "utf8");
    designerPromptPath = toRelativeEvidencePath(designId, "designer.prompt.txt");

    if (options.signal?.aborted) {
      const msg = "Design analysis was cancelled before launching designer subprocess.";
      return await finalize("cancelled", "not_ready", "cancelled", `Cancelled: ${msg}`, msg);
    }

    // 7. Execute read-only Designer via configured adapter (decoupled from specific CLI).
    const adapterOutput = await adapter.execute({
      runId: designId,
      profile,
      workspaceDir: workspaceRootDir,
      isolatedConfigDir,
      allowedPaths: [],
      taskPrompt: designPrompt,
      outputSchema: DESIGN_OUTPUT_JSON_SCHEMA,
      preflightResult,
      envSource,
      explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(testHooks?.adapterHooks !== undefined ? { internalHooks: testHooks.adapterHooks } : {}),
    });

    designerExecutionMode = adapterOutput.executionMode;
    designerCliVersion = adapterOutput.cliVersion ?? designerCliVersion;
    designerExecution = adapterOutput.processResult.summary;
    designerModel = adapterOutput.modelVerification;
    designerUsage = adapterOutput.usage;
    designerCost = adapterOutput.cost;
    permissionDenials = [...adapterOutput.permissionDenials];
    warnings = [...(adapterOutput.warnings ?? [])];

    const persistDesignerLogs = async (): Promise<void> => {
      await writeFile(
        path.join(designDir, "designer.stdout.log"),
        redactText(adapterOutput.processResult.stdout, runtimeSecrets),
        "utf8",
      );
      await writeFile(
        path.join(designDir, "designer.stderr.log"),
        redactText(adapterOutput.processResult.stderr, runtimeSecrets),
        "utf8",
      );
      designerStdoutPath = toRelativeEvidencePath(designId, "designer.stdout.log");
      designerStderrPath = toRelativeEvidencePath(designId, "designer.stderr.log");
    };

    if (adapterOutput.outcome === "unconfirmed_exit" || !designerExecution.exitConfirmed) {
      return await blockOnUnconfirmedExit(
        designerExecution.pid,
        "Designer subprocess",
        persistDesignerLogs,
      );
    }
    await persistDesignerLogs();

    // 8. Enforce read-only invariant via before/after filesystem snapshot diff.
    const afterSnapshot = await captureWorkspaceSnapshot(workspaceRootDir);
    const diff = computeWorkspaceDiff(beforeSnapshot, afterSnapshot, []);
    const readOnlyIntact =
      diff.summary.changedFiles.length === 0 && afterSnapshot.symlinkViolations.length === 0;
    readOnlyCheck = {
      enforced: true,
      readOnlyIntact,
      changedFiles: diff.summary.changedFiles,
      addedFiles: diff.summary.addedFiles,
      modifiedFiles: diff.summary.modifiedFiles,
      deletedFiles: diff.summary.deletedFiles,
      symlinkViolations: afterSnapshot.symlinkViolations,
    };

    if (!readOnlyIntact) {
      const detail = `Designer violated read-only boundary: changedFiles=[${diff.summary.changedFiles.join(", ")}], symlinkViolations=[${afterSnapshot.symlinkViolations.join(", ")}].`;
      return await finalize(
        "blocked",
        "not_ready",
        "designer_workspace_modified",
        `Blocked: ${detail}`,
        detail,
      );
    }

    // 9. Handle subprocess / adapter outcomes.
    if (adapterOutput.outcome === "cancelled" || options.signal?.aborted) {
      const msg = adapterOutput.errorMessage ?? "Designer execution was cancelled.";
      return await finalize("cancelled", "not_ready", "cancelled", `Cancelled: ${msg}`, msg);
    }
    if (adapterOutput.outcome === "timed_out") {
      const msg = adapterOutput.errorMessage ?? "Designer execution timed out.";
      return await finalize("timed_out", "not_ready", "timed_out", `Timed out: ${msg}`, msg);
    }
    if (adapterOutput.outcome === "identity_mismatch") {
      const msg = adapterOutput.errorMessage ?? "Designer CLI executable identity changed.";
      return await finalize(
        "blocked",
        "not_ready",
        "executable_identity_changed",
        `Blocked: ${msg}`,
        msg,
      );
    }
    if (adapterOutput.outcome === "spawn_error") {
      const msg = adapterOutput.errorMessage ?? "Failed to spawn Designer CLI.";
      return await finalize("failed", "not_ready", "spawn_error", `Failed: ${msg}`, msg);
    }
    if (adapterOutput.outcome === "permission_denied") {
      const msg = adapterOutput.errorMessage ?? "Designer CLI reported permission denials.";
      return await finalize("failed", "not_ready", "permission_denied", `Failed: ${msg}`, msg);
    }
    if (adapterOutput.outcome === "corrupted_output") {
      const msg = adapterOutput.errorMessage ?? "Designer CLI returned corrupted JSONL output.";
      return await finalize("failed", "not_ready", "invalid_design_output", `Failed: ${msg}`, msg);
    }
    if (adapterOutput.outcome === "failed") {
      const msg = adapterOutput.errorMessage ?? "Designer CLI exited with an error.";
      const failureCode = resolveAdapterFailedFailureCode(adapterOutput);
      return await finalize("failed", "not_ready", failureCode, `Failed: ${msg}`, msg);
    }

    // 9b. Unified model identity & upstream verification policy.
    const modelIdentityCheck = evaluateRoleModelIdentityPolicy({
      role: "designer",
      adapterSource: adapter.source,
      profile,
      model: designerModel,
    });
    if (!modelIdentityCheck.ok) {
      return await finalize(
        modelIdentityCheck.status,
        "not_ready",
        modelIdentityCheck.failureCode,
        `${modelIdentityCheck.status === "blocked" ? "Blocked" : "Failed"}: ${modelIdentityCheck.reason}`,
        modelIdentityCheck.reason,
      );
    }

    // 10. Validate structured design output contract & readiness rules.
    if (!adapterOutput.textResponseSucceeded || adapterOutput.textResponse === null) {
      const msg =
        "Designer exited 0 but returned empty or missing structured design output; cannot mark ready.";
      return await finalize("failed", "not_ready", "invalid_design_output", `Failed: ${msg}`, msg);
    }

    parsedDesign = parseStructuredDesignOutput(adapterOutput.textResponse);
    if (parsedDesign === null) {
      const msg =
        "Designer output did not match required StructuredDesignOutput JSON schema (or contained invalid/duplicate acceptance criterion IDs).";
      return await finalize("failed", "not_ready", "invalid_design_output", `Failed: ${msg}`, msg);
    }

    if (parsedDesign.status === "needs_clarification") {
      if (parsedDesign.openQuestions.length === 0) {
        const msg =
          "Designer returned status=needs_clarification without specifying any openQuestions.";
        return await finalize(
          "failed",
          "not_ready",
          "invalid_design_output",
          `Failed: ${msg}`,
          msg,
        );
      }
      const msg = `Design requires user clarification (${String(parsedDesign.openQuestions.length)} open question(s)); Designer must not decide on behalf of the user.`;
      return await finalize(
        "blocked",
        "needs_clarification",
        "design_needs_clarification",
        `Needs clarification: ${msg}`,
        msg,
      );
    }

    // Critical gate: ready design MUST NOT leave unresolved openQuestions requiring user decision.
    if (parsedDesign.openQuestions.length > 0) {
      const msg = `Design claimed status=ready while ${String(parsedDesign.openQuestions.length)} open question(s) remain unresolved; blocking for user clarification (Designer must not decide on behalf of the user).`;
      return await finalize(
        "blocked",
        "needs_clarification",
        "design_needs_clarification",
        `Needs clarification: ${msg}`,
        msg,
      );
    }

    // Critical gate: ready design MUST include numbered acceptance criteria.
    if (parsedDesign.acceptanceCriteria.length === 0) {
      const msg =
        "Design output claimed status=ready without numbered acceptanceCriteria; cannot enter ready state.";
      return await finalize(
        "failed",
        "not_ready",
        "missing_acceptance_criteria",
        `Failed: ${msg}`,
        msg,
      );
    }

    if (permissionDenials.length > 0) {
      const msg = `Designer reported permission denials: ${permissionDenials.join("; ")}`;
      return await finalize("failed", "not_ready", "permission_denied", `Failed: ${msg}`, msg);
    }

    return await finalize(
      "passed",
      "ready",
      null,
      `Design ready: read-only check intact, ${String(parsedDesign.acceptanceCriteria.length)} numbered acceptance criteria defined.`,
      null,
    );
  } catch (err: unknown) {
    throw sanitizeThrownError(err, runtimeSecrets);
  } finally {
    if (isolatedConfigDir !== null) {
      await rm(isolatedConfigDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (workspaceRootDir !== null && !preserveWorkspace) {
      await cleanupDisposableFixture(workspaceRootDir).catch(() => undefined);
    }
    if (shouldReleaseLock) {
      await releaseWriterLock(evidenceBaseDir, lockLease).catch(() => undefined);
    }
  }
}

/**
 * Production entry point for read-only Designer product/technical analysis.
 * External CLI execution is fail-closed unless both policy and call-site explicitly authorize it.
 */
export async function runDesignAnalysis(options: DesignAnalysisOptions): Promise<DesignReport> {
  return runDesignAnalysisInternal({
    ...options,
    explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
  });
}

/**
 * Internal test entry point supporting Fake CLI hooks.
 * Authorization STILL defaults to false unless explicitly enabled.
 */
export async function runDesignAnalysisForTest(
  options: DesignAnalysisOptions,
  testHooks?: DesignTestHooks,
): Promise<DesignReport> {
  return runDesignAnalysisInternal(
    {
      ...options,
      explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
    },
    testHooks,
  );
}

function resolveDesignReportReadPath(designIdOrPath: string, evidenceBaseDir: string): string {
  const trimmed = designIdOrPath.trim();
  if (SAFE_RUN_ID_PATTERN.test(trimmed)) {
    return path.join(path.resolve(evidenceBaseDir), trimmed, "report.json");
  }
  if (trimmed.endsWith(".json")) {
    if (isSafeRelativePosixPath(trimmed)) {
      const segments = trimmed.split("/");
      const seg0 = segments[0];
      if (
        segments.length === 2 &&
        seg0 !== undefined &&
        SAFE_RUN_ID_PATTERN.test(seg0) &&
        segments[1] === "report.json"
      ) {
        return resolveEvidencePath(evidenceBaseDir, trimmed);
      }
    }
    if (
      trimmed.startsWith("design-") &&
      (trimmed.includes("..") || trimmed.includes("\\"))
    ) {
      throw new Error(`Unsafe design report path rejected: ${redactText(trimmed)}`);
    }
    return path.resolve(trimmed);
  }
  throw new Error(`Invalid designId or report path format: ${redactText(trimmed)}`);
}

export async function readDesignReport(
  designIdOrPath: string,
  evidenceBaseDir: string = resolveDefaultEvidenceBaseDir(),
): Promise<DesignReport> {
  const reportPath = resolveDesignReportReadPath(designIdOrPath, evidenceBaseDir);
  const content = await readFile(reportPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Design report file is not valid JSON: ${reportPath}`);
  }
  if (!isDesignReport(parsed)) {
    throw new Error(`File does not match V01-C1 DesignReport schema: ${reportPath}`);
  }
  return sanitizeDesignReport(parsed);
}

export async function listDesignIds(
  evidenceBaseDir: string = resolveDefaultEvidenceBaseDir(),
): Promise<string[]> {
  const resolved = path.resolve(evidenceBaseDir);
  let entries: string[];
  try {
    entries = await readdir(resolved);
  } catch {
    return [];
  }
  return entries
    .filter(
      (name) =>
        name.startsWith("design-") &&
        !name.startsWith("design-v02b-") &&
        !name.startsWith("design-v02c-"),
    )
    .sort();
}
