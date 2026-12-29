import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterExecutionInput, AdapterExecutionOutput, AdapterPreflightOptions, AdapterPreflightResult,
  ExecutionAdapter, IsolationAssessment, PreflightIssue,
} from "./adapter.js";
import { buildUnlaunchedAdapterOutput } from "./adapterCommon.js";
import type { ExecutionProfile } from "../config/executionConfig.js";
import { FIXTURE_ALLOWED_FILE } from "../scenarios/fixture.js";
import { executeProcess, type ProcessExecutionOptions } from "./processExecutor.js";
import { sanitizeActorClaim } from "../security/redaction.js";
import { isReadOnlyRole, validateRoleExecutionPolicy } from "../roles/rolePermissions.js";
import { parseActorProtocolOutput, type MockScenario } from "../types.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const MOCK_ACTOR_SCRIPT = path.join(CURRENT_DIR, "mockActor.js");
export const MOCK_ADAPTER_VERSION = "mock-v01";

const WRITABLE_MOCK_SCENARIOS: ReadonlySet<MockScenario> = new Set<MockScenario>([
  "fix_valid",
  "wrong_implementation",
  "extra_file",
  "symlink_escape",
  "secret_in_logs",
]);

function buildMockIsolationAssessment(profile: ExecutionProfile): IsolationAssessment {
  const osGaps = [
    "OS-level process/filesystem/network sandboxing is not enforced for the actor subprocess in V01-B1.",
    "OS-level sandboxing is not enforced for candidate/clean-replay code verification subprocesses in V01-B1.",
  ];
  const cliPerm = {
    enforceable: true,
    enforcedFlags: ["fixed_mock_actor_script", "shell:false", "minimal_env"],
    allowedTools: [...profile.policy.allowedTools],
    gaps: [] as readonly string[],
  };
  const osSandbox = {
    enforced: false,
    appliesToActor: false,
    appliesToCandidateVerification: false,
    gaps: osGaps,
  };
  if (profile.policy.isolationMode === "strict_isolated") {
    return {
      requestedMode: "strict_isolated",
      enforceable: false,
      effectiveMode: "blocked",
      cliPermissionRestrictions: cliPerm,
      osSandbox,
      gaps: osGaps,
    };
  }
  return {
    requestedMode: "supervised_degraded",
    enforceable: false,
    effectiveMode: "supervised_degraded",
    cliPermissionRestrictions: cliPerm,
    osSandbox,
    gaps: osGaps,
  };
}

export class MockAdapter implements ExecutionAdapter {
  readonly name = "mock" as const;
  readonly source = "mock" as const;
  readonly isAi = false as const;

