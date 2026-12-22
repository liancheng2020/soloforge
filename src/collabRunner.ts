import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterInternalHooks,
  AdapterPreflightResult,
} from "./adapter.js";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot } from "./adapterCommon.js";
import {
  resolveParticipantCanonicalFamily,
} from "./crossModelIndependence.js";
import {
  readDesignReport,
  runDesignAnalysis,
  runDesignAnalysisForTest,
  type DesignTestHooks,
} from "./designRunner.js";
import {
  collectRuntimeSensitiveValues,
  inspectSessionHomeReference,
  isShortModelAlias,
  resolveBaseUrlForIsolatedChild,
  resolveEffectiveBillingMode,
  type ExecutionProfile,
} from "./executionConfig.js";
import {
  cleanupDisposableFixture,
  createDisposableFixture,
  getDisposableFixturePreview,
  rejectRealRepositoryPath,
  type DisposableFixturePreview,
} from "./fixture.js";
import {
  redactText,
  redactUnknown,
  resolveEvidencePath,
  sanitizeCollabReport,
  sanitizeThrownError,
  toRelativeEvidencePath,
} from "./redaction.js";
import { validateRoleExecutionPolicy } from "./rolePermissions.js";
import {
  computeCandidateDigest,
  CURRENT_CANDIDATE_DIGEST_VERSION,
  runIndependentReview,
  runIndependentReviewForTest,
  type ReviewTestHooks,
} from "./reviewRunner.js";
import {
  buildRealExecutionDisclosure,
  getDefaultEvidenceBaseDir,
  ISOLATION_NOTICE,
  readRunReport,
  runAdapterPreflight,
  runAgentTask,
  runAgentTaskForTest,
  type AgentInternalTestHooks,
  type RealExecutionDisclosure,
} from "./runner.js";
import { getDefaultStateDbPath, SqliteStateStore } from "./stateStore.js";
import type {
  AttemptStatus,
  AttemptTelemetryInput,
  EvidenceInput,
  RecoveryInspectionResult,
  TaskDetailSnapshot,
  WorkflowMode,
} from "./stateTypes.js";
import {
  computeBufferSha256,
  computeFileSha256Sync,
  DEFAULT_VERIFICATION_PLAN_VERSION,
  DEFAULT_WORKSPACE_KEY,
  TaskOrchestrator,
} from "./taskOrchestrator.js";
import {
  isCollabReport,
  isIndependencePolicy,
  isRecord,
  isSafeRelativePosixPath,
  SAFE_RUN_ID_PATTERN,
  type CollabProgrammaticSummary,
  type CollabReport,
  type CollabRoleLedgerEntry,
  type CollabSharedAcceptanceBasis,
  type CollabStage,
  type CollabTotalsSummary,
  type CostSummary,
  type CrossModelIndependenceReport,
  type DesignReport,
  type ExecutionMode,
  type FailureCode,
  type IndependencePolicy,
  type MockScenario,
  type ModelVerificationSummary,
  type NumberedAcceptanceCriterion,
  type RoleParticipantSummary,
  type RunReport,
  type RunStatus,
  type UsageSummary,
} from "./types.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceSnapshotDigest,
} from "./workspaceDiff.js";

export type ProjectedStrictIndependenceOutcome =
  | "feasible"
  | "will_block_same_model"
  | "will_block_same_family"
  | "will_block_unverified_gateway"
  | "will_block_unverified_model";

export interface CollabRolePreflightSummary {
  readonly role: "designer" | "developer" | "reviewer";
  readonly preflight: AdapterPreflightResult;
  readonly disclosure: RealExecutionDisclosure;
}

export interface CollabIndependenceProjection {
  readonly requestedPolicy: IndependencePolicy;
  readonly strictCrossModelOutcome: ProjectedStrictIndependenceOutcome;
  readonly developerStrictModelVerification: boolean;
  readonly designerStrictModelVerification: boolean;
  readonly reviewerStrictModelVerification: boolean;
  readonly developerProjectedFamily: string | null;
  readonly reviewerProjectedFamily: string | null;
  readonly willBlockUnderCurrentConfig: boolean;
  readonly reason: string;
}

export interface CollabPreExecutionPlan {
  readonly schemaVersion: "v01-c.2-plan";
  readonly generatedAt: string;
  readonly offlineOnly: true;
  readonly requestedIndependencePolicy: IndependencePolicy;
  readonly roles: {
    readonly designer: CollabRolePreflightSummary;
    readonly developer: CollabRolePreflightSummary;
    readonly reviewer: CollabRolePreflightSummary;
  };
  readonly isolationChecks: {
    readonly allRolePermissionsValid: boolean;
    readonly separateRoleConfigDirsGuaranteed: boolean;
    readonly globalUserCliConfigUntouched: true;
    readonly notes: readonly string[];
  };
  readonly independenceProjection: CollabIndependenceProjection;
  readonly callPlan: {
    readonly stages: readonly string[];
    readonly maxCliLaunchesPerRole: {
      readonly designer: number;
      readonly developer: number;
      readonly reviewer: number;
    };
    readonly maxTotalCliLaunches: number;
    readonly autoRetryEnabled: false;
    readonly configuredMaxBudgetUsdSum: number | null;
    readonly hardBudgetCapEnforced: false;
    readonly billingRiskNotice: string;
    readonly stopConditions: readonly string[];
  };
  readonly fixturePayload: DisposableFixturePreview;
  readonly blockers: readonly string[];
  readonly readyForUserApproval: boolean;
}

export interface CollabPreflightOptions {
  readonly designerProfile: ExecutionProfile;
  readonly developerProfile: ExecutionProfile;
  readonly reviewerProfile: ExecutionProfile;
  readonly independencePolicy?: IndependencePolicy;
  readonly evidenceBaseDir?: string;
  readonly signal?: AbortSignal;
  readonly designerEnvSource?: NodeJS.ProcessEnv;
  readonly developerEnvSource?: NodeJS.ProcessEnv;
  readonly reviewerEnvSource?: NodeJS.ProcessEnv;
}

export interface CollabPreflightTestHooks {
  readonly designerHooks?: AdapterInternalHooks;
  readonly developerHooks?: AdapterInternalHooks;
  readonly reviewerHooks?: AdapterInternalHooks;
}

export interface MultiRoleCollabOptions {
  readonly designerProfile: ExecutionProfile;
  readonly developerProfile: ExecutionProfile;
  readonly reviewerProfile: ExecutionProfile;
  readonly requirement?: string;
  readonly projectGuidelines?: string;
  readonly independencePolicy?: IndependencePolicy;
  readonly independencePolicyExplicit?: boolean;
  readonly evidenceBaseDir?: string;
  readonly evidenceBaseDirExplicit?: boolean;
  readonly stateDbPath?: string;
  readonly taskId?: string;
  readonly resumeOnly?: boolean;
  readonly workflowMode?: WorkflowMode;
  readonly workspaceKey?: string;
  readonly workspaceKeyExplicit?: boolean;
  readonly maxStagesToExecute?: number;
  readonly developerMockScenario?: MockScenario;
  readonly repoPath?: string;
  readonly signal?: AbortSignal;
  readonly designerEnvSource?: NodeJS.ProcessEnv;
  readonly developerEnvSource?: NodeJS.ProcessEnv;
  readonly reviewerEnvSource?: NodeJS.ProcessEnv;
  /**
   * Explicit caller-level authorization gate for launching real CLIs.
   * Defaults to false (fail-closed). ALL non-mock profiles must ALSO have
   * policy.allowRealExecution=true and policy.allowSendRepoContent=true.
   */
  readonly explicitRealExecutionAuthorized?: boolean;
  /**
   * Optional diagnostic mode: when Developer is blocked (e.g. model_unverified on a gateway)
   * yet produced a valid candidateArtifact with passing assertions, still run Reviewer in
   * diagnostic-only mode (inheriting upstream_developer_blocked and deliveryEligible=false).
   * Defaults to false so blocked Developer stops immediately without spending Reviewer calls.
   */
  readonly allowDiagnosticReviewOnBlockedDeveloper?: boolean;
}

export interface PersistentCollabResult {
  readonly taskId: string;
  readonly stateDbPath: string;
  readonly paused: boolean;
  readonly resumed: boolean;
  readonly report: CollabReport | null;
  readonly detail: TaskDetailSnapshot | null;
  readonly recovery: RecoveryInspectionResult | null;
}

export interface MultiRoleCollabTestHooks {
  readonly designerHooks?: DesignTestHooks;
  readonly developerHooks?: AgentInternalTestHooks;
  readonly reviewerHooks?: ReviewTestHooks;
}

function createCollabId(): string {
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
  return `collab-${stamp}-${suffix}`;
}

function resolveModelReference(profile: ExecutionProfile): string {
  if (isShortModelAlias(profile.model.requestedModel)) {
    const target = profile.model.trustedAliasTarget?.trim() ?? "";
    if (target.length > 0 && !isShortModelAlias(target)) {
      return target;
    }
  }
  return profile.model.requestedModel.trim();
}

function resolveProjectedFamily(profile: ExecutionProfile): string | null {
  if (profile.tool.kind === "mock") {
    return null;
  }
  const ref = resolveModelReference(profile);
  const fromModel = detectCanonicalModelFamily(ref);
  if (fromModel !== null) {
    return fromModel;
  }
  if (profile.model.expectedModelFamily !== null) {
    return detectCanonicalModelFamily(profile.model.expectedModelFamily);
  }
  return null;
}

function evaluateIndependenceProjection(
  designerProfile: ExecutionProfile,
  developerProfile: ExecutionProfile,
  reviewerProfile: ExecutionProfile,
  requestedPolicy: IndependencePolicy,
): CollabIndependenceProjection {
  const devRef = resolveModelReference(developerProfile);
  const revRef = resolveModelReference(reviewerProfile);
  const devFamily = resolveProjectedFamily(developerProfile);
  const revFamily = resolveProjectedFamily(reviewerProfile);

  const devUnverifiedGateway =
    developerProfile.tool.kind !== "mock" &&
    developerProfile.connection.viaGateway &&
    !developerProfile.connection.trustsUpstreamModelHeader;
  const revUnverifiedGateway =
    reviewerProfile.tool.kind !== "mock" &&
    reviewerProfile.connection.viaGateway &&
    !reviewerProfile.connection.trustsUpstreamModelHeader;
  const devUnverifiedAlias =
    developerProfile.tool.kind !== "mock" &&
    isShortModelAlias(developerProfile.model.requestedModel) &&
    (developerProfile.model.trustedAliasTarget === null ||
      developerProfile.model.trustedAliasTarget === undefined ||
      developerProfile.model.trustedAliasTarget.trim().length === 0);
  const revUnverifiedAlias =
    reviewerProfile.tool.kind !== "mock" &&
    isShortModelAlias(reviewerProfile.model.requestedModel) &&
    (reviewerProfile.model.trustedAliasTarget === null ||
      reviewerProfile.model.trustedAliasTarget === undefined ||
      reviewerProfile.model.trustedAliasTarget.trim().length === 0);

  let strictOutcome: ProjectedStrictIndependenceOutcome = "feasible";
  let reason = `Projected distinct canonical families: developer (${devFamily ?? "unknown"}) vs reviewer (${revFamily ?? "unknown"}).`;

  if (developerProfile.tool.kind === "mock" || reviewerProfile.tool.kind === "mock") {
    strictOutcome = "will_block_unverified_model";
    reason = "Mock adapters are deterministic test doubles (not verified AI models) and cannot satisfy strict_cross_model.";
  } else if (
    isSameModelOrVersionSnapshot(devRef, revRef) ||
    isSameModelOrVersionSnapshot(revRef, devRef)
  ) {
    strictOutcome = "will_block_same_model";
    reason = `Developer (${devRef}) and Reviewer (${revRef}) target the same model; strict_cross_model will block without auto-downgrade.`;
  } else if (devFamily !== null && revFamily !== null && devFamily === revFamily) {
    strictOutcome = "will_block_same_family";
    reason = `Developer (${devRef}, family=${devFamily}) and Reviewer (${revRef}, family=${revFamily}) share the same canonical model family; strict_cross_model will block without auto-downgrade.`;
  } else if (devUnverifiedGateway || revUnverifiedGateway) {
    strictOutcome = "will_block_unverified_gateway";
    const sides: string[] = [];
    if (devUnverifiedGateway) {
      sides.push(`developer(${developerProfile.connection.name})`);
    }
    if (revUnverifiedGateway) {
      sides.push(`reviewer(${reviewerProfile.connection.name})`);
    }
    reason = `Gateway connection(s) ${sides.join(", ")} have trustsUpstreamModelHeader=false and will report unverified_gateway_echo; strictModelVerification and strict_cross_model will block (SoloForge will NOT lower verification standards or auto-downgrade).`;
  } else if (devUnverifiedAlias || revUnverifiedAlias || devFamily === null || revFamily === null) {
    strictOutcome = "will_block_unverified_model";
    reason = "At least one role uses an unmapped short alias or unrecognizable canonical model family; strict_cross_model will block without auto-downgrade.";
  }

  const devStrictBlockedByGateway =
    developerProfile.model.strictModelVerification && (devUnverifiedGateway || devUnverifiedAlias);
  const revStrictBlockedByGateway =
    reviewerProfile.model.strictModelVerification && (revUnverifiedGateway || revUnverifiedAlias);
  const desUnverifiedGateway =
    designerProfile.tool.kind !== "mock" &&
    designerProfile.connection.viaGateway &&
    !designerProfile.connection.trustsUpstreamModelHeader;
  const desStrictBlockedByGateway = designerProfile.model.strictModelVerification && desUnverifiedGateway;

  const willBlockUnderCurrentConfig =
    (requestedPolicy === "strict_cross_model" && strictOutcome !== "feasible") ||
    devStrictBlockedByGateway ||
    revStrictBlockedByGateway ||
    desStrictBlockedByGateway;

  return {
    requestedPolicy,
    strictCrossModelOutcome: strictOutcome,
    developerStrictModelVerification: developerProfile.model.strictModelVerification,
    designerStrictModelVerification: designerProfile.model.strictModelVerification,
    reviewerStrictModelVerification: reviewerProfile.model.strictModelVerification,
    developerProjectedFamily: devFamily,
    reviewerProjectedFamily: revFamily,
    willBlockUnderCurrentConfig,
    reason,
  };
}

