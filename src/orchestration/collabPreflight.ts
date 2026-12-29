import path from "node:path";
import type { AdapterInternalHooks, AdapterPreflightResult } from "../adapters/adapter.js";
import { detectCanonicalModelFamily, isSameModelOrVersionSnapshot } from "../adapters/adapterCommon.js";
import {
  collectRuntimeSensitiveValues, inspectSessionHomeReference, isShortModelAlias,
  resolveEffectiveBillingMode, type ExecutionProfile,
} from "../config/executionConfig.js";
import { getDisposableFixturePreview, type DisposableFixturePreview } from "../scenarios/fixture.js";
import { redactUnknown } from "../security/redaction.js";
import { validateRoleExecutionPolicy } from "../roles/rolePermissions.js";
import {
  buildRealExecutionDisclosure, getDefaultEvidenceBaseDir, runAdapterPreflight,
  type RealExecutionDisclosure,
} from "./runner.js";
import { type IndependencePolicy } from "../types.js";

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

export async function checkDistinctRoleSessionHomes(params: {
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
