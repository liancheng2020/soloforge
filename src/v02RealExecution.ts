import { resolveV02CLimits } from "./v02cPolicies.js";
import { getDeliveryRecordsFixturePreview } from "./v02bFixture.js";
import type { AdapterInternalHooks } from "./adapter.js";
import path from "node:path";
import { detectCanonicalModelFamily } from "./adapterCommon.js";
import type { AdapterPreflightOptions, AdapterPreflightResult } from "./adapter.js";
import {
  applyExecutionProfileOverrides,
  collectRuntimeSensitiveValues,
  inspectSessionHomeReference,
  loadExecutionProfileFromFile,
  resolveEffectiveBillingMode,
  type ExecutionProfile,
} from "./executionConfig.js";
import { getDefaultEvidenceBaseDir } from "./runner.js";
import {
  buildRealExecutionDisclosure,
  runAdapterPreflight,
  type RealExecutionDisclosure,
} from "./runner.js";
import { validateRoleExecutionPolicy } from "./rolePermissions.js";
import type { AgentRole, IndependencePolicy } from "./types.js";

export interface V02RealRoleProfiles {
  readonly designer: ExecutionProfile;
  readonly tester: ExecutionProfile;
  readonly developer: ExecutionProfile;
  readonly reviewer: ExecutionProfile;
}

export interface V02RealRoleConfigPaths {
  readonly designer: string;
  readonly tester: string;
  readonly developer: string;
  readonly reviewer: string;
}

export interface V02RealPreflightOptions {
  readonly profiles: V02RealRoleProfiles;
  readonly testHooks?: Readonly<Record<AgentRole, AdapterInternalHooks>>;
  readonly independencePolicy?: IndependencePolicy;
  readonly evidenceBaseDir?: string;
  readonly signal?: AbortSignal;
  readonly envSources?: Partial<Record<AgentRole, NodeJS.ProcessEnv>>;
  readonly maxRoleStarts?: number;
  readonly maxReworkRounds?: number;
  readonly maxStageMs?: number;
  readonly maxTaskMs?: number;
  readonly maxSafeRetries?: number;
  readonly timeoutMsOverride?: number;
}

export interface V02RealRolePreflightSummary {
  readonly role: AgentRole;
  readonly preflight: AdapterPreflightResult;
  readonly disclosure: RealExecutionDisclosure;
}

export interface V02RealPreExecutionPlan {
  readonly schemaVersion: "v02-real-four-role-plan.1";
  readonly generatedAt: string;
  readonly offlineOnly: true;
  readonly simulated: false;
  readonly realExecutionPerformed: false;
  readonly requestedIndependencePolicy: IndependencePolicy;
  readonly roles: Readonly<Record<AgentRole, V02RealRolePreflightSummary>>;
  readonly isolationChecks: {
    readonly allRolePermissionsValid: boolean;
    readonly testerVerificationAreaOnly: boolean;
    readonly separateSessionHomesGuaranteed: boolean;
    readonly globalUserCliConfigUntouched: true;
  };
  readonly independenceProjection: {
    readonly developerReviewer: {
      readonly policy: IndependencePolicy;
      readonly configuredDeveloper: string;
      readonly configuredReviewer: string;
      readonly configuredFamiliesDiffer: boolean | null;
      readonly runtimeVerificationRequired: true;
      readonly note: string;
    };
    readonly tester: {
      readonly configuredModel: string;
      readonly configuredFamily: string | null;
      readonly sharesDeveloperFamily: boolean | null;
      readonly runtimeVerificationRequired: true;
    };
  };
  readonly callPlan: {
    readonly stages: readonly string[];
    readonly maxRoleStarts: number;
    readonly maxReworkRounds: number;
    readonly maxStageMs: number;
    readonly maxTaskMs: number;
    readonly maxSafeRetries: number;
    readonly accounting: string;
    readonly autoRetryEnabled: false;
    readonly stopConditions: readonly string[];
  };
  readonly blockers: readonly string[];
  readonly readyForUserApproval: boolean;
}

export async function loadV02RealRoleProfiles(
  paths: V02RealRoleConfigPaths,
  options?: { readonly timeoutMsOverride?: number },
): Promise<V02RealRoleProfiles> {
  const load = async (role: AgentRole, filePath: string): Promise<ExecutionProfile> => {
    const profile = await loadExecutionProfileFromFile(path.resolve(filePath));
    if (profile.role !== role) {
      throw new Error(`V02 real role config mismatch: expected role "${role}", got "${profile.role}" from ${filePath}.`);
    }
    return applyExecutionProfileOverrides(profile, {
      ...(options?.timeoutMsOverride !== undefined ? { timeoutMs: options.timeoutMsOverride } : {}),
    });
  };
  return {
    designer: await load("designer", paths.designer),
    tester: await load("tester", paths.tester),
    developer: await load("developer", paths.developer),
    reviewer: await load("reviewer", paths.reviewer),
  };
}