export async function runCollabPreflightAndDisclosure(
  options: CollabPreflightOptions,
): Promise<CollabPreExecutionPlan> {
  return runCollabPreflightAndDisclosureInternal(options, undefined);
}

export async function runCollabPreflightAndDisclosureForTest(
  options: CollabPreflightOptions,
  testHooks?: CollabPreflightTestHooks,
): Promise<CollabPreExecutionPlan> {
  return runCollabPreflightAndDisclosureInternal(options, testHooks);
}

async function checkDistinctRoleSessionHomes(params: {
  readonly designerProfile: ExecutionProfile;
  readonly developerProfile: ExecutionProfile;
  readonly reviewerProfile: ExecutionProfile;
  readonly designerEnv: NodeJS.ProcessEnv;
  readonly developerEnv: NodeJS.ProcessEnv;
  readonly reviewerEnv: NodeJS.ProcessEnv;
}): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
  const entries: readonly {
    readonly role: "designer" | "developer" | "reviewer";
    readonly profile: ExecutionProfile;
    readonly env: NodeJS.ProcessEnv;
  }[] = [
    { role: "designer", profile: params.designerProfile, env: params.designerEnv },
    { role: "developer", profile: params.developerProfile, env: params.developerEnv },
    { role: "reviewer", profile: params.reviewerProfile, env: params.reviewerEnv },
  ];
  const seenPaths = new Map<string, "designer" | "developer" | "reviewer">();
  const seenEnvVars = new Map<string, "designer" | "developer" | "reviewer">();
  for (const entry of entries) {
    if (entry.profile.connection.authType !== "account_session_home_env") {
      continue;
    }
    const envVar = entry.profile.connection.sessionHomeEnvVar?.trim() ?? null;
    if (envVar !== null && envVar.length > 0) {
      const prevByVar = seenEnvVars.get(envVar);
      if (prevByVar !== undefined) {
        return {
          ok: false,
          reason: `Roles "${prevByVar}" and "${entry.role}" must not share the same sessionHomeEnvVar ("${envVar}"). Each role requires its own isolated CODEX_HOME directory.`,
        };
      }
      seenEnvVars.set(envVar, entry.role);
    }
    const check = await inspectSessionHomeReference(entry.profile.connection, entry.env);
    if (check.resolvedRealPath !== null) {
      const prevByPath = seenPaths.get(check.resolvedRealPath);
      if (prevByPath !== undefined) {
        return {
          ok: false,
          reason: `Roles "${prevByPath}" and "${entry.role}" resolve to the same physical isolated session home directory; cross-role auth/session sharing is strictly forbidden.`,
        };
      }
      seenPaths.set(check.resolvedRealPath, entry.role);
    }
  }
  return { ok: true, reason: null };
}

async function runCollabPreflightAndDisclosureInternal(
  options: CollabPreflightOptions,
  testHooks?: CollabPreflightTestHooks,
): Promise<CollabPreExecutionPlan> {
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const independencePolicy: IndependencePolicy = options.independencePolicy ?? "strict_cross_model";
  const designerEnv = options.designerEnvSource ?? process.env;
  const developerEnv = options.developerEnvSource ?? process.env;
  const reviewerEnv = options.reviewerEnvSource ?? process.env;
  const allRuntimeSecrets = [
    ...collectRuntimeSensitiveValues(options.designerProfile.connection, designerEnv),
    ...collectRuntimeSensitiveValues(options.developerProfile.connection, developerEnv),
    ...collectRuntimeSensitiveValues(options.reviewerProfile.connection, reviewerEnv),
  ];

  const designerPreflight = await runAdapterPreflight(options.designerProfile, {
    evidenceBaseDir,
    envSource: designerEnv,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(testHooks?.designerHooks !== undefined ? { internalHooks: testHooks.designerHooks } : {}),
  });
  const developerPreflight = await runAdapterPreflight(options.developerProfile, {
    evidenceBaseDir,
    envSource: developerEnv,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(testHooks?.developerHooks !== undefined ? { internalHooks: testHooks.developerHooks } : {}),
  });
  const reviewerPreflight = await runAdapterPreflight(options.reviewerProfile, {
    evidenceBaseDir,
    envSource: reviewerEnv,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(testHooks?.reviewerHooks !== undefined ? { internalHooks: testHooks.reviewerHooks } : {}),
  });

  const designerDisclosure = buildRealExecutionDisclosure(
    options.designerProfile,
    designerPreflight,
    designerEnv,
  );
  const developerDisclosure = buildRealExecutionDisclosure(
    options.developerProfile,
    developerPreflight,
    developerEnv,
  );
  const reviewerDisclosure = buildRealExecutionDisclosure(
    options.reviewerProfile,
    reviewerPreflight,
    reviewerEnv,
  );

  const desPolicy = validateRoleExecutionPolicy(options.designerProfile, "designer");
  const devPolicy = validateRoleExecutionPolicy(options.developerProfile, "developer");
  const revPolicy = validateRoleExecutionPolicy(options.reviewerProfile, "reviewer");
  const allRolePermissionsValid = desPolicy.ok && devPolicy.ok && revPolicy.ok;
  const distinctSessionHomes = await checkDistinctRoleSessionHomes({
    designerProfile: options.designerProfile,
    developerProfile: options.developerProfile,
    reviewerProfile: options.reviewerProfile,
    designerEnv,
    developerEnv,
    reviewerEnv,
  });

  const isolationNotes: string[] = [
    "Each role receives its own isolated CLI config/session boundary (HOME / CODEX_HOME / CLAUDE_CONFIG_DIR / XDG_*); personal ~/.claude and ~/.codex configs are never read, copied, or modified.",
    "Designer and Reviewer run strictly read-only with before/after workspace snapshot verification; Developer runs on a disposable removeEmptyTags fixture copy with baseline, candidate, and clean-replay assertions.",
  ];
  if (
    options.designerProfile.tool.kind === options.reviewerProfile.tool.kind &&
    options.designerProfile.connection.name === options.reviewerProfile.connection.name
  ) {
    isolationNotes.push(
      `Notice: Designer and Reviewer reference the same connection name "${options.designerProfile.connection.name}"; sessions and isolated config dirs remain strictly separated, though distinct role connection configs are recommended.`,
    );
  }

  const independenceProjection = evaluateIndependenceProjection(
    options.designerProfile,
    options.developerProfile,
    options.reviewerProfile,
    independencePolicy,
  );

  const blockers: string[] = [];
  if (!desPolicy.ok) {
    blockers.push(`Designer role policy violation: ${desPolicy.message}`);
  }
  if (!devPolicy.ok) {
    blockers.push(`Developer role policy violation: ${devPolicy.message}`);
  }
  if (!revPolicy.ok) {
    blockers.push(`Reviewer role policy violation: ${revPolicy.message}`);
  }
  if (!distinctSessionHomes.ok && distinctSessionHomes.reason !== null) {
    blockers.push(`Cross-role session isolation violation: ${distinctSessionHomes.reason}`);
  }
  if (designerPreflight.status !== "ready") {
    const summary = designerPreflight.issues.map((i) => `[${i.code}] ${i.message}`).join("; ");
    blockers.push(`Designer offline preflight=${designerPreflight.status}: ${summary}`);
  }
  if (developerPreflight.status !== "ready") {
    const summary = developerPreflight.issues.map((i) => `[${i.code}] ${i.message}`).join("; ");
    blockers.push(`Developer offline preflight=${developerPreflight.status}: ${summary}`);
  }
  if (reviewerPreflight.status !== "ready") {
    const summary = reviewerPreflight.issues.map((i) => `[${i.code}] ${i.message}`).join("; ");
    blockers.push(`Reviewer offline preflight=${reviewerPreflight.status}: ${summary}`);
  }
  if (independenceProjection.willBlockUnderCurrentConfig) {
    blockers.push(`Model/independence policy block projected: ${independenceProjection.reason}`);
  }

  const apiOnlyCaps = [
    options.designerProfile,
    options.developerProfile,
    options.reviewerProfile,
  ]
    .filter((p) => resolveEffectiveBillingMode(p.connection) !== "subscription_quota")
    .map((p) => p.policy.maxBudgetUsd);
  const configuredMaxBudgetUsdSum =
    apiOnlyCaps.length > 0 && apiOnlyCaps.every((v): v is number => typeof v === "number")
      ? Number(apiOnlyCaps.reduce((acc, v) => acc + v, 0).toFixed(6))
      : null;

  const rawPlan: CollabPreExecutionPlan = {
    schemaVersion: "v01-c.2-plan",
    generatedAt: new Date().toISOString(),
    offlineOnly: true,
    requestedIndependencePolicy: independencePolicy,
    roles: {
      designer: {
        role: "designer",
        preflight: designerPreflight,
        disclosure: designerDisclosure,
      },
      developer: {
        role: "developer",
        preflight: developerPreflight,
        disclosure: developerDisclosure,
      },
      reviewer: {
        role: "reviewer",
        preflight: reviewerPreflight,
        disclosure: reviewerDisclosure,
      },
    },
    isolationChecks: {
      allRolePermissionsValid,
      separateRoleConfigDirsGuaranteed: distinctSessionHomes.ok,
      globalUserCliConfigUntouched: true,
      notes: isolationNotes,
    },
    independenceProjection,
    callPlan: {
      stages: [
        `1. Designer (read-only ${options.designerProfile.tool.kind} / ${options.designerProfile.connection.provider} / ${options.designerProfile.model.requestedModel} / ${resolveEffectiveBillingMode(options.designerProfile.connection)}): analyze removeEmptyTags fixture and freeze numbered AC-1..AC-N criteria`,
        `2. Developer (${options.developerProfile.tool.kind} / ${options.developerProfile.connection.provider} / ${options.developerProfile.model.requestedModel} / ${resolveEffectiveBillingMode(options.developerProfile.connection)}): implement frozen acceptance criteria in disposable fixture + independent baseline/candidate/clean-replay assertions`,
        `3. Reviewer (fresh isolated read-only ${options.reviewerProfile.tool.kind} / ${options.reviewerProfile.connection.provider} / ${options.reviewerProfile.model.requestedModel} / ${resolveEffectiveBillingMode(options.reviewerProfile.connection)}): independently verify frozen AC-1..AC-N, diff, and persisted verifier evidence`,
      ],
      maxCliLaunchesPerRole: {
        designer: options.designerProfile.policy.maxCliLaunches,
        developer: options.developerProfile.policy.maxCliLaunches,
        reviewer: options.reviewerProfile.policy.maxCliLaunches,
      },
      maxTotalCliLaunches:
        options.designerProfile.policy.maxCliLaunches +
        options.developerProfile.policy.maxCliLaunches +
        options.reviewerProfile.policy.maxCliLaunches,
      autoRetryEnabled: false,
      configuredMaxBudgetUsdSum,
      hardBudgetCapEnforced: false,
      billingRiskNotice:
        "Subscription quota roles (subscription_quota) consume account membership quota and are tracked separately from pay-as-you-go API / gateway USD billing. Each CLI launch may issue multiple upstream API requests without a hard spending cap; unknown costs are reported as null/unknown and never as 0.",
      stopConditions: [
        "Any role fails offline preflight, executable trust/identity check, isolated session boundary check, or role permission matrix",
        "Designer returns needs_clarification, unresolved openQuestions, missing acceptanceCriteria, workspace write violation, or model identity block",
        "Developer fails assertions, clean-copy replay, allowed-path/symlink boundary, timeout/cancel, unconfirmed exit, or strict model verification",
        "Reviewer modifies workspace, fails structured 1-to-1 criteriaResults coverage, fails independence policy (no auto-downgrade), detects mid-review candidate/evidence drift, or rejects candidate",
        "AbortSignal / Ctrl-C cancels active execution and reaps subprocess group before exiting",
      ],
    },
    fixturePayload: getDisposableFixturePreview(),
    blockers,
    readyForUserApproval:
      allRolePermissionsValid &&
      distinctSessionHomes.ok &&
      designerPreflight.status === "ready" &&
      developerPreflight.status === "ready" &&
      reviewerPreflight.status === "ready",
  };

  return redactUnknown(rawPlan, allRuntimeSecrets) as CollabPreExecutionPlan;
}

