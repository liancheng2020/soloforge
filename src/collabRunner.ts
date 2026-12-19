import { randomUUID } from "node:crypto";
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
  runDesignAnalysis,
  runDesignAnalysisForTest,
  type DesignTestHooks,
} from "./designRunner.js";
import {
  collectRuntimeSensitiveValues,
  inspectSessionHomeReference,
  isShortModelAlias,
  resolveEffectiveBillingMode,
  type ExecutionProfile,
} from "./executionConfig.js";
import {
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
  runIndependentReview,
  runIndependentReviewForTest,
  type ReviewTestHooks,
} from "./reviewRunner.js";
import {
  buildRealExecutionDisclosure,
  getDefaultEvidenceBaseDir,
  ISOLATION_NOTICE,
  runAdapterPreflight,
  runAgentTask,
  runAgentTaskForTest,
  type AgentInternalTestHooks,
  type RealExecutionDisclosure,
} from "./runner.js";
import {
  isCollabReport,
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
  type ModelVerificationSummary,
  type RoleParticipantSummary,
  type RunReport,
  type RunStatus,
  type UsageSummary,
} from "./types.js";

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
  readonly evidenceBaseDir?: string;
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

export async function runMultiRoleCollab(
  options: MultiRoleCollabOptions,
): Promise<CollabReport> {
  return runMultiRoleCollabInternal(options, undefined);
}

export async function runMultiRoleCollabForTest(
  options: MultiRoleCollabOptions,
  testHooks?: MultiRoleCollabTestHooks,
): Promise<CollabReport> {
  return runMultiRoleCollabInternal(options, testHooks);
}