  async preflight(
    profile: ExecutionProfile,
    options?: AdapterPreflightOptions,
  ): Promise<AdapterPreflightResult> {
    const isolationAssessment = buildMockIsolationAssessment(profile);

    if (options?.signal?.aborted) {
      return {
        adapterName: "mock",
        executionMode: "mock",
        status: "cancelled",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities: {
          nonInteractivePrint: "unverified",
          structuredJsonOutput: "unverified",
          permissionControls: "unverified",
          isolationFlags: "unverified",
        },
        credentialCheck: { required: false, envVarName: null, present: true },
        isolationAssessment,
        unconfirmedExit: null,
        issues: [
          {
            code: "preflight_cancelled",
            severity: "error",
            message: "Offline preflight was cancelled before completion.",
          },
        ],
        offlineOnly: true,
      };
    }

    const rolePolicyCheck = validateRoleExecutionPolicy(profile, undefined, {
      allowV02TesterRole: options?.allowV02TesterRole === true,
    });
    if (!rolePolicyCheck.ok) {
      return {
        adapterName: "mock",
        executionMode: "mock",
        status: "blocked",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities: {
          nonInteractivePrint: "unverified",
          structuredJsonOutput: "unverified",
          permissionControls: "unverified",
          isolationFlags: "unverified",
        },
        credentialCheck: { required: false, envVarName: null, present: true },
        isolationAssessment: {
          ...isolationAssessment,
          effectiveMode: "blocked",
          gaps: [rolePolicyCheck.message, ...isolationAssessment.gaps],
        },
        unconfirmedExit: null,
        issues: [
          {
            code: rolePolicyCheck.issueCode,
            severity: "error",
            message: rolePolicyCheck.message,
          },
        ],
        offlineOnly: true,
      };
    }

    if (options?.internalHooks?.simulateMissingExecutable === true) {
      return {
        adapterName: "mock",
        executionMode: "mock",
        status: "not_installed",
        executablePath: null,
        executableIdentity: null,
        cliVersion: null,
        capabilities: {
          nonInteractivePrint: "unverified",
          structuredJsonOutput: "unverified",
          permissionControls: "unverified",
          isolationFlags: "unverified",
        },
        credentialCheck: { required: false, envVarName: null, present: true },
        isolationAssessment: {
          ...isolationAssessment,
          effectiveMode: "blocked",
          gaps: ["Mock actor executable was simulated as missing.", ...isolationAssessment.gaps],
        },
        unconfirmedExit: null,
        issues: [
          {
            code: "executable_not_found",
            severity: "error",
            message: "Mock actor executable could not be found.",
          },
        ],
        offlineOnly: true,
      };
    }

    try {
      await access(MOCK_ACTOR_SCRIPT);
    } catch {
      return {
        adapterName: "mock",
        executionMode: "mock",
        status: "not_installed",
        executablePath: process.execPath,
        executableIdentity: null,
        cliVersion: null,
        capabilities: {
          nonInteractivePrint: "unsupported",
          structuredJsonOutput: "unsupported",
          permissionControls: "unsupported",
          isolationFlags: "unsupported",
        },
        credentialCheck: { required: false, envVarName: null, present: true },
        isolationAssessment: {
          ...isolationAssessment,
          effectiveMode: "blocked",
          gaps: ["Built mockActor.js script is missing.", ...isolationAssessment.gaps],
        },
        unconfirmedExit: null,
        issues: [
          {
            code: "mock_script_missing",
            severity: "error",
            message: "Compiled mockActor.js script was not found.",
          },
        ],
        offlineOnly: true,
      };
    }

    const issues: PreflightIssue[] = [];
    if (isolationAssessment.effectiveMode === "blocked") {
      issues.push({
        code: "isolation_unsupported",
        severity: "error",
        message:
          "OS-level sandboxing for actor and candidate code verification is not available in V01-B1; strict_isolated mode is blocked.",
      });
    } else {
      issues.push({
        code: "os_sandbox_unavailable",
        severity: "warning",
        message:
          "Running under explicit supervised_degraded mode: OS-level sandboxing is not enforced for actor or candidate code verification.",
      });
    }

    return {
      adapterName: "mock",
      executionMode: "mock",
      status: isolationAssessment.effectiveMode === "blocked" ? "blocked" : "ready",
      executablePath: process.execPath,
      executableIdentity: null,
      cliVersion: MOCK_ADAPTER_VERSION,
      capabilities: {
        nonInteractivePrint: "verified",
        structuredJsonOutput: "verified",
        permissionControls: "verified",
        isolationFlags: "verified",
      },
      credentialCheck: { required: false, envVarName: null, present: true },
      isolationAssessment,
      unconfirmedExit: null,
      issues,
      offlineOnly: true,
    };
  }