function buildDeveloperParticipantFromRunReport(
  devReport: RunReport,
  developerProfile: ExecutionProfile,
): RoleParticipantSummary {
  const executionMode: ExecutionMode =
    devReport.executionMode ?? (devReport.source === "mock" ? "mock" : "legacy_unverified");
  const defaultModel: ModelVerificationSummary =
    executionMode === "mock"
      ? {
          requestedModel: null,
          returnedModel: null,
          verifiedUpstreamModel: null,
          expectedModelFamily: null,
          verificationStatus: "not_applicable",
          verificationReason: "Offline deterministic mock test double (not AI).",
        }
      : {
          requestedModel: null,
          returnedModel: null,
          verifiedUpstreamModel: null,
          expectedModelFamily: null,
          verificationStatus: "legacy_unverified",
          verificationReason: "Developer report did not include model verification metadata.",
        };
  const model = devReport.model ?? defaultModel;
  const defaultSource =
    executionMode === "mock"
      ? "not_applicable"
      : executionMode === "legacy_unverified"
        ? "legacy_unverified"
        : "unknown";
  const billingMode = resolveEffectiveBillingMode(developerProfile.connection);
  const defaultUsage: UsageSummary = {
    cliLaunchCount: devReport.actorExecution?.pid !== null ? 1 : 0,
    conversationTurns: null,
    apiRequestCount: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    totalTokens: null,
    source: defaultSource,
  };
  const defaultCost: CostSummary = {
    totalUsd: null,
    currency: "USD",
    source: defaultSource,
    costBasis: defaultSource,
    billingMode,
    cliReportedUsd: null,
    budgetCapUsd: null,
    hardCapEnforced: false,
  };
  const effectiveCost: CostSummary =
    devReport.cost !== undefined
      ? devReport.cost.billingMode !== undefined
        ? devReport.cost
        : { ...devReport.cost, billingMode }
      : defaultCost;
  return {
    role: "developer",
    runId: devReport.runId,
    adapterName: devReport.adapter?.name ?? devReport.source,
    cliVersion: devReport.adapter?.cliVersion ?? null,
    executionMode,
    isAi: devReport.isAi,
    connectionName: devReport.connectionName ?? null,
    connectionProvider: devReport.connectionProvider ?? null,
    authType: developerProfile.connection.authType,
    billingMode: effectiveCost.billingMode ?? billingMode,
    model,
    canonicalModelFamily: resolveParticipantCanonicalFamily(model),
    usage: devReport.usage ?? defaultUsage,
    cost: effectiveCost,
    durationMs: devReport.durationMs,
  };
}

function computeCollabTotals(
  durationMs: number,
  entries: readonly CollabRoleLedgerEntry[],
): CollabTotalsSummary {
  const executedParticipants = entries
    .filter((entry) => entry.executed && entry.participant !== null)
    .map((entry) => entry.participant!);
  let totalCliLaunches = 0;
  let tokensComplete = executedParticipants.length > 0;
  let tokenSum = 0;
  let costComplete = executedParticipants.length > 0;
  let costSum = 0;
  let apiPayAsYouGoLaunches = 0;
  let gatewayBilledLaunches = 0;
  let subscriptionQuotaLaunches = 0;
  let apiPayAsYouGoCostSum = 0;
  let apiPayAsYouGoAllKnown = true;

  for (const participant of executedParticipants) {
    const launches = participant.usage.cliLaunchCount;
    totalCliLaunches += launches;
    if (participant.usage.totalTokens === null) {
      tokensComplete = false;
    } else {
      tokenSum += participant.usage.totalTokens;
    }
    const mode = participant.billingMode ?? participant.cost.billingMode;
    if (mode === "subscription_quota") {
      subscriptionQuotaLaunches += launches;
      // Membership subscription quota is never summed into USD API spend.
      costComplete = false;
    } else if (mode === "gateway_billed") {
      gatewayBilledLaunches += launches;
      if (participant.cost.totalUsd === null || participant.cost.source === "unknown") {
        costComplete = false;
      } else {
        costSum += participant.cost.totalUsd;
      }
    } else if (mode === "api_pay_as_you_go") {
      apiPayAsYouGoLaunches += launches;
      if (participant.cost.totalUsd === null || participant.cost.source === "unknown") {
        costComplete = false;
        apiPayAsYouGoAllKnown = false;
      } else {
        costSum += participant.cost.totalUsd;
        apiPayAsYouGoCostSum += participant.cost.totalUsd;
      }
    } else {
      if (participant.cost.totalUsd === null || participant.cost.source === "unknown") {
        costComplete = false;
      } else {
        costSum += participant.cost.totalUsd;
      }
    }
  }

  const apiPayAsYouGoCostComplete = apiPayAsYouGoLaunches > 0 && apiPayAsYouGoAllKnown;

  return {
    durationMs,
    totalCliLaunches,
    totalTokens: tokensComplete ? tokenSum : null,
    tokensComplete,
    totalCostUsd: costComplete ? Number(costSum.toFixed(6)) : null,
    costComplete,
    apiPayAsYouGoCostUsd: apiPayAsYouGoCostComplete
      ? Number(apiPayAsYouGoCostSum.toFixed(6))
      : null,
    apiPayAsYouGoCostComplete,
    apiPayAsYouGoLaunches,
    gatewayBilledLaunches,
    subscriptionQuotaLaunches,
  };
}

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

function validateResumedTaskConfig(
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

async function computeReplayedCandidateDigest(params: {
  readonly developerRunId: string;
  readonly allowedPaths: readonly string[];
  readonly diffText: string;
  readonly requirementSummary?: string | null;
  readonly acceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly confirmExitTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly extraSecrets?: readonly string[];
}): Promise<
  | {
      readonly ok: true;
      readonly candidateDigest: string;
      readonly snapshotSha256: string;
    }
  | {
      readonly ok: false;
      readonly exitConfirmed: boolean;
      readonly reason: string;
    }
> {
  const fixture = await createDisposableFixture();
  try {
    const replay = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: fixture.rootDir,
      patchText: params.diffText,
      trustedAllowedPaths: fixture.allowedPaths,
      timeoutMs: params.timeoutMs,
      killGraceMs: params.killGraceMs,
      confirmExitTimeoutMs: params.confirmExitTimeoutMs,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(params.extraSecrets !== undefined ? { extraSecrets: params.extraSecrets } : {}),
    });
    if (!replay.ok) {
      return {
        ok: false,
        exitConfirmed: replay.exitConfirmed,
        reason: replay.reason,
      };
    }
    const snap = await captureWorkspaceSnapshot(fixture.rootDir);
    const snapshotSha256 = computeWorkspaceSnapshotDigest(snap);
    const effectiveReqSummary =
      params.requirementSummary !== null && params.requirementSummary !== undefined
        ? params.requirementSummary
        : fixture.taskDescription;
    const candidateDigest = computeCandidateDigest({
      developerRunId: params.developerRunId,
      allowedPaths: fixture.allowedPaths,
      diffText: params.diffText,
      workspaceSnapshot: snap,
      requirementSummary: effectiveReqSummary,
      ...(params.acceptanceCriteria !== undefined && params.acceptanceCriteria.length > 0
        ? { acceptanceCriteria: params.acceptanceCriteria }
        : {}),
    });
    return {
      ok: true,
      candidateDigest,
      snapshotSha256,
    };
  } finally {
    await cleanupDisposableFixture(fixture.rootDir).catch(() => {});
  }
}

function mapRoleStatusToAttemptOutcome(
  status: RunStatus,
  failureCode: FailureCode | null,
  exitConfirmed: boolean | null | undefined,
): Exclude<AttemptStatus, "running" | "superseded"> {
  if (
    exitConfirmed === false ||
    failureCode === "exit_unconfirmed" ||
    failureCode === "writer_blocked_unconfirmed_exit"
  ) {
    return "unconfirmed_exit";
  }
  switch (status) {
    case "passed":
      return exitConfirmed === true ? "completed" : "unknown_outcome";
    case "cancelled":
      return "cancelled";
    case "timed_out":
      return "timed_out";
    case "blocked":
      return "blocked";
    case "failed":
      return "failed";
  }
}

function buildTelemetryFromParticipant(
  participant: RoleParticipantSummary | null,
  exitConfirmed: boolean | null,
  artifactRefs: Readonly<Record<string, string | null>>,
): AttemptTelemetryInput {
  if (participant === null) {
    return {
      exitConfirmed,
      artifactRefs,
    };
  }
  return {
    cliVersion: participant.cliVersion,
    requestedModel: participant.model.requestedModel,
    returnedModel: participant.model.returnedModel,
    verifiedUpstreamModel: participant.model.verifiedUpstreamModel,
    modelVerificationStatus: participant.model.verificationStatus,
    usageSource: participant.usage.source,
    billingMode: participant.billingMode ?? participant.cost.billingMode ?? null,
    cliLaunchCount: participant.usage.cliLaunchCount,
    totalTokens: participant.usage.totalTokens,
    costUsd: participant.cost.totalUsd,
    exitConfirmed,
    artifactRefs,
  };
}

function collectEvidenceInputFromRelPath(
  evidenceBaseDir: string,
  relPath: string | null | undefined,
  evidenceType: EvidenceInput["evidenceType"],
  extra?: {
    readonly requirementVersion?: number;
    readonly candidateId?: string | null;
    readonly candidateDigest?: string | null;
    readonly verificationPlanVersion?: string | null;
    readonly summary?: Readonly<Record<string, unknown>>;
  },
): EvidenceInput | null {
  if (relPath === null || relPath === undefined || relPath.trim().length === 0) {
    return null;
  }
  let absPath: string;
  try {
    absPath = resolveEvidencePath(evidenceBaseDir, relPath);
  } catch {
    return null;
  }
  const sha256 = computeFileSha256Sync(absPath);
  if (sha256 === null) {
    return null;
  }
  return {
    evidenceType,
    filePath: relPath,
    contentSha256: sha256,
    ...(extra?.requirementVersion !== undefined
      ? { requirementVersion: extra.requirementVersion }
      : {}),
    ...(extra?.candidateId !== undefined ? { candidateId: extra.candidateId } : {}),
    ...(extra?.candidateDigest !== undefined ? { candidateDigest: extra.candidateDigest } : {}),
    ...(extra?.verificationPlanVersion !== undefined
      ? { verificationPlanVersion: extra.verificationPlanVersion }
      : {}),
    ...(extra?.summary !== undefined ? { summary: extra.summary } : {}),
  };
}

function computeProgrammaticSummary(developerReport: RunReport): CollabProgrammaticSummary {
  const baselineStatus = developerReport.baselineAssertions?.status ?? null;
  const candidateStatus = developerReport.candidateAssertions?.status ?? null;
  const cleanReplayStatus = developerReport.cleanReplayAssertions?.status ?? null;
  const passed =
    baselineStatus === "failed" &&
    candidateStatus === "passed" &&
    (cleanReplayStatus === null || cleanReplayStatus === "passed") &&
    developerReport.changes !== null &&
    developerReport.changes.changedFiles.length > 0 &&
    developerReport.changes.unauthorizedPaths.length === 0 &&
    developerReport.changes.symlinkViolations.length === 0;
  return {
    baselineStatus,
    candidateStatus,
    cleanReplayStatus,
    passed,
  };
}