async function runMultiRoleCollabInternal(
  options: MultiRoleCollabOptions,
  testHooks?: MultiRoleCollabTestHooks,
): Promise<CollabReport> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const collabId = createCollabId();
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const collabDir = path.join(evidenceBaseDir, collabId);
  const reportPath = path.join(collabDir, "report.json");
  const independencePolicy: IndependencePolicy = options.independencePolicy ?? "strict_cross_model";

  const designerEnv = options.designerEnvSource ?? process.env;
  const developerEnv = options.developerEnvSource ?? process.env;
  const reviewerEnv = options.reviewerEnvSource ?? process.env;
  const allRuntimeSecrets = [
    ...collectRuntimeSensitiveValues(options.designerProfile.connection, designerEnv),
    ...collectRuntimeSensitiveValues(options.developerProfile.connection, developerEnv),
    ...collectRuntimeSensitiveValues(options.reviewerProfile.connection, reviewerEnv),
  ];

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

  await mkdir(collabDir, { recursive: true });

  const finalizeCollab = async (
    status: RunStatus,
    deliveryEligible: boolean,
    stoppedAtStage: CollabStage,
    failureCode: FailureCode | null,
    orchestratorDecision: string,
    sanitizedError: string | null,
  ): Promise<CollabReport> => {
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
      requestedIndependencePolicy: independencePolicy,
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
    await writeFile(reportPath, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
    return sanitized;
  };

  try {
    // 1. Reject real repository paths before launching any role.
    try {
      rejectRealRepositoryPath(options.repoPath);
    } catch (repoErr: unknown) {
      const msg = sanitizeThrownError(repoErr, allRuntimeSecrets).message;
      return await finalizeCollab(
        "blocked",
        false,
        "preflight",
        "real_repo_rejected",
        "Blocked: real repository paths are not allowed in V01-C2.",
        msg,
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
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          check.failureCode,
          `Blocked: ${check.message}`,
          check.message,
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
      return await finalizeCollab(
        "blocked",
        false,
        "preflight",
        "role_permission_violation",
        `Blocked: ${msg}`,
        msg,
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
        return await finalizeCollab(
          "blocked",
          false,
          "preflight",
          "real_execution_unauthorized",
          "Blocked: explicit real execution authorization missing.",
          msg,
        );
      }
      for (const item of nonMockProfiles) {
        if (!item.profile.policy.allowRealExecution || !item.profile.policy.allowSendRepoContent) {
          const msg = `Role "${item.label}" profile does not authorize real execution and outbound fixture content (allowRealExecution=${String(item.profile.policy.allowRealExecution)}, allowSendRepoContent=${String(item.profile.policy.allowSendRepoContent)}).`;
          return await finalizeCollab(
            "blocked",
            false,
            "preflight",
            "real_execution_unauthorized",
            `Blocked: role "${item.label}" profile lacks real execution authorization.`,
            msg,
          );
        }
      }
    }

    if (options.signal?.aborted) {
      return await finalizeCollab(
        "cancelled",
        false,
        "preflight",
        "cancelled",
        "Cancelled before launching Designer.",
        "Multi-role collaboration was cancelled before starting.",
      );
    }

    // 4. Stage 1: Designer (read-only product design & numbered acceptance criteria).
    const designOptions = {
      designerProfile: options.designerProfile,
      ...(options.requirement !== undefined ? { requirement: options.requirement } : {}),
      ...(options.projectGuidelines !== undefined
        ? { projectGuidelines: options.projectGuidelines }
        : {}),
      evidenceBaseDir,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      designerEnvSource: designerEnv,
      explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
    };
    const designReport: DesignReport =
      testHooks !== undefined
        ? await runDesignAnalysisForTest(designOptions, testHooks.designerHooks)
        : await runDesignAnalysis(designOptions);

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

    if (
      designReport.status !== "passed" ||
      designReport.designReadiness !== "ready" ||
      designReport.design === null
    ) {
      const msg =
        designReport.sanitizedError ??
        `Designer did not reach ready state (status=${designReport.status}, readiness=${designReport.designReadiness}).`;
      return await finalizeCollab(
        designReport.status,
        false,
        "designer",
        designReport.failureCode ?? "design_not_ready",
        `Stopped at Designer stage: ${designReport.orchestratorDecision}`,
        msg,
      );
    }

    sharedAcceptanceBasis = {
      designId: designReport.designId,
      requirementSummary: designReport.design.requirementSummary,
      criterionIds: designReport.design.acceptanceCriteria.map((c) => c.id.trim()),
      developerMatchedDesign: false,
      reviewerMatchedDesign: false,
    };

    if (options.signal?.aborted) {
      return await finalizeCollab(
        "cancelled",
        false,
        "developer",
        "cancelled",
        "Cancelled after Designer completed and before launching Developer.",
        "Multi-role collaboration was cancelled before Developer stage.",
      );
    }

    // 5. Stage 2: Developer (implements frozen Designer acceptance criteria + independent assertions & clean replay).
    const developerOptions = {
      profile: options.developerProfile,
      evidenceBaseDir,
      designReportPath: designReport.designId,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
    };
    const developerReport: RunReport =
      testHooks !== undefined
        ? await runAgentTaskForTest(developerOptions, {
            ...(testHooks.developerHooks ?? {}),
            envSource: testHooks.developerHooks?.envSource ?? developerEnv,
          })
        : await runAgentTask(developerOptions);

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

    const developerMatchedDesign =
      developerReport.frozenDesignId === designReport.designId &&
      developerReport.frozenAcceptanceCriteria !== undefined &&
      developerReport.frozenAcceptanceCriteria.length ===
        designReport.design.acceptanceCriteria.length;
    sharedAcceptanceBasis = {
      ...sharedAcceptanceBasis,
      developerMatchedDesign,
    };

    const baselineStatus = developerReport.baselineAssertions?.status ?? null;
    const candidateStatus = developerReport.candidateAssertions?.status ?? null;
    const cleanReplayStatus = developerReport.cleanReplayAssertions?.status ?? null;
    const progPassed =
      baselineStatus === "failed" &&
      candidateStatus === "passed" &&
      (cleanReplayStatus === null || cleanReplayStatus === "passed") &&
      developerReport.changes !== null &&
      developerReport.changes.changedFiles.length > 0 &&
      developerReport.changes.unauthorizedPaths.length === 0 &&
      developerReport.changes.symlinkViolations.length === 0;
    programmaticVerification = {
      baselineStatus,
      candidateStatus,
      cleanReplayStatus,
      passed: progPassed,
    };

    const canContinueToDiagnosticReview =
      options.allowDiagnosticReviewOnBlockedDeveloper === true &&
      developerReport.status === "blocked" &&
      developerReport.candidateArtifact !== undefined &&
      developerReport.candidateArtifact !== null &&
      progPassed;

    if (developerReport.status !== "passed" && !canContinueToDiagnosticReview) {
      const msg =
        developerReport.sanitizedError ??
        `Developer stage did not pass (status=${developerReport.status}, failureCode=${String(developerReport.failureCode)}).`;
      return await finalizeCollab(
        developerReport.status,
        false,
        "developer",
        developerReport.failureCode ?? "programmatic_verification_failed",
        `Stopped at Developer stage (${developerReport.status}/${String(developerReport.failureCode)}); Reviewer not launched.`,
        msg,
      );
    }

    if (options.signal?.aborted) {
      return await finalizeCollab(
        "cancelled",
        false,
        "reviewer",
        "cancelled",
        "Cancelled after Developer completed and before launching Reviewer.",
        "Multi-role collaboration was cancelled before Reviewer stage.",
      );
    }

    // 6. Stage 3: Reviewer (fresh isolated read-only session verifying shared Designer AC-1..AC-N + Developer candidate).
    const reviewOptions = {
      reviewerProfile: options.reviewerProfile,
      developerReportPath: developerReport.runId,
      designReportPath: designReport.designId,
      independencePolicy,
      evidenceBaseDir,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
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
      reviewReport.frozenDesignId === designReport.designId &&
      reviewReport.frozenAcceptanceCriteria !== undefined &&
      reviewReport.frozenAcceptanceCriteria.length ===
        designReport.design.acceptanceCriteria.length;
    sharedAcceptanceBasis = {
      ...sharedAcceptanceBasis,
      reviewerMatchedDesign,
    };

    const deliveryEligible =
      designReport.status === "passed" &&
      developerReport.status === "passed" &&
      progPassed &&
      developerMatchedDesign &&
      reviewerMatchedDesign &&
      reviewReport.status === "passed" &&
      reviewReport.deliveryEligible === true &&
      reviewReport.independence.passed;

    if (deliveryEligible) {
      return await finalizeCollab(
        "passed",
        true,
        "completed",
        null,
        `Passed (delivery-eligible): Designer (${designReport.designId}) acceptance basis shared across Developer (${developerReport.runId}) and Reviewer (${reviewReport.reviewId}); programmatic assertions, clean-copy replay, read-only boundaries, and ${independencePolicy} independence policy satisfied.`,
        null,
      );
    }

    const finalStatus: RunStatus =
      reviewReport.status === "passed" ? "failed" : reviewReport.status;
    const finalFailureCode: FailureCode =
      reviewReport.failureCode ??
      (developerReport.status === "blocked"
        ? "upstream_developer_blocked"
        : "review_changes_requested");
    const finalError =
      reviewReport.sanitizedError ??
      `Independent review did not grant delivery eligibility (status=${reviewReport.status}, failureCode=${String(reviewReport.failureCode)}).`;
    return await finalizeCollab(
      finalStatus,
      false,
      "reviewer",
      finalFailureCode,
      `Stopped at Reviewer stage (NOT delivery-eligible): ${reviewReport.orchestratorDecision}`,
      finalError,
    );
  } catch (err: unknown) {
    const safeErr = sanitizeThrownError(err, allRuntimeSecrets);
    return await finalizeCollab(
      "failed",
      false,
      "preflight",
      "verifier_error",
      "Failed: unexpected error during multi-role collaboration orchestration.",
      safeErr.message,
    );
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