  async execute(input: AdapterExecutionInput): Promise<AdapterExecutionOutput> {
    const rolePolicyCheck = validateRoleExecutionPolicy(input.profile, undefined, {
      allowV02TesterRole: input.allowV02TesterRole === true,
    });
    if (!rolePolicyCheck.ok) {
      return buildUnlaunchedAdapterOutput({
        adapterName: "mock",
        executionMode: "mock",
        cliVersion: MOCK_ADAPTER_VERSION,
        profile: input.profile,
        outcome: "failed",
        executable: process.execPath,
        message: rolePolicyCheck.message,
        runtimeSecrets: [],
      });
    }
    const readOnlyRole = isReadOnlyRole(input.profile.role);
    const scenario: MockScenario = input.mockScenario ?? (readOnlyRole ? "no_change" : "fix_valid");
    const hooks = input.internalHooks;
    if (
      readOnlyRole &&
      WRITABLE_MOCK_SCENARIOS.has(scenario) &&
      hooks?.allowReadOnlyWriteCounterexample !== true
    ) {
      return buildUnlaunchedAdapterOutput({
        adapterName: "mock",
        executionMode: "mock",
        cliVersion: MOCK_ADAPTER_VERSION,
        profile: input.profile,
        outcome: "permission_denied",
        executable: process.execPath,
        message: `Refusing to execute writable mock scenario "${scenario}" under read-only role "${input.profile.role}". Only explicit internal test counterexample hooks may simulate unauthorized writes.`,
        runtimeSecrets: [],
      });
    }
    const executable =
      hooks?.simulateMissingExecutable === true
        ? path.join(input.workspaceDir, "__soloforge_nonexistent_mock_actor__")
        : process.execPath;

    const targetFile = input.allowedPaths[0] ?? FIXTURE_ALLOWED_FILE;
    const actorArgs: string[] = [
      MOCK_ACTOR_SCRIPT,
      "--scenario",
      scenario,
      "--workspace",
      input.workspaceDir,
      "--target",
      targetFile,
    ];
    if (hooks?.childPidFile !== undefined) {
      actorArgs.push("--child-pid-file", hooks.childPidFile);
    }

    const execOptions: ProcessExecutionOptions = {
      executable,
      args: actorArgs,
      cwd: input.workspaceDir,
      timeoutMs: input.profile.policy.timeoutMs,
      killGraceMs: input.profile.policy.killGraceMs,
      confirmExitTimeoutMs: input.profile.policy.confirmExitTimeoutMs,
      maxOutputBytes: input.profile.policy.maxOutputBytes,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(hooks?.confirmExitProbe !== undefined
        ? { confirmExitProbe: hooks.confirmExitProbe }
        : {}),
    };

    const processResult = await executeProcess(execOptions);
    const cliLaunched =
      processResult.summary.spawnErrorCode === null && !processResult.summary.cancelled
        ? 1
        : processResult.summary.pid !== null
          ? 1
          : 0;

    const baseMetadata = {
      adapterName: "mock" as const,
      executionMode: "mock" as const,
      source: "mock" as const,
      isAi: false as const,
      cliVersion: MOCK_ADAPTER_VERSION,
      processResult,
      permissionDenials: [] as readonly string[],
      modelVerification: {
        requestedModel: null,
        returnedModel: null,
        verifiedUpstreamModel: null,
        expectedModelFamily: null,
        verificationStatus: "not_applicable" as const,
        verificationReason: "Offline deterministic mock test double (not AI).",
      },
      usage: {
        cliLaunchCount: cliLaunched,
        conversationTurns: null,
        apiRequestCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadInputTokens: null,
        cacheCreationInputTokens: null,
        totalTokens: null,
        source: "not_applicable" as const,
      },
      cost: {
        totalUsd: null,
        currency: "USD" as const,
        source: "not_applicable" as const,
        costBasis: "not_applicable" as const,
        cliReportedUsd: null,
        budgetCapUsd: null,
        hardCapEnforced: true,
      },
    };

    if (!processResult.summary.exitConfirmed) {
      return {
        ...baseMetadata,
        outcome: "unconfirmed_exit",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        errorMessage: "Mock actor process exit could not be confirmed.",
      };
    }

    if (processResult.summary.spawnErrorCode !== null) {
      const isMissing = processResult.summary.spawnErrorCode === "ENOENT";
      return {
        ...baseMetadata,
        outcome: "spawn_error",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        errorMessage: isMissing
          ? `Configured executable was not found: ${executable} (${processResult.summary.spawnErrorCode}).`
          : `Failed to spawn executable ${executable}: ${processResult.summary.spawnErrorCode} (${processResult.stderr.trim()}).`,
      };
    }

    if (processResult.summary.timedOut) {
      return {
        ...baseMetadata,
        outcome: "timed_out",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        errorMessage: `Mock actor exceeded timeout of ${String(execOptions.timeoutMs)}ms and process group termination was confirmed.`,
      };
    }

    if (processResult.summary.cancelled) {
      return {
        ...baseMetadata,
        outcome: "cancelled",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        errorMessage: "Mock actor was actively cancelled and process group termination was confirmed.",
      };
    }

    if (processResult.summary.exitCode !== 0) {
      return {
        ...baseMetadata,
        outcome: "failed",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        errorMessage: `Mock actor exited with non-zero status (exitCode=${String(processResult.summary.exitCode)}, signal=${String(processResult.summary.signal)}): ${processResult.stderr.trim()}`,
      };
    }

    const parsedClaim = parseActorProtocolOutput(processResult.stdout);
    if (parsedClaim === null) {
      return {
        ...baseMetadata,
        outcome: "corrupted_output",
        textResponse: null,
        textResponseSucceeded: false,
        actorClaim: null,
        errorMessage: "Mock actor exited 0 but emitted corrupted or schema-invalid protocol output.",
      };
    }

    const sanitizedClaim = sanitizeActorClaim(parsedClaim);
    const trimmedSummary = sanitizedClaim.summary.trim();
    let validTextResponse = trimmedSummary.length > 0 ? trimmedSummary : null;
    if (
      sanitizedClaim.claimedStatus === "completed" &&
      scenario === "no_change" &&
      input.outputSchema !== undefined
    ) {
      if (input.profile.role === "designer") {
        validTextResponse = JSON.stringify({
          status: "ready",
          requirementSummary:
            "Fix removeEmptyTags(tags) in src/tags.mjs to remove empty or whitespace-only tags while preserving original order and duplicates, and throw TypeError for non-array inputs.",
          technicalPlan:
            "Validate Array.isArray(tags) and filter tags with typeof tag === 'string' && tag.trim().length > 0 without deduplication (deterministic offline mock designer).",
          modificationScope: [FIXTURE_ALLOWED_FILE],
          nonGoals: ["Do not add external dependencies", "Do not modify files outside src/tags.mjs"],
          risks: ["Deduplicating tags or altering element order would break specification"],
          openQuestions: [],
          acceptanceCriteria: [
            {
              id: "AC-1",
              description: "Input ['A', '', 'B', 'A'] returns ['A', 'B', 'A'] preserving order and duplicates.",
              verificationMethod: "Independent fixture assertion removeEmptyTags(['A', '', 'B', 'A']).",
            },
            {
              id: "AC-2",
              description: "Empty array [] returns [] without throwing.",
              verificationMethod: "Independent fixture assertion removeEmptyTags([]).",
            },
            {
              id: "AC-3",
              description: "Array containing only empty or whitespace strings returns [].",
              verificationMethod: "Independent fixture assertion removeEmptyTags(['', '   ', '\t']).",
            },
            {
              id: "AC-4",
              description: "Only approved file src/tags.mjs is modified and non-array input throws TypeError.",
              verificationMethod: "Workspace diff boundary check and non-array TypeError assertion.",
            },
          ],
        });
      } else if (input.profile.role === "reviewer") {
        const extractedIds: string[] = [];
        const seenIds = new Set<string>();
        const criterionPattern = /^- \[([A-Z][A-Z0-9_-]*-\d+)\]/gm;
        let match: RegExpExecArray | null = criterionPattern.exec(input.taskPrompt);
        while (match !== null) {
          const id = match[1];
          if (id !== undefined && !seenIds.has(id.toUpperCase())) {
            seenIds.add(id.toUpperCase());
            extractedIds.push(id);
          }
          match = criterionPattern.exec(input.taskPrompt);
        }
        const criterionIds =
          extractedIds.length > 0 ? extractedIds : ["AC-1", "AC-2", "AC-3", "AC-4"];
        validTextResponse = JSON.stringify({
          verdict: "approve",
          summary:
            "Offline deterministic mock reviewer verified candidate diff and programmatic verifier evidence against all frozen acceptance criteria (not AI).",
          findings: [],
          unverifiedItems: [],
          checkedCriteria: criterionIds,
          criteriaResults: criterionIds.map((criterionId) => ({
            criterionId,
            status: "pass",
            evidence: `Deterministic offline mock review confirmed candidate diff and programmatic assertions for ${criterionId}.`,
          })),
        });
      }
    }
    if (sanitizedClaim.claimedStatus !== "completed") {
      return {
        ...baseMetadata,
        outcome: "failed",
        textResponse: validTextResponse,
        textResponseSucceeded: validTextResponse !== null,
        actorClaim: sanitizedClaim,
        errorMessage: `Actor claimed status "${sanitizedClaim.claimedStatus}".`,
      };
    }

    return {
      ...baseMetadata,
      outcome: "completed",
      textResponse: validTextResponse,
      textResponseSucceeded: validTextResponse !== null,
      actorClaim: sanitizedClaim,
      errorMessage: null,
    };
  }
}