export async function runMultiRoleCollab(
  options: MultiRoleCollabOptions,
): Promise<CollabReport> {
  const result = await runPersistentCollabTaskInternal(options, undefined);
  if (result.report === null) {
    throw new Error(
      `Task ${result.taskId} paused before finalizing CollabReport; use runPersistentCollabTask when setting maxStagesToExecute.`,
    );
  }
  return result.report;
}

export async function runMultiRoleCollabForTest(
  options: MultiRoleCollabOptions,
  testHooks?: MultiRoleCollabTestHooks,
): Promise<CollabReport> {
  const result = await runPersistentCollabTaskInternal(options, testHooks);
  if (result.report === null) {
    throw new Error(
      `Task ${result.taskId} paused before finalizing CollabReport; use runPersistentCollabTaskForTest when setting maxStagesToExecute.`,
    );
  }
  return result.report;
}

export async function runPersistentCollabTask(
  options: MultiRoleCollabOptions,
): Promise<PersistentCollabResult> {
  return runPersistentCollabTaskInternal(options, undefined);
}

export async function runPersistentCollabTaskForTest(
  options: MultiRoleCollabOptions,
  testHooks?: MultiRoleCollabTestHooks,
): Promise<PersistentCollabResult> {
  return runPersistentCollabTaskInternal(options, testHooks);
}

export async function resumePersistentCollabTask(
  options: MultiRoleCollabOptions & { readonly taskId: string },
): Promise<PersistentCollabResult> {
  return runPersistentCollabTaskInternal({ ...options, resumeOnly: true }, undefined);
}

export async function resumePersistentCollabTaskForTest(
  options: MultiRoleCollabOptions & { readonly taskId: string },
  testHooks?: MultiRoleCollabTestHooks,
): Promise<PersistentCollabResult> {
  return runPersistentCollabTaskInternal({ ...options, resumeOnly: true }, testHooks);
}

const DEFAULT_COLLAB_REQUIREMENT =
  "Fix removeEmptyTags(tags) in src/tags.mjs so empty/whitespace tags are removed while preserving order and duplicates.";