async function separateSessionHomes(profiles: V02RealRoleProfiles, envs: Record<AgentRole, NodeJS.ProcessEnv>): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
  const seenPaths = new Map<string, AgentRole>();
  const seenVars = new Map<string, AgentRole>();
  for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
    const connection = profiles[role].connection;
    if (connection.authType !== "account_session_home_env") continue;
    const envVar = connection.sessionHomeEnvVar?.trim() ?? "";
    if (envVar.length > 0) {
      const other = seenVars.get(envVar);
      if (other !== undefined) return { ok: false, reason: `Roles ${other} and ${role} share sessionHomeEnvVar ${envVar}.` };
      seenVars.set(envVar, role);
    }
    const check = await inspectSessionHomeReference(connection, envs[role]);
    if (check.resolvedRealPath !== null) {
      const other = seenPaths.get(check.resolvedRealPath);
      if (other !== undefined) return { ok: false, reason: `Roles ${other} and ${role} resolve to the same physical session home.` };
      seenPaths.set(check.resolvedRealPath, role);
    }
  }
  return { ok: true, reason: null };
}

export async function runV02RealPreflightAndDisclosure(
  options: V02RealPreflightOptions,
): Promise<V02RealPreExecutionPlan> {
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? getDefaultEvidenceBaseDir());
  const envs: Record<AgentRole, NodeJS.ProcessEnv> = {
    designer: options.envSources?.designer ?? process.env,
    tester: options.envSources?.tester ?? process.env,
    developer: options.envSources?.developer ?? process.env,
    reviewer: options.envSources?.reviewer ?? process.env,
  };
  const roles = {} as Record<AgentRole, V02RealRolePreflightSummary>;
  const blockers: string[] = [];
  const resolved = resolveV02CLimits(options);
  if (!resolved.ok) throw new Error(resolved.reason);
  const policy = options.independencePolicy ?? "strict_cross_model";
  let allRolePermissionsValid = true;
  for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
    const profile = options.profiles[role];
    const policyCheck = validateRoleExecutionPolicy(profile, role, {
      allowV02TesterRole: role === "tester",
    });
    if (!policyCheck.ok) {
      allRolePermissionsValid = false;
      blockers.push(`${role} policy: ${policyCheck.message}`);
    }
    const testHooks = options.testHooks?.[role];
    const requireVerified = profile.model.strictModelVerification ||
      (policy === "strict_cross_model" && (role === "developer" || role === "reviewer"));
    if (!testHooks && requireVerified && profile.connection.viaGateway && !profile.connection.trustsUpstreamModelHeader)
      blockers.push(role + ": strict verification requires trusted upstream attestation; gateway echo is insufficient.");
    if (profile.tool.kind === "mock") blockers.push(`${role}: mock is not a real execution connection.`);
    if (!profile.policy.allowRealExecution || !profile.policy.allowSendRepoContent) {
      blockers.push(`${role}: profile has not authorized execution and fixture disclosure.`);
    }
    const preflightOptions: AdapterPreflightOptions = {
      ...(testHooks ? { internalHooks: testHooks } : {}),
      evidenceBaseDir,
      envSource: envs[role],
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(role === "tester" ? { allowV02TesterRole: true } : {}),
    };
    const preflight = await runAdapterPreflight(profile, preflightOptions);
    if (preflight.status !== "ready") {
      blockers.push(`${role} preflight=${preflight.status}: ${preflight.issues.map((item) => `[${item.code}] ${item.message}`).join("; ")}`);
    }
    const disclosure = buildRealExecutionDisclosure(profile, preflight, envs[role]);
    const approved = preflight.status === "ready" && preflight.executionMode === "real_cli"
      && profile.policy.allowRealExecution && profile.policy.allowSendRepoContent;
    roles[role] = {
      role,
      preflight,
      disclosure: {
        ...disclosure,
        authorization: { ...disclosure.authorization, readyForUserApproval: approved },
        fixturePayload: { ...getDeliveryRecordsFixturePreview(), allowedPaths: role === "developer" ? getDeliveryRecordsFixturePreview().allowedPaths : [] },
      },
    };
  }
  const distinct = await separateSessionHomes(options.profiles, envs);
  if (!distinct.ok && distinct.reason !== null) blockers.push(`Session isolation: ${distinct.reason}`);
  const devFamily = detectCanonicalModelFamily(options.profiles.developer.model.requestedModel);
  const revFamily = detectCanonicalModelFamily(options.profiles.reviewer.model.requestedModel);
  const testerFamily = detectCanonicalModelFamily(options.profiles.tester.model.requestedModel);
  const configuredFamiliesDiffer = devFamily !== null && revFamily !== null ? devFamily !== revFamily : null;
  if (policy === "strict_cross_model" && configuredFamiliesDiffer !== true) {
    blockers.push("Configured Developer/Reviewer families are not demonstrably different; strict runtime verification would fail closed unless trusted actual model evidence proves different families.");
  }
  const { maxStageMs, maxTaskMs, maxRoleStarts, maxReworkRounds, maxSafeRetries } = resolved.limits;
  return {
    schemaVersion: "v02-real-four-role-plan.1",
    generatedAt: new Date().toISOString(),
    offlineOnly: true,
    simulated: false,
    realExecutionPerformed: false,
    requestedIndependencePolicy: policy,
    roles,
    isolationChecks: {
      allRolePermissionsValid,
      testerVerificationAreaOnly: options.profiles.tester.policy.allowedTools.every((tool) => tool === "Read") && options.profiles.tester.policy.permissionMode === "plan",
      separateSessionHomesGuaranteed: distinct.ok,
      globalUserCliConfigUntouched: true,
    },
    independenceProjection: {
      developerReviewer: {
        policy,
        configuredDeveloper: options.profiles.developer.model.requestedModel,
        configuredReviewer: options.profiles.reviewer.model.requestedModel,
        configuredFamiliesDiffer,
        runtimeVerificationRequired: true,
        note: "Requested model names are disclosure only, never trusted proof. Strict mode requires adapter-verified actual upstream identity from fresh Developer/Reviewer processes.",
      },
      tester: {
        configuredModel: options.profiles.tester.model.requestedModel,
        configuredFamily: testerFamily,
        sharesDeveloperFamily: testerFamily !== null && devFamily !== null ? testerFamily === devFamily : null,
        runtimeVerificationRequired: true,
      },
    },
    callPlan: {
      stages: [
        "Designer freezes program-validated numbered acceptance criteria",
        "Tester receives frozen criteria and prior datasets on supplement; only declarative status arrays enter the trusted harness",
        "Developer receives criteria and rework details, edits only the allowlisted fixture in a fresh workspace",
        "Non-agent verifier replays sealed candidate diff in a clean copy and runs all required cases",
        "Fresh read-only Reviewer checks frozen requirements, diff, and measured evidence under persisted independence policy",
      ],
      maxRoleStarts, maxReworkRounds, maxStageMs, maxTaskMs, maxSafeRetries,
      accounting: "Role starts are not API requests. CLI internal retries and upstream charges may be unknown. No aggregate USD or token cap.",
      autoRetryEnabled: false,
      stopConditions: [
        "Any role preflight is not ready or any role/session-home permission check fails",
        "Explicit authorization is absent on first run or on any resume of a non-mock task",
        "Trusted actual model identity is unavailable, drifts, or violates persisted strict_cross_model policy",
        "401/permission/network/tool/timeouts are classified separately from business defects",
        "Unconfirmed process exit enters needs_inspection and never releases the blocking lease",
        "Role-start, rework, safe verifier retry or execution time budget exhausted",
      ],
    },
    blockers,
    readyForUserApproval: blockers.length === 0 && allRolePermissionsValid && distinct.ok &&
      Object.values(roles).every(({ disclosure }) => disclosure.authorization.readyForUserApproval),
  };
}

export function collectV02RealRuntimeSecrets(profiles: V02RealRoleProfiles, envs: Partial<Record<AgentRole, NodeJS.ProcessEnv>> = {}): readonly string[] {
  return [
    ...collectRuntimeSensitiveValues(profiles.designer.connection, envs.designer ?? process.env),
    ...collectRuntimeSensitiveValues(profiles.tester.connection, envs.tester ?? process.env),
    ...collectRuntimeSensitiveValues(profiles.developer.connection, envs.developer ?? process.env),
    ...collectRuntimeSensitiveValues(profiles.reviewer.connection, envs.reviewer ?? process.env),
  ];
}

export function v02RealBillingSummary(profiles: V02RealRoleProfiles): Readonly<Record<AgentRole, string>> {
  return {
    designer: resolveEffectiveBillingMode(profiles.designer.connection),
    tester: resolveEffectiveBillingMode(profiles.tester.connection),
    developer: resolveEffectiveBillingMode(profiles.developer.connection),
    reviewer: resolveEffectiveBillingMode(profiles.reviewer.connection),
  };
}