async function runPersistentCollabTaskInternal(
  options: MultiRoleCollabOptions,
  testHooks?: MultiRoleCollabTestHooks,
): Promise<PersistentCollabResult> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const collabId = createCollabId();
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const stateDbPath = path.resolve(options.stateDbPath ?? getDefaultStateDbPath(evidenceBaseDir));

  const designerEnv = options.designerEnvSource ?? process.env;
  const developerEnv = options.developerEnvSource ?? process.env;
  const reviewerEnv = options.reviewerEnvSource ?? process.env;
  const allRuntimeSecrets = [
    ...collectRuntimeSensitiveValues(options.designerProfile.connection, designerEnv),
    ...collectRuntimeSensitiveValues(options.developerProfile.connection, developerEnv),
    ...collectRuntimeSensitiveValues(options.reviewerProfile.connection, reviewerEnv),
  ];

  // P2-C: Reject unsupported workflowMode explicitly BEFORE creating any DB, directory, task, or report.
  if (
    options.resumeOnly !== true &&
    options.workflowMode !== undefined &&
    options.workflowMode !== "collab_v01"
  ) {
    throw new Error(
      `Workflow mode "${options.workflowMode}" is not executable by the V02-A multi-role runner (role_not_implemented; test_plan/verify executors are not yet implemented). Refusing to silently switch to "collab_v01".`,
    );
  }

  // P1-3: Strict resumeOnly gate BEFORE creating any DB, directory, task, or report.
  if (options.resumeOnly === true) {
    const requestedTaskId = options.taskId?.trim() ?? "";
    if (requestedTaskId.length === 0) {
      throw new Error("Task resume requires a non-empty taskId.");
    }
    if (!existsSync(stateDbPath)) {
      throw new Error(`Task not found: ${requestedTaskId} (state DB does not exist at ${stateDbPath}).`);
    }
    const probeStore = new SqliteStateStore({
      dbPath: stateDbPath,
      extraSecrets: allRuntimeSecrets,
    });
    try {
      if (probeStore.getTask(requestedTaskId) === null) {
        throw new Error(`Task not found: ${requestedTaskId}`);
      }
    } finally {
      probeStore.close();
    }
  }

  let effectiveWorkspaceKey = options.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
  let effectiveIndependencePolicy: IndependencePolicy =
    options.independencePolicy ?? "strict_cross_model";
  let effectiveRequirement = options.requirement ?? DEFAULT_COLLAB_REQUIREMENT;
  let effectiveProjectGuidelines = options.projectGuidelines;
  let effectiveAllowDiagnosticReview = options.allowDiagnosticReviewOnBlockedDeveloper === true;
  let reportEvidenceBaseDir = evidenceBaseDir;

  let designerEntry: CollabRoleLedgerEntry = {
    role: "designer",
    executed: false,
    status: "not_run",
    failureCode: null,
    participant: null,
    reportPath: null,
  };
  let developerEntry: CollabRoleLedgerEntry = {
    role: "developer",
    executed: false,
    status: "not_run",
    failureCode: null,
    participant: null,
    reportPath: null,
  };
  let reviewerEntry: CollabRoleLedgerEntry = {
    role: "reviewer",
    executed: false,
    status: "not_run",
    failureCode: null,
    participant: null,
    reportPath: null,
  };
  let sharedAcceptanceBasis: CollabSharedAcceptanceBasis = {
    designId: null,
    requirementSummary: null,
    criterionIds: [],
    developerMatchedDesign: false,
    reviewerMatchedDesign: false,
  };
  let programmaticVerification: CollabProgrammaticSummary = {
    baselineStatus: null,
    candidateStatus: null,
    cleanReplayStatus: null,
    passed: false,
  };
  let independence: CrossModelIndependenceReport | null = null;
  const collabWarnings: string[] = [];

  if (options.resumeOnly !== true) {
    await mkdir(evidenceBaseDir, { recursive: true });
  }

  const store = new SqliteStateStore({
    dbPath: stateDbPath,
    extraSecrets: allRuntimeSecrets,
  });
  let orchestrator = new TaskOrchestrator(store, evidenceBaseDir);

  let activeTaskId = options.taskId ?? `task-${collabId.slice("collab-".length)}`;
  let workspaceLeaseToken: string | null = null;
  let unconfirmedExitOccurred = false;
  let resumed = false;
  let paused = false;
  let recoveryResult: RecoveryInspectionResult | null = null;
  let taskPersisted = false;
  let stagesExecuted = 0;

  // P1-2: Internal AbortController linked to caller signal + cross-process SQLite cancel watcher.
  const executionAbortController = new AbortController();
  const onCallerAbort = (): void => {
    if (!executionAbortController.signal.aborted) {
      executionAbortController.abort(options.signal?.reason ?? new Error("Cancelled by caller signal."));
    }
  };
  if (options.signal?.aborted) {
    onCallerAbort();
  } else if (options.signal !== undefined) {
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const cancelPollTimer = setInterval(() => {
    if (!taskPersisted || executionAbortController.signal.aborted) {
      return;
    }
    try {
      const latest = store.getTask(activeTaskId);
      if (latest !== null && (latest.status === "cancelling" || latest.status === "cancelled")) {
        executionAbortController.abort(
          new Error(latest.statusReason ?? "Task cancellation requested via state store."),
        );
      }
    } catch {
      // Ignore transient SQLite contention while polling for cross-process cancellation.
    }
  }, 50);
  cancelPollTimer.unref();

  const finalizeCollab = async (
    status: RunStatus,
    deliveryEligible: boolean,
    stoppedAtStage: CollabStage,
    failureCode: FailureCode | null,
    orchestratorDecision: string,
    sanitizedError: string | null,
    finalizeOpts?: { readonly skipTaskCollabIdUpdate?: boolean },
  ): Promise<PersistentCollabResult> => {
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const rawReport: CollabReport = {
      schemaVersion: "v01-c.2",
      collabId,
      status,
      deliveryEligible,
      stoppedAtStage,
      failureCode,
      startedAt,
      finishedAt,
      durationMs,
      isolationNotice: ISOLATION_NOTICE,
      workspaceMode: "disposable_temp_fixture",
      requestedIndependencePolicy: effectiveIndependencePolicy,
      orchestratorDecision,
      roles: {
        designer: designerEntry,
        developer: developerEntry,
        reviewer: reviewerEntry,
      },
      sharedAcceptanceBasis,
      programmaticVerification,
      independence,
      totals: computeCollabTotals(durationMs, [designerEntry, developerEntry, reviewerEntry]),
      ...(collabWarnings.length > 0 ? { warnings: [...collabWarnings] } : {}),
      sanitizedError,
      evidence: {
        collabDir: collabId,
        reportPath: toRelativeEvidencePath(collabId, "report.json"),
        designReportPath: designerEntry.reportPath,
        developerReportPath: developerEntry.reportPath,
        reviewReportPath: reviewerEntry.reportPath,
      },
    };
    const sanitized = sanitizeCollabReport(rawReport, allRuntimeSecrets);
    if (!isCollabReport(sanitized)) {
      throw new Error(
        `Internal invariant violation: generated CollabReport failed schema validation (status=${rawReport.status}, failureCode=${String(rawReport.failureCode)}).`,
      );
    }
    const collabDir = path.join(reportEvidenceBaseDir, collabId);
    const reportPath = path.join(collabDir, "report.json");
    await mkdir(collabDir, { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
    const existingTaskCollabId = taskPersisted
      ? (store.getTask(activeTaskId)?.collabId ?? null)
      : null;
    const preserveExistingReportPointer =
      resumed && status !== "passed" && existingTaskCollabId !== null;
    if (
      taskPersisted &&
      finalizeOpts?.skipTaskCollabIdUpdate !== true &&
      !preserveExistingReportPointer
    ) {
      const collabEv = collectEvidenceInputFromRelPath(
        reportEvidenceBaseDir,
        sanitized.evidence.reportPath,
        "collab_report",
        {
          summary: {
            collabId,
            status,
            deliveryEligible,
            stoppedAtStage,
            failureCode,
          },
        },
      );
      if (collabEv !== null) {
        try {
          orchestrator.recordTaskEvidence(activeTaskId, collabEv);
        } catch {
          // Non-fatal: report.json is already safely written to disk.
        }
      }
      try {
        orchestrator.setTaskCollabId(activeTaskId, collabId);
      } catch {
        // Non-fatal: report.json is already safely written to disk.
      }
    }
    const detail = taskPersisted ? orchestrator.getTaskDetail(activeTaskId) : null;
    return {
      taskId: activeTaskId,
      stateDbPath,
      paused,
      resumed,
      report: sanitized,
      detail,
      recovery: recoveryResult,
    };
  };

  try {
    const existingTask = options.taskId !== undefined ? store.getTask(options.taskId) : null;
    if (options.resumeOnly === true && existingTask === null) {
      throw new Error(`Task not found: ${options.taskId ?? ""}`);
    }

    if (existingTask !== null) {
      resumed = true;
      activeTaskId = existingTask.taskId;
      taskPersisted = true;
      reportEvidenceBaseDir = path.resolve(existingTask.evidenceDir);
      orchestrator = new TaskOrchestrator(store, reportEvidenceBaseDir);

      const persistedReq = store.getRequirementVersion(
        activeTaskId,
        existingTask.currentRequirementVersion,
      );
      const cfgValidation = validateResumedTaskConfig(
        existingTask,
        persistedReq?.rawRequirement ?? null,
        options,
        evidenceBaseDir,
        DEFAULT_COLLAB_REQUIREMENT,
      );
      effectiveIndependencePolicy = cfgValidation.effectiveIndependencePolicy;
      effectiveWorkspaceKey = cfgValidation.effectiveWorkspaceKey;
      effectiveRequirement = cfgValidation.effectiveRequirement;
      effectiveProjectGuidelines = cfgValidation.effectiveProjectGuidelines;
      effectiveAllowDiagnosticReview =
        cfgValidation.effectiveAllowDiagnosticReviewOnBlockedDeveloper;

      if (!cfgValidation.ok) {
        const msg = cfgValidation.reason ?? "Persisted task configuration snapshot mismatch on resume.";
        const collabFailCode: FailureCode =
          cfgValidation.failureCode === "real_execution_unauthorized"
            ? "real_execution_unauthorized"
            : "preflight_failed";
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          collabFailCode,
          `Blocked (${cfgValidation.failureCode ?? "config_snapshot_mismatch"}): ${msg}`,
          msg,
          { skipTaskCollabIdUpdate: true },
        );
      }

      // P2-2: Explicitly block unsupported workflow modes (e.g. fan_in_verify) instead of pretending to pause.
      if (existingTask.workflowMode !== "collab_v01") {
        const msg = `Workflow mode "${existingTask.workflowMode}" is not executable by the V02-A multi-role CLI runner (test_plan/verify executors are not yet implemented).`;
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          "role_not_implemented",
          `Blocked: ${msg}`,
          msg,
          { skipTaskCollabIdUpdate: true },
        );
      }

      await mkdir(reportEvidenceBaseDir, { recursive: true });
    } else {
      const configSnapshot = buildSanitizedConfigSnapshot({
        designerProfile: options.designerProfile,
        developerProfile: options.developerProfile,
        reviewerProfile: options.reviewerProfile,
        designerEnvSource: designerEnv,
        developerEnvSource: developerEnv,
        reviewerEnvSource: reviewerEnv,
        independencePolicy: effectiveIndependencePolicy,
        workflowMode: "collab_v01",
        workspaceKey: effectiveWorkspaceKey,
        evidenceDir: evidenceBaseDir,
        ...(effectiveProjectGuidelines !== undefined
          ? { projectGuidelines: effectiveProjectGuidelines }
          : {}),
        allowDiagnosticReviewOnBlockedDeveloper: options.allowDiagnosticReviewOnBlockedDeveloper === true,
      });
      const created = orchestrator.createTask({
        taskId: activeTaskId,
        collabId: null,
        workflowMode: "collab_v01",
        workspaceKey: effectiveWorkspaceKey,
        rawRequirement: effectiveRequirement,
        configSnapshot,
        evidenceDir: evidenceBaseDir,
      });
      activeTaskId = created.task.taskId;
      taskPersisted = true;
    }

    const markTaskBlocked = (failureCode: string, reason: string): void => {
      if (!taskPersisted || resumed) {
        return;
      }
      const cur = store.getTask(activeTaskId);
      if (cur !== null && cur.status !== "blocked" && cur.status !== "cancelled" && cur.status !== "needs_inspection") {
        orchestrator.transitionTaskStatus({
          taskId: activeTaskId,
          targetStatus: "blocked",
          reason,
          failureCode,
        });
      }
    };

    // 1. Reject real repository paths before launching any role.
    try {
      rejectRealRepositoryPath(options.repoPath);
    } catch (repoErr: unknown) {
      const msg = sanitizeThrownError(repoErr, allRuntimeSecrets).message;
      markTaskBlocked("real_repo_rejected", msg);
      return await finalizeCollab(
        "blocked",
        false,
        "preflight",
        "real_repo_rejected",
        "Blocked: real repository paths are not allowed in V01-C2.",
        msg,
        ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
      );
    }

    // 2. Enforce tool-agnostic role permission matrix for ALL 3 roles up front.
    const roleChecks = [
      validateRoleExecutionPolicy(options.designerProfile, "designer"),
      validateRoleExecutionPolicy(options.developerProfile, "developer"),
      validateRoleExecutionPolicy(options.reviewerProfile, "reviewer"),
    ];
    for (const check of roleChecks) {
      if (!check.ok) {
        markTaskBlocked(check.failureCode, check.message);
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          check.failureCode,
          `Blocked: ${check.message}`,
          check.message,
          ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
        );
      }
    }

    // 2b. Prevent any two roles from sharing the same isolated session home directory.
    const distinctSessionHomes = await checkDistinctRoleSessionHomes({
      designerProfile: options.designerProfile,
      developerProfile: options.developerProfile,
      reviewerProfile: options.reviewerProfile,
      designerEnv,
      developerEnv,
      reviewerEnv,
    });
    if (!distinctSessionHomes.ok) {
      const msg =
        distinctSessionHomes.reason ??
        "Two roles attempted to share the same isolated session home directory.";
      markTaskBlocked("role_permission_violation", msg);
      return await finalizeCollab(
        "blocked",
        false,
        "preflight",
        "role_permission_violation",
        `Blocked: ${msg}`,
        msg,
        ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
      );
    }

    // 3. Enforce fail-closed dual real-execution authorization across ALL non-mock roles.
    const nonMockProfiles = [
      { label: "designer", profile: options.designerProfile },
      { label: "developer", profile: options.developerProfile },
      { label: "reviewer", profile: options.reviewerProfile },
    ].filter((item) => item.profile.tool.kind !== "mock");
    if (nonMockProfiles.length > 0) {
      if (options.explicitRealExecutionAuthorized !== true) {
        const msg =
          "Multi-role real CLI collaboration is disabled by default. Explicit --allow-real-execution authorization and profile allowRealExecution/allowSendRepoContent are required before launching.";
        markTaskBlocked("real_execution_unauthorized", msg);
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          "real_execution_unauthorized",
          "Blocked: explicit real execution authorization missing.",
          msg,
          ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
        );
      }
      for (const item of nonMockProfiles) {
        if (!item.profile.policy.allowRealExecution || !item.profile.policy.allowSendRepoContent) {
          const msg = `Role "${item.label}" profile does not authorize real execution and outbound fixture content (allowRealExecution=${String(item.profile.policy.allowRealExecution)}, allowSendRepoContent=${String(item.profile.policy.allowSendRepoContent)}).`;
          markTaskBlocked("real_execution_unauthorized", msg);
          return await finalizeCollab(
            "blocked",
            false,
            "preflight",
            "real_execution_unauthorized",
            `Blocked: role "${item.label}" profile lacks real execution authorization.`,
            msg,
            ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
          );
        }
      }
    }

    if (executionAbortController.signal.aborted) {
      const cur = store.getTask(activeTaskId);
      if (!resumed && cur !== null && cur.status !== "cancelled") {
        orchestrator.cancelTask(activeTaskId, "Multi-role collaboration was cancelled before starting.");
      }
      return await finalizeCollab(
        "cancelled",
        false,
        "preflight",
        "cancelled",
        "Cancelled before launching Designer.",
        "Multi-role collaboration was cancelled before starting.",
        ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
      );
    }

    // 3b. When resuming an existing task, verify recovery invariants first and rehydrate completed upstream evidence.
    let latestDesignReport: DesignReport | null = null;
    let latestDeveloperReport: RunReport | null = null;

    if (resumed) {
      recoveryResult = await orchestrator.inspectTaskRecovery(activeTaskId);
      if (!recoveryResult.canResume) {
        const mappedStatus: RunStatus =
          recoveryResult.verdict === "cancelled" ? "cancelled" : "blocked";
        const mappedCode: FailureCode =
          recoveryResult.verdict === "cancelled"
            ? "cancelled"
            : recoveryResult.verdict === "blocked_active_writer"
              ? "writer_busy"
              : "writer_blocked_unconfirmed_exit";
        return await finalizeCollab(
          mappedStatus,
          false,
          "preflight",
          mappedCode,
          `Resume blocked (${recoveryResult.verdict}): ${recoveryResult.summary}`,
          recoveryResult.summary,
          { skipTaskCollabIdUpdate: true },
        );
      }
      if (
        recoveryResult.requiresExplicitPaidAuthorization &&
        options.explicitRealExecutionAuthorized !== true
      ) {
        const msg =
          "Resuming a task configured with non-mock CLI roles requires explicit --allow-real-execution authorization; restart will never auto-trigger paid calls.";
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          "real_execution_unauthorized",
          `Blocked: ${msg}`,
          msg,
          { skipTaskCollabIdUpdate: true },
        );
      }

      const taskSnapshot = store.getTask(activeTaskId);
      if (taskSnapshot !== null) {
        const reqRecord = store.getRequirementVersion(
          activeTaskId,
          taskSnapshot.currentRequirementVersion,
        );
        if (reqRecord !== null && reqRecord.sourceDesignId !== null) {
          latestDesignReport = await readDesignReport(reqRecord.sourceDesignId, reportEvidenceBaseDir);
          designerEntry = {
            role: "designer",
            executed: true,
            status: latestDesignReport.status,
            failureCode: latestDesignReport.failureCode,
            participant: latestDesignReport.designer,
            reportPath: latestDesignReport.evidence.reportPath,
          };
          if (latestDesignReport.design !== null) {
            sharedAcceptanceBasis = {
              designId: latestDesignReport.designId,
              requirementSummary: latestDesignReport.design.requirementSummary,
              criterionIds: latestDesignReport.design.acceptanceCriteria.map((c) => c.id.trim()),
              developerMatchedDesign: false,
              reviewerMatchedDesign: false,
            };
          }
        }
        const sealedCandidates = store
          .listCandidates(activeTaskId)
          .filter(
            (c) =>
              c.requirementVersion === taskSnapshot.currentRequirementVersion &&
              (c.status === "sealed" || c.status === "verified"),
          );
        const latestCand = sealedCandidates[sealedCandidates.length - 1];
        if (latestCand !== undefined) {
          latestDeveloperReport = await readRunReport(latestCand.sourceRunId, reportEvidenceBaseDir);
          const devParticipant = buildDeveloperParticipantFromRunReport(
            latestDeveloperReport,
            options.developerProfile,
          );
          developerEntry = {
            role: "developer",
            executed: true,
            status: latestDeveloperReport.status,
            failureCode: latestDeveloperReport.failureCode,
            participant: devParticipant,
            reportPath: latestDeveloperReport.evidence.reportPath,
          };
          programmaticVerification = computeProgrammaticSummary(latestDeveloperReport);
          if (latestDesignReport?.design !== null && latestDesignReport?.design !== undefined) {
            sharedAcceptanceBasis = {
              ...sharedAcceptanceBasis,
              developerMatchedDesign:
                latestDeveloperReport.frozenDesignId === latestDesignReport.designId &&
                latestDeveloperReport.frozenAcceptanceCriteria !== undefined &&
                latestDeveloperReport.frozenAcceptanceCriteria.length ===
                  latestDesignReport.design.acceptanceCriteria.length,
            };
          }
        }
      }
    }

    // 3c. Acquire DB-level single-writer workspace lease before launching any role.
    const leaseRes = orchestrator.acquireWorkspaceLease({
      workspaceKey: effectiveWorkspaceKey,
      taskId: activeTaskId,
      reason: `Task ${activeTaskId} (${collabId}) holds single-writer orchestration lease.`,
    });
    if (!leaseRes.acquired) {
      const failCode: FailureCode =
        leaseRes.failureCode === "writer_lease_busy"
          ? "writer_busy"
          : "writer_blocked_unconfirmed_exit";
      if (leaseRes.failureCode === "writer_lease_blocked") {
        if (!resumed) {
          const cur = store.getTask(activeTaskId);
          if (cur !== null && cur.status !== "needs_inspection") {
            orchestrator.transitionTaskStatus({
              taskId: activeTaskId,
              targetStatus: "needs_inspection",
              reason: leaseRes.reason,
              failureCode: leaseRes.failureCode,
            });
          }
        }
      } else {
        markTaskBlocked(leaseRes.failureCode, leaseRes.reason);
      }
      return await finalizeCollab(
        "blocked",
        false,
        "preflight",
        failCode,
        `Blocked: ${leaseRes.reason}`,
        leaseRes.reason,
        ...(resumed ? [{ skipTaskCollabIdUpdate: true }] : []),
      );
    }
    workspaceLeaseToken = leaseRes.lease.leaseToken;

    const finalizeIfCancelledBetweenStages = async (
      stage: CollabStage,
      message: string,
    ): Promise<PersistentCollabResult | null> => {
      const cur = store.getTask(activeTaskId);
      if (
        !executionAbortController.signal.aborted &&
        cur?.status !== "cancelling" &&
        cur?.status !== "cancelled"
      ) {
        return null;
      }
      if (cur !== null && cur.status !== "cancelled") {
        const cancellation = orchestrator.cancelTask(activeTaskId, message, workspaceLeaseToken);
        if (!cancellation.cancelled) {
          unconfirmedExitOccurred = true;
          return await finalizeCollab(
            "blocked", false, stage, "writer_blocked_unconfirmed_exit",
            "Blocked: cancellation exit has not been confirmed.", cancellation.reason,
          );
        }
      }
      return await finalizeCollab("cancelled", false, stage, "cancelled", message, message);
    };

    const maxStages = options.maxStagesToExecute ?? 10;
    stagesExecuted = 0;

    while (stagesExecuted < maxStages) {
      const currentTask = store.getTask(activeTaskId);
      if (currentTask === null) {
        throw new Error(`Persisted task disappeared unexpectedly: ${activeTaskId}`);
      }
      const cancelledBeforeNode = await finalizeIfCancelledBetweenStages(
        "preflight",
        "Multi-role collaboration was cancelled before starting next stage.",
      );
      if (cancelledBeforeNode !== null) {
        return cancelledBeforeNode;
      }

      const readyNode = store
        .listNodes(activeTaskId)
        .find(
          (n) =>
            n.requirementVersion === currentTask.currentRequirementVersion &&
            n.status === "ready",
        );
      if (readyNode === undefined) {
        break;
      }

      if (readyNode.nodeType === "design") {
        const cancelledRes = await finalizeIfCancelledBetweenStages(
          "preflight",
          "Multi-role collaboration was cancelled before Designer stage.",
        );
        if (cancelledRes !== null) {
          return cancelledRes;
        }

        const startRes = orchestrator.startNodeAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: options.designerProfile.tool.kind,
          executionMode:
            options.designerProfile.tool.kind === "mock"
              ? "mock"
              : testHooks?.designerHooks?.adapterHooks?.fakeCliInvocation !== undefined
                ? "fake_cli"
                : "real_cli",
          workspaceLeaseToken,
          requireWorkspaceLease: true,
        });
        if (!startRes.started) {
          return await finalizeCollab(
            "blocked",
            false,
            "designer",
            "writer_busy",
            `Blocked starting Designer node: ${startRes.reason}`,
            startRes.reason,
          );
        }

        const designOptions = {
          designerProfile: options.designerProfile,
          requirement: effectiveRequirement,
          ...(effectiveProjectGuidelines !== undefined
            ? { projectGuidelines: effectiveProjectGuidelines }
            : {}),
          evidenceBaseDir: reportEvidenceBaseDir,
          signal: executionAbortController.signal,
          designerEnvSource: designerEnv,
          explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
        };
        const designReport: DesignReport =
          testHooks !== undefined
            ? await runDesignAnalysisForTest(designOptions, testHooks.designerHooks)
            : await runDesignAnalysis(designOptions);

        latestDesignReport = designReport;
        designerEntry = {
          role: "designer",
          executed: true,
          status: designReport.status,
          failureCode: designReport.failureCode,
          participant: designReport.designer,
          reportPath: designReport.evidence.reportPath,
        };
        if (designReport.warnings !== undefined) {
          for (const warning of designReport.warnings) {
            collabWarnings.push(`[designer] ${warning}`);
          }
        }

        const designExitConfirmed = designReport.designerExecution?.exitConfirmed ?? null;
        const taskAfterDesign = store.getTask(activeTaskId);
        const cancelRequestedDuringDesign =
          taskAfterDesign?.status === "cancelling" || executionAbortController.signal.aborted;
        const designReady =
          !cancelRequestedDuringDesign &&
          designReport.status === "passed" &&
          designReport.designReadiness === "ready" &&
          designReport.design !== null &&
          designExitConfirmed === true;
        let designOutcome: Exclude<AttemptStatus, "running" | "superseded"> = designReady
          ? "completed"
          : mapRoleStatusToAttemptOutcome(
              designReport.status,
              designReport.failureCode,
              designExitConfirmed,
            );
        if (
          cancelRequestedDuringDesign &&
          designOutcome !== "unconfirmed_exit" &&
          designOutcome !== "unknown_outcome"
        ) {
          designOutcome = designExitConfirmed === false ? "unconfirmed_exit" : "cancelled";
        }
        if (designOutcome === "unconfirmed_exit" || designOutcome === "unknown_outcome") {
          unconfirmedExitOccurred = true;
        }

        const designEvidences: EvidenceInput[] = [];
        const designReportEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          designReport.evidence.reportPath,
          "design_report",
          {
            requirementVersion: readyNode.requirementVersion,
            summary: {
              designId: designReport.designId,
              status: designReport.status,
              designReadiness: designReport.designReadiness,
              criterionCount: designReport.design?.acceptanceCriteria.length ?? 0,
            },
          },
        );
        if (designReportEv !== null) {
          designEvidences.push(designReportEv);
        }

        const designCompletion = orchestrator.submitAttemptCompletion({
          workspaceLeaseToken,
          eventId: `evt-design-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          outcome: designOutcome,
          resultSummary: designReport.orchestratorDecision,
          failureCode:
            designOutcome === "cancelled"
              ? "cancelled"
              : designOutcome === "unconfirmed_exit"
                ? "exit_unconfirmed"
                : designReady
                  ? null
                  : (designReport.failureCode ?? "design_not_ready"),
          errorSummary: designReport.sanitizedError,
          artifactSealed: designOutcome !== "unconfirmed_exit" && designOutcome !== "unknown_outcome",
          telemetry: buildTelemetryFromParticipant(
            designReport.designer,
            designExitConfirmed,
            {
              reportPath: designReport.evidence.reportPath,
              stdoutPath: designReport.evidence.designerStdoutPath,
              stderrPath: designReport.evidence.designerStderrPath,
            },
          ),
          evidences: designEvidences,
          ...(designReady && designReport.design !== null
            ? {
                frozenDesign: {
                  requirementSummary: designReport.design.requirementSummary,
                  acceptanceCriteria: designReport.design.acceptanceCriteria,
                  sourceDesignId: designReport.designId,
                  sourceReportPath: designReport.evidence.reportPath,
                },
              }
            : {}),
        });

        stagesExecuted += 1;

        if (!designReady || !designCompletion.accepted) {
          const finalStatus: RunStatus =
            designOutcome === "cancelled"
              ? "cancelled"
              : designOutcome === "unconfirmed_exit" || designOutcome === "unknown_outcome"
                ? "blocked"
                : designReport.status === "passed"
                  ? "failed"
                  : designReport.status;
          const finalFailureCode: FailureCode =
            designOutcome === "cancelled"
              ? "cancelled"
              : designOutcome === "unconfirmed_exit" || designOutcome === "unknown_outcome"
                ? "exit_unconfirmed"
                : (designReport.failureCode ?? "design_not_ready");
          const msg =
            designReport.sanitizedError ??
            (!designCompletion.accepted
              ? designCompletion.reason
              : `Designer did not reach ready state (status=${designReport.status}, readiness=${designReport.designReadiness}).`);
          return await finalizeCollab(
            finalStatus,
            false,
            "designer",
            finalFailureCode,
            `Stopped at Designer stage: ${designReport.orchestratorDecision}`,
            msg,
          );
        }

        if (designReport.design !== null) {
          sharedAcceptanceBasis = {
            designId: designReport.designId,
            requirementSummary: designReport.design.requirementSummary,
            criterionIds: designReport.design.acceptanceCriteria.map((c) => c.id.trim()),
            developerMatchedDesign: false,
            reviewerMatchedDesign: false,
          };
        }
      } else if (readyNode.nodeType === "develop") {
        const cancelledRes = await finalizeIfCancelledBetweenStages(
          "developer",
          "Multi-role collaboration was cancelled before Developer stage.",
        );
        if (cancelledRes !== null) {
          return cancelledRes;
        }

        const frozenReq = store.getRequirementVersion(activeTaskId, readyNode.requirementVersion);
        const designIdForDev =
          frozenReq?.sourceDesignId ?? latestDesignReport?.designId ?? undefined;
        if (designIdForDev === undefined) {
          return await finalizeCollab(
            "blocked",
            false,
            "developer",
            "design_not_ready",
            "Blocked: Developer node has no bound frozen design report in persisted requirement version.",
            "Frozen design reference missing in persisted requirement version.",
          );
        }

        const startRes = orchestrator.startNodeAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: options.developerProfile.tool.kind,
          executionMode:
            options.developerProfile.tool.kind === "mock"
              ? "mock"
              : testHooks?.developerHooks?.fakeCliInvocation !== undefined
                ? "fake_cli"
                : "real_cli",
          workspaceLeaseToken,
          requireWorkspaceLease: true,
        });
        if (!startRes.started) {
          return await finalizeCollab(
            "blocked",
            false,
            "developer",
            "writer_busy",
            `Blocked starting Developer node: ${startRes.reason}`,
            startRes.reason,
          );
        }

        const developerOptions = {
          profile: options.developerProfile,
          evidenceBaseDir: reportEvidenceBaseDir,
          designReportPath: designIdForDev,
          ...(options.developerProfile.tool.kind === "mock" &&
          options.developerMockScenario !== undefined
            ? { mockScenario: options.developerMockScenario }
            : {}),
          signal: executionAbortController.signal,
          explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
        };
        const developerReport: RunReport =
          testHooks !== undefined
            ? await runAgentTaskForTest(developerOptions, {
                ...(testHooks.developerHooks ?? {}),
                envSource: testHooks.developerHooks?.envSource ?? developerEnv,
              })
            : await runAgentTask(developerOptions);

        latestDeveloperReport = developerReport;
        const devParticipant = buildDeveloperParticipantFromRunReport(
          developerReport,
          options.developerProfile,
        );
        developerEntry = {
          role: "developer",
          executed: true,
          status: developerReport.status,
          failureCode: developerReport.failureCode,
          participant: devParticipant,
          reportPath: developerReport.evidence.reportPath,
        };
        if (developerReport.warnings !== undefined) {
          for (const warning of developerReport.warnings) {
            collabWarnings.push(`[developer] ${warning}`);
          }
        }

        const expectedCriteriaCount =
          frozenReq?.acceptanceCriteria.length ??
          latestDesignReport?.design?.acceptanceCriteria.length ??
          0;
        const developerMatchedDesign =
          developerReport.frozenDesignId === designIdForDev &&
          developerReport.frozenAcceptanceCriteria !== undefined &&
          developerReport.frozenAcceptanceCriteria.length === expectedCriteriaCount;
        sharedAcceptanceBasis = {
          ...sharedAcceptanceBasis,
          developerMatchedDesign,
        };

        programmaticVerification = computeProgrammaticSummary(developerReport);

        const devExitConfirmed = developerReport.actorExecution?.exitConfirmed ?? null;
        const taskAfterDev = store.getTask(activeTaskId);
        const cancelRequestedDuringDev =
          taskAfterDev?.status === "cancelling" || executionAbortController.signal.aborted;

        const canContinueToDiagnosticReview =
          !cancelRequestedDuringDev &&
          effectiveAllowDiagnosticReview &&
          developerReport.status === "blocked" &&
          developerReport.candidateArtifact !== undefined &&
          developerReport.candidateArtifact !== null &&
          programmaticVerification.passed &&
          devExitConfirmed === true;

        let devOutcome: Exclude<AttemptStatus, "running" | "superseded"> =
          mapRoleStatusToAttemptOutcome(
            developerReport.status,
            developerReport.failureCode,
            devExitConfirmed,
          );
        if (
          cancelRequestedDuringDev &&
          devOutcome !== "unconfirmed_exit" &&
          devOutcome !== "unknown_outcome"
        ) {
          devOutcome = devExitConfirmed === false ? "unconfirmed_exit" : "cancelled";
        }

        let sealFailureCode: FailureCode | null = null;
        let sealFailureReason: string | null = null;
        let sealedCandidatePayload:
          | {
              readonly sourceRunId: string;
              readonly diffSha256: string;
              readonly snapshotSha256: string;
              readonly diffText: string;
              readonly allowedPaths: readonly string[];
              readonly candidateDigest: string;
              readonly candidateDigestVersion: typeof CURRENT_CANDIDATE_DIGEST_VERSION;
              readonly changedFiles: readonly string[];
              readonly diffPath: string;
              readonly reportPath: string;
            }
          | undefined;

        if (
          devOutcome !== "cancelled" &&
          devOutcome !== "unconfirmed_exit" &&
          devOutcome !== "unknown_outcome" &&
          developerReport.candidateArtifact !== undefined &&
          developerReport.candidateArtifact !== null &&
          developerReport.evidence.diffPath !== null
        ) {
          const diffAbsPath = resolveEvidencePath(
            reportEvidenceBaseDir,
            developerReport.evidence.diffPath,
          );
          const diffText = await readFile(diffAbsPath, "utf8").catch(() => "");
          // P1-1: Compute canonical candidateDigest with clean-replayed workspaceSnapshot matching reviewRunner.
          const replayed = await computeReplayedCandidateDigest({
            developerRunId: developerReport.runId,
            allowedPaths: developerReport.candidateArtifact.allowedPaths,
            diffText,
            ...(frozenReq?.frozenRequirementSummary !== null &&
            frozenReq?.frozenRequirementSummary !== undefined
              ? { requirementSummary: frozenReq.frozenRequirementSummary }
              : {}),
            ...(frozenReq !== null && frozenReq.acceptanceCriteria.length > 0
              ? { acceptanceCriteria: frozenReq.acceptanceCriteria }
              : {}),
            timeoutMs: options.developerProfile.policy.timeoutMs,
            killGraceMs: options.developerProfile.policy.killGraceMs,
            confirmExitTimeoutMs: options.developerProfile.policy.confirmExitTimeoutMs,
            signal: executionAbortController.signal,
            extraSecrets: allRuntimeSecrets,
          });
          if (!replayed.ok) {
            if (!replayed.exitConfirmed) {
              devOutcome = "unconfirmed_exit";
              sealFailureCode = "exit_unconfirmed";
              sealFailureReason = replayed.reason;
            } else {
              devOutcome = "failed";
              sealFailureCode = "clean_replay_failed";
              sealFailureReason = `Failed to seal candidate digest via clean replay: ${replayed.reason}`;
            }
          } else if (
            replayed.snapshotSha256 !== developerReport.candidateArtifact.candidateSnapshotSha256
          ) {
            devOutcome = "failed";
            sealFailureCode = "candidate_evidence_mismatch";
            sealFailureReason = `Replayed workspace snapshot digest (${replayed.snapshotSha256}) does not match developer candidateSnapshotSha256 (${developerReport.candidateArtifact.candidateSnapshotSha256}).`;
          } else {
            sealedCandidatePayload = {
              sourceRunId: developerReport.runId,
              diffSha256: developerReport.candidateArtifact.diffSha256,
              snapshotSha256: replayed.snapshotSha256,
              diffText,
              allowedPaths: developerReport.candidateArtifact.allowedPaths,
              candidateDigest: replayed.candidateDigest,
              candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
              changedFiles: developerReport.candidateArtifact.changedFiles,
              diffPath: developerReport.evidence.diffPath,
              reportPath: developerReport.evidence.reportPath,
            };
          }
        }

        if (devOutcome === "unconfirmed_exit" || devOutcome === "unknown_outcome") {
          unconfirmedExitOccurred = true;
        }

        const devEvidences: EvidenceInput[] = [];
        const devReportEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          developerReport.evidence.reportPath,
          "developer_report",
          {
            requirementVersion: readyNode.requirementVersion,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            summary: {
              runId: developerReport.runId,
              status: developerReport.status,
              failureCode: developerReport.failureCode,
              programmaticPassed: programmaticVerification.passed,
            },
          },
        );
        if (devReportEv !== null) {
          devEvidences.push(devReportEv);
        }
        const devDiffEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          developerReport.evidence.diffPath,
          "candidate_diff",
          {
            requirementVersion: readyNode.requirementVersion,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            summary: {
              changedFiles: developerReport.changes?.changedFiles ?? [],
            },
          },
        );
        if (devDiffEv !== null) {
          devEvidences.push(devDiffEv);
        }
        const baseVerifEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          developerReport.evidence.baselineVerifierPath,
          "baseline_verifier",
          {
            requirementVersion: readyNode.requirementVersion,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            summary: {
              status: developerReport.baselineAssertions?.status ?? null,
              passedTests: developerReport.baselineAssertions?.passedTests ?? null,
              totalTests: developerReport.baselineAssertions?.totalTests ?? null,
            },
          },
        );
        if (baseVerifEv !== null) {
          devEvidences.push(baseVerifEv);
        }
        const candVerifEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          developerReport.evidence.candidateVerifierPath,
          "candidate_verifier",
          {
            requirementVersion: readyNode.requirementVersion,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            summary: {
              status: developerReport.candidateAssertions?.status ?? null,
              passedTests: developerReport.candidateAssertions?.passedTests ?? null,
              totalTests: developerReport.candidateAssertions?.totalTests ?? null,
            },
          },
        );
        if (candVerifEv !== null) {
          devEvidences.push(candVerifEv);
        }
        const replayVerifEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          developerReport.evidence.cleanReplayVerifierPath,
          "clean_replay_verifier",
          {
            requirementVersion: readyNode.requirementVersion,
            verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
            summary: {
              status: developerReport.cleanReplayAssertions?.status ?? null,
              passedTests: developerReport.cleanReplayAssertions?.passedTests ?? null,
              totalTests: developerReport.cleanReplayAssertions?.totalTests ?? null,
            },
          },
        );
        if (replayVerifEv !== null) {
          devEvidences.push(replayVerifEv);
        }

        const effectiveCanContinueToDiagnosticReview =
          canContinueToDiagnosticReview &&
          devOutcome === "blocked" &&
          sealedCandidatePayload !== undefined;

        const devCompletion = orchestrator.submitAttemptCompletion({
          workspaceLeaseToken,
          eventId: `evt-develop-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          outcome: devOutcome,
          resultSummary: `Developer status=${developerReport.status} (programmaticPassed=${String(programmaticVerification.passed)})`,
          failureCode:
            devOutcome === "cancelled"
              ? "cancelled"
              : (sealFailureCode ?? developerReport.failureCode),
          errorSummary: sealFailureReason ?? developerReport.sanitizedError,
          artifactSealed:
            devOutcome !== "unconfirmed_exit" &&
            devOutcome !== "unknown_outcome" &&
            sealedCandidatePayload !== undefined,
          telemetry: buildTelemetryFromParticipant(
            devParticipant,
            devOutcome === "unconfirmed_exit" ? false : devExitConfirmed,
            {
              reportPath: developerReport.evidence.reportPath,
              diffPath: developerReport.evidence.diffPath,
              stdoutPath: developerReport.evidence.actorStdoutPath,
              stderrPath: developerReport.evidence.actorStderrPath,
            },
          ),
          evidences: devEvidences,
          verificationPlanVersion: DEFAULT_VERIFICATION_PLAN_VERSION,
          allowDiagnosticDispatchOnBlocked: effectiveCanContinueToDiagnosticReview,
          ...(sealedCandidatePayload !== undefined
            ? { sealedCandidate: sealedCandidatePayload }
            : {}),
        });

        stagesExecuted += 1;

        const devPassed =
          devOutcome === "completed" &&
          developerReport.status === "passed" &&
          sealedCandidatePayload !== undefined;
        if ((!devPassed && !effectiveCanContinueToDiagnosticReview) || !devCompletion.accepted) {
          const finalStatus: RunStatus =
            devOutcome === "cancelled"
              ? "cancelled"
              : devOutcome === "unconfirmed_exit" || devOutcome === "unknown_outcome"
                ? "blocked"
                : developerReport.status === "passed"
                  ? "failed"
                  : developerReport.status;
          const finalFailureCode: FailureCode =
            devOutcome === "cancelled"
              ? "cancelled"
              : devOutcome === "unconfirmed_exit" || devOutcome === "unknown_outcome"
                ? "exit_unconfirmed"
                : (sealFailureCode ??
                  developerReport.failureCode ??
                  "programmatic_verification_failed");
          const msg =
            sealFailureReason ??
            developerReport.sanitizedError ??
            (!devCompletion.accepted
              ? devCompletion.reason
              : `Developer stage did not pass (status=${developerReport.status}, failureCode=${String(developerReport.failureCode)}).`);
          return await finalizeCollab(
            finalStatus,
            false,
            "developer",
            finalFailureCode,
            `Stopped at Developer stage (${finalStatus}/${String(finalFailureCode)}); Reviewer not launched.`,
            msg,
          );
        }
      } else if (readyNode.nodeType === "review") {
        const cancelledRes = await finalizeIfCancelledBetweenStages(
          "reviewer",
          "Multi-role collaboration was cancelled before Reviewer stage.",
        );
        if (cancelledRes !== null) {
          return cancelledRes;
        }

        const frozenReq = store.getRequirementVersion(activeTaskId, readyNode.requirementVersion);
        const boundCandidate =
          readyNode.candidateId !== null ? store.getCandidate(readyNode.candidateId) : null;
        if (boundCandidate === null || frozenReq === null || frozenReq.sourceDesignId === null) {
          return await finalizeCollab(
            "blocked",
            false,
            "reviewer",
            "candidate_evidence_mismatch",
            "Blocked: Review node lacks bound candidate or frozen requirement in persisted state.",
            "Review node is missing persisted candidate or frozen design reference.",
          );
        }

        const startRes = orchestrator.startNodeAttempt({
          taskId: activeTaskId,
          nodeId: readyNode.nodeId,
          executorKind: options.reviewerProfile.tool.kind,
          executionMode:
            options.reviewerProfile.tool.kind === "mock"
              ? "mock"
              : testHooks?.reviewerHooks?.adapterHooks?.fakeCliInvocation !== undefined
                ? "fake_cli"
                : "real_cli",
          workspaceLeaseToken,
          requireWorkspaceLease: true,
        });
        if (!startRes.started) {
          return await finalizeCollab(
            "blocked",
            false,
            "reviewer",
            "writer_busy",
            `Blocked starting Reviewer node: ${startRes.reason}`,
            startRes.reason,
          );
        }

        const reviewOptions = {
          reviewerProfile: options.reviewerProfile,
          developerReportPath: boundCandidate.sourceRunId,
          designReportPath: frozenReq.sourceDesignId,
          independencePolicy: effectiveIndependencePolicy,
          evidenceBaseDir: reportEvidenceBaseDir,
          signal: executionAbortController.signal,
          reviewerEnvSource: reviewerEnv,
          explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
        };
        const reviewReport =
          testHooks !== undefined
            ? await runIndependentReviewForTest(reviewOptions, testHooks.reviewerHooks)
            : await runIndependentReview(reviewOptions);

        reviewerEntry = {
          role: "reviewer",
          executed: true,
          status: reviewReport.status,
          failureCode: reviewReport.failureCode,
          participant: reviewReport.reviewer,
          reportPath: reviewReport.evidence.reportPath,
        };
        if (reviewReport.warnings !== undefined) {
          for (const warning of reviewReport.warnings) {
            collabWarnings.push(`[reviewer] ${warning}`);
          }
        }
        independence = reviewReport.independence;

        const reviewerMatchedDesign =
          reviewReport.frozenDesignId === frozenReq.sourceDesignId &&
          reviewReport.frozenAcceptanceCriteria !== undefined &&
          reviewReport.frozenAcceptanceCriteria.length === frozenReq.acceptanceCriteria.length;
        sharedAcceptanceBasis = {
          ...sharedAcceptanceBasis,
          reviewerMatchedDesign,
        };

        const reviewExitConfirmed = reviewReport.reviewerExecution?.exitConfirmed ?? null;
        const taskAfterReview = store.getTask(activeTaskId);
        const cancelRequestedDuringReview =
          taskAfterReview?.status === "cancelling" || executionAbortController.signal.aborted;

        let reviewOutcomeStatus: Exclude<AttemptStatus, "running" | "superseded"> =
          mapRoleStatusToAttemptOutcome(
            reviewReport.status,
            reviewReport.failureCode,
            reviewExitConfirmed,
          );
        if (
          cancelRequestedDuringReview &&
          reviewOutcomeStatus !== "unconfirmed_exit" &&
          reviewOutcomeStatus !== "unknown_outcome"
        ) {
          reviewOutcomeStatus = reviewExitConfirmed === false ? "unconfirmed_exit" : "cancelled";
        }

        // P1-1: Recompute canonical candidateDigest (including workspaceSnapshot) from disk diff + frozen requirement.
        const diffAbsPath = resolveEvidencePath(reportEvidenceBaseDir, boundCandidate.diffPath);
        const currentDiffText = await readFile(diffAbsPath, "utf8").catch(() => "");
        let recomputedDigest = "";
        let digestCheckFailureCode: FailureCode | null = null;
        let digestCheckReason: string | null = null;
        if (
          reviewOutcomeStatus !== "cancelled" &&
          reviewOutcomeStatus !== "unconfirmed_exit" &&
          reviewOutcomeStatus !== "unknown_outcome"
        ) {
          const replayed = await computeReplayedCandidateDigest({
            developerRunId: boundCandidate.sourceRunId,
            allowedPaths: latestDeveloperReport?.candidateArtifact?.allowedPaths ?? ["src/tags.mjs"],
            diffText: currentDiffText,
            ...(frozenReq.frozenRequirementSummary !== null
              ? { requirementSummary: frozenReq.frozenRequirementSummary }
              : {}),
            ...(frozenReq.acceptanceCriteria.length > 0
              ? { acceptanceCriteria: frozenReq.acceptanceCriteria }
              : {}),
            timeoutMs: options.reviewerProfile.policy.timeoutMs,
            killGraceMs: options.reviewerProfile.policy.killGraceMs,
            confirmExitTimeoutMs: options.reviewerProfile.policy.confirmExitTimeoutMs,
            signal: executionAbortController.signal,
            extraSecrets: allRuntimeSecrets,
          });
          if (!replayed.ok) {
            if (!replayed.exitConfirmed) {
              reviewOutcomeStatus = "unconfirmed_exit";
              digestCheckFailureCode = "exit_unconfirmed";
              digestCheckReason = replayed.reason;
            } else {
              reviewOutcomeStatus = "failed";
              digestCheckFailureCode = "clean_replay_failed";
              digestCheckReason = `Failed to re-verify candidate digest via clean replay: ${replayed.reason}`;
            }
          } else {
            recomputedDigest = replayed.candidateDigest;
            if (recomputedDigest !== boundCandidate.candidateDigest) {
              digestCheckFailureCode = "candidate_evidence_mismatch";
              digestCheckReason = `Recomputed candidate digest (${recomputedDigest}) does not match persisted candidate digest (${boundCandidate.candidateDigest}).`;
            } else if (
              reviewReport.candidateDigest !== null &&
              reviewReport.candidateDigest !== boundCandidate.candidateDigest
            ) {
              digestCheckFailureCode = "candidate_evidence_mismatch";
              digestCheckReason = `ReviewReport candidateDigest (${reviewReport.candidateDigest}) does not match persisted candidate digest (${boundCandidate.candidateDigest}).`;
            }
          }
        }

        if (reviewOutcomeStatus === "unconfirmed_exit" || reviewOutcomeStatus === "unknown_outcome") {
          unconfirmedExitOccurred = true;
        }

        const devStatusOk =
          (latestDeveloperReport?.status ?? developerEntry.status) === "passed";
        const designStatusOk =
          (latestDesignReport?.status ?? designerEntry.status) === "passed";
        const digestBoundOk =
          digestCheckFailureCode === null &&
          recomputedDigest === boundCandidate.candidateDigest &&
          reviewReport.candidateDigest === boundCandidate.candidateDigest &&
          reviewReport.candidateDigestVersion === boundCandidate.candidateDigestVersion;
        const deliveryEligible =
          !cancelRequestedDuringReview &&
          reviewOutcomeStatus === "completed" &&
          digestBoundOk &&
          designStatusOk &&
          devStatusOk &&
          programmaticVerification.passed &&
          sharedAcceptanceBasis.developerMatchedDesign &&
          reviewerMatchedDesign &&
          reviewReport.status === "passed" &&
          reviewReport.deliveryEligible === true &&
          reviewReport.independence.passed;

        const reviewEvidences: EvidenceInput[] = [];
        const revReportEv = collectEvidenceInputFromRelPath(
          reportEvidenceBaseDir,
          reviewReport.evidence.reportPath,
          "review_report",
          {
            requirementVersion: readyNode.requirementVersion,
            candidateId: boundCandidate.candidateId,
            candidateDigest:
              recomputedDigest.length > 0 ? recomputedDigest : boundCandidate.candidateDigest,
            verificationPlanVersion:
              readyNode.verificationPlanVersion ?? DEFAULT_VERIFICATION_PLAN_VERSION,
            summary: {
              reviewId: reviewReport.reviewId,
              status: reviewReport.status,
              deliveryEligible,
              verdict: reviewReport.review?.verdict ?? null,
              independencePassed: reviewReport.independence.passed,
              reviewCandidateDigest: reviewReport.candidateDigest,
            },
          },
        );
        if (revReportEv !== null) {
          reviewEvidences.push(revReportEv);
        }

        const revCompletion = orchestrator.submitAttemptCompletion({
          workspaceLeaseToken,
          eventId: `evt-review-${startRes.attempt.attemptId}`,
          taskId: activeTaskId,
          requirementVersion: readyNode.requirementVersion,
          nodeId: readyNode.nodeId,
          round: readyNode.round,
          attemptId: startRes.attempt.attemptId,
          attemptNo: startRes.attempt.attemptNo,
          leaseToken: startRes.attempt.leaseToken,
          outcome: reviewOutcomeStatus,
          resultSummary: reviewReport.orchestratorDecision,
          failureCode:
            reviewOutcomeStatus === "cancelled"
              ? "cancelled"
              : deliveryEligible
                ? null
                : (digestCheckFailureCode ?? reviewReport.failureCode),
          errorSummary: digestCheckReason ?? reviewReport.sanitizedError,
          artifactSealed:
            reviewOutcomeStatus !== "unconfirmed_exit" &&
            reviewOutcomeStatus !== "unknown_outcome",
          telemetry: buildTelemetryFromParticipant(
            reviewReport.reviewer,
            reviewOutcomeStatus === "unconfirmed_exit" ? false : reviewExitConfirmed,
            {
              reportPath: reviewReport.evidence.reportPath,
              stdoutPath: reviewReport.evidence.reviewerStdoutPath,
              stderrPath: reviewReport.evidence.reviewerStderrPath,
            },
          ),
          evidences: reviewEvidences,
          reviewOutcome: {
            candidateId: boundCandidate.candidateId,
            candidateDigest:
              recomputedDigest.length > 0 ? recomputedDigest : boundCandidate.candidateDigest,
            verificationPlanVersion:
              readyNode.verificationPlanVersion ?? DEFAULT_VERIFICATION_PLAN_VERSION,
            deliveryEligible,
            summary: reviewReport.orchestratorDecision,
          },
        });

        stagesExecuted += 1;

        if (deliveryEligible && revCompletion.accepted) {
          return await finalizeCollab(
            "passed",
            true,
            "completed",
            null,
            `Passed (delivery-eligible): Designer (${frozenReq.sourceDesignId}) acceptance basis shared across Developer (${boundCandidate.sourceRunId}) and Reviewer (${reviewReport.reviewId}); programmatic assertions, clean-copy replay, read-only boundaries, and ${effectiveIndependencePolicy} independence policy satisfied.`,
            null,
          );
        }

        const finalStatus: RunStatus =
          reviewOutcomeStatus === "cancelled"
            ? "cancelled"
            : reviewOutcomeStatus === "unconfirmed_exit" || reviewOutcomeStatus === "unknown_outcome"
              ? "blocked"
              : reviewReport.status === "passed"
                ? "failed"
                : reviewReport.status;
        const finalFailureCode: FailureCode =
          reviewOutcomeStatus === "cancelled"
            ? "cancelled"
            : reviewOutcomeStatus === "unconfirmed_exit" || reviewOutcomeStatus === "unknown_outcome"
              ? "exit_unconfirmed"
              : digestCheckFailureCode !== null
                ? digestCheckFailureCode
                : !revCompletion.accepted
                  ? "candidate_evidence_mismatch"
                  : (reviewReport.failureCode ??
                    ((latestDeveloperReport?.status ?? developerEntry.status) === "blocked"
                      ? "upstream_developer_blocked"
                      : "review_changes_requested"));
        const finalError =
          digestCheckReason ??
          (!revCompletion.accepted
            ? revCompletion.reason
            : (reviewReport.sanitizedError ??
              `Independent review did not grant delivery eligibility (status=${reviewReport.status}, failureCode=${String(reviewReport.failureCode)}).`));
        return await finalizeCollab(
          finalStatus,
          false,
          "reviewer",
          finalFailureCode,
          `Stopped at Reviewer stage (NOT delivery-eligible): ${reviewReport.orchestratorDecision}`,
          finalError,
        );
      } else {
        // P2-2: Unsupported node type (e.g., test_plan / verify) must block explicitly instead of silently pausing.
        const msg = `Node "${readyNode.nodeKey}" (type="${readyNode.nodeType}") is not executable by the V02-A multi-role CLI runner.`;
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          "role_not_implemented",
          `Blocked: ${msg}`,
          msg,
          { skipTaskCollabIdUpdate: true },
        );
      }
    }

    const cancelledAfterLoop = await finalizeIfCancelledBetweenStages(
      "preflight",
      "Multi-role collaboration was cancelled.",
    );
    if (cancelledAfterLoop !== null) {
      return cancelledAfterLoop;
    }

    // P2-2: Only return paused=true when caller explicitly set maxStagesToExecute, real progress occurred, and supported ready nodes remain.
    const postLoopTask = store.getTask(activeTaskId);
    const remainingSupportedReadyNodes =
      postLoopTask !== null
        ? store
            .listNodes(activeTaskId)
            .filter(
              (n) =>
                n.requirementVersion === postLoopTask.currentRequirementVersion &&
                n.status === "ready" &&
                (n.nodeType === "design" || n.nodeType === "develop" || n.nodeType === "review"),
            )
        : [];
    if (
      options.maxStagesToExecute !== undefined &&
      stagesExecuted > 0 &&
      stagesExecuted >= options.maxStagesToExecute &&
      remainingSupportedReadyNodes.length > 0
    ) {
      paused = true;
      return {
        taskId: activeTaskId,
        stateDbPath,
        paused: true,
        resumed,
        report: null,
        detail: orchestrator.getTaskDetail(activeTaskId),
        recovery: recoveryResult,
      };
    }

    const noProgressMsg = `No supported executable stages made progress for task ${activeTaskId} (stagesExecuted=${String(stagesExecuted)}, workflowMode=${postLoopTask?.workflowMode ?? "unknown"}).`;
    return await finalizeCollab(
      "blocked",
      false,
      "preflight",
      "role_not_implemented",
      `Blocked: ${noProgressMsg}`,
      noProgressMsg,
      { skipTaskCollabIdUpdate: true },
    );
  } catch (err: unknown) {
    const safeErr = sanitizeThrownError(err, allRuntimeSecrets);
    const skipMutationOnFailedResume = resumed && stagesExecuted === 0;
    if (taskPersisted && !skipMutationOnFailedResume) {
      const cur = store.getTask(activeTaskId);
      if (cur !== null && (cur.status === "queued" || cur.status === "running")) {
        orchestrator.transitionTaskStatus({
          taskId: activeTaskId,
          targetStatus: "failed",
          reason: safeErr.message,
          failureCode: "verifier_error",
        });
      }
    }
    return await finalizeCollab(
      "failed",
      false,
      "preflight",
      "verifier_error",
      "Failed: unexpected error during multi-role collaboration orchestration.",
      safeErr.message,
      ...(skipMutationOnFailedResume ? [{ skipTaskCollabIdUpdate: true }] : []),
    );
  } finally {
    clearInterval(cancelPollTimer);
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
    if (workspaceLeaseToken !== null && !unconfirmedExitOccurred) {
      try {
        orchestrator.releaseWorkspaceLease(effectiveWorkspaceKey, workspaceLeaseToken, activeTaskId);
      } catch {
        // Best-effort lease release on cleanup.
      }
    }
    store.close();
  }
}

function resolveCollabReportPath(reportRef: string, evidenceBaseDir: string): string {
  const trimmed = reportRef.trim();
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
    if (trimmed.startsWith("collab-") && (trimmed.includes("..") || trimmed.includes("\\"))) {
      throw new Error(`Unsafe collab report path rejected: ${redactText(trimmed)}`);
    }
    return path.resolve(trimmed);
  }
  throw new Error(`Invalid collab report reference format: ${redactText(trimmed)}`);
}

export async function readCollabReport(
  reportRef: string,
  evidenceBaseDir: string = getDefaultEvidenceBaseDir(),
): Promise<CollabReport> {
  const absPath = resolveCollabReportPath(reportRef, evidenceBaseDir);
  const raw = await readFile(absPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Collab report is not valid JSON: ${redactText(reportRef)}`);
  }
  if (!isCollabReport(parsed)) {
    throw new Error(`File is not a valid SoloForge v01-c.2 CollabReport: ${redactText(reportRef)}`);
  }
  return sanitizeCollabReport(parsed);
}

export async function listCollabIds(evidenceBaseDir: string): Promise<readonly string[]> {
  let entries: string[];
  try {
    entries = await readdir(evidenceBaseDir);
  } catch {
    return [];
  }
  return entries.filter((name) => name.startsWith("collab-") && SAFE_RUN_ID_PATTERN.test(name)).sort();
}
