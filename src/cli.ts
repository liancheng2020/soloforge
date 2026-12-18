import type { AdapterPreflightResult } from "./adapter.js";
import {
  listDesignIds,
  readDesignReport,
  runDesignAnalysis,
} from "./designRunner.js";
import {
  applyExecutionProfileOverrides,
  collectRuntimeSensitiveValues,
  loadExecutionProfileFromFile,
  type ExecutionProfile,
} from "./executionConfig.js";
import {
  redactText,
  sanitizeCrossReviewReport,
  sanitizeDesignReport,
  sanitizeRunReport,
} from "./redaction.js";
import {
  evaluateCrossReviewFreshness,
  listReviewIds,
  readCrossReviewReport,
  runIndependentReview,
  type ReviewReusabilityStatus,
} from "./reviewRunner.js";
import {
  buildRealExecutionDisclosure,
  getDefaultEvidenceBaseDir,
  listRunIds,
  readRunReport,
  runAdapterPreflight,
  runAgentTask,
  runOfflineTask,
  type RealExecutionDisclosure,
} from "./runner.js";
import {
  INDEPENDENCE_POLICIES,
  isIndependencePolicy,
  isMockScenario,
  MOCK_SCENARIOS,
  type CrossReviewReport,
  type DesignReport,
  type IndependencePolicy,
  type MockScenario,
  type RunReport,
} from "./types.js";

let activeRuntimeSecrets: readonly string[] = [];

const USAGE = `SoloForge V01-C1 Executor, Offline Preflight, Designer & Independent Review CLI

Usage:
  node dist/src/cli.js demo [--evidence-dir <dir>] [--json]
  node dist/src/cli.js preflight --config <profile.json> [--disclosure] [--timeout-ms <ms>] [--evidence-dir <dir>] [--json]
  node dist/src/cli.js design --config <designer.json> [--requirement <text>] [--guidelines <text>] [options]
  node dist/src/cli.js run [options]
  node dist/src/cli.js review --developer-report <runId|path> --config <reviewer.json> [--design-report <designId|path>] [options]
  node dist/src/cli.js report <runId|designId|reviewId|path.json> [--check-freshness] [--evidence-dir <dir>] [--json]
  node dist/src/cli.js list [--evidence-dir <dir>]

Run / Preflight / Design / Review options:
  --config <file>                Execution profile JSON (real CLI disabled by default)
  --requirement <text>           Raw product requirement for design analysis
  --guidelines <text>            Project guidelines text for design analysis
  --developer-report <id|path>   Developer runId or report.json path for independent review
  --design-report <id|path>      Ready designId or report.json path supplying frozen requirement & AC-N criteria
  --independence-policy <mode>   Cross-model policy (${INDEPENDENCE_POLICIES.join(", ")}; default: strict_cross_model)
  --check-freshness              With report <reviewId|path>: evaluate current freshness & reusability vs historical status
  --disclosure                   With preflight: display exact fixture payload, model, permissions, timeout & cost bounds
  --allow-real-execution         Explicitly authorize real AI CLI execution (must also be enabled in profile)
  --scenario <name>              Mock scenario (${MOCK_SCENARIOS.join(", ")})
  --evidence-dir <dir>           Directory for per-run/design/review reports/logs (default: .soloforge/runs)
  --timeout-ms <ms>              Execution timeout in milliseconds (default: 15000 for mock)
  --repo <path>                  Rejected in V01-A/B/C1 (demonstrates real-repo boundary)
  --simulate-zero-tests          Simulate verifier exiting 0 with 0 assertions
  --json                         Output structured JSON
`;

interface ParsedFlags {
  readonly configPath?: string;
  readonly requirement?: string;
  readonly guidelines?: string;
  readonly developerReportPath?: string;
  readonly designReportPath?: string;
  readonly independencePolicy: IndependencePolicy;
  readonly checkFreshness: boolean;
  readonly allowRealExecution: boolean;
  readonly disclosure: boolean;
  readonly scenario: MockScenario;
  readonly evidenceBaseDir: string;
  readonly timeoutMs?: number;
  readonly repoPath?: string;
  readonly simulateZeroTests: boolean;
  readonly json: boolean;
  readonly positional: readonly string[];
}

function parseFlags(argv: readonly string[]): ParsedFlags {
  let configPath: string | undefined;
  let requirement: string | undefined;
  let guidelines: string | undefined;
  let developerReportPath: string | undefined;
  let designReportPath: string | undefined;
  let independencePolicy: IndependencePolicy = "strict_cross_model";
  let checkFreshness = false;
  let allowRealExecution = false;
  let disclosure = false;
  let scenario: MockScenario = "fix_valid";
  let evidenceBaseDir = getDefaultEvidenceBaseDir();
  let timeoutMs: number | undefined;
  let repoPath: string | undefined;
  let simulateZeroTests = false;
  let json = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    const next = argv[i + 1];
    if (token === "--config") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --config.");
      }
      configPath = next;
      i += 1;
    } else if (token === "--requirement") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --requirement.");
      }
      requirement = next;
      i += 1;
    } else if (token === "--guidelines") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --guidelines.");
      }
      guidelines = next;
      i += 1;
    } else if (token === "--developer-report") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --developer-report.");
      }
      developerReportPath = next;
      i += 1;
    } else if (token === "--design-report") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --design-report.");
      }
      designReportPath = next;
      i += 1;
    } else if (token === "--independence-policy") {
      if (next === undefined || !isIndependencePolicy(next)) {
        throw new Error(
          `Invalid --independence-policy value "${String(next)}". Allowed: ${INDEPENDENCE_POLICIES.join(", ")}`,
        );
      }
      independencePolicy = next;
      i += 1;
    } else if (token === "--check-freshness") {
      checkFreshness = true;
    } else if (token === "--allow-real-execution") {
      allowRealExecution = true;
    } else if (token === "--disclosure") {
      disclosure = true;
    } else if (token === "--scenario") {
      if (next === undefined || !isMockScenario(next)) {
        throw new Error(
          `Invalid --scenario value "${String(next)}". Allowed: ${MOCK_SCENARIOS.join(", ")}`,
        );
      }
      scenario = next;
      i += 1;
    } else if (token === "--evidence-dir") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --evidence-dir.");
      }
      evidenceBaseDir = next;
      i += 1;
    } else if (token === "--timeout-ms") {
      const parsed = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout-ms value: ${String(next)}`);
      }
      timeoutMs = parsed;
      i += 1;
    } else if (token === "--repo") {
      if (next === undefined) {
        throw new Error("Missing value for --repo.");
      }
      repoPath = next;
      i += 1;
    } else if (token === "--simulate-zero-tests") {
      simulateZeroTests = true;
    } else if (token === "--json") {
      json = true;
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      positional.push(token);
    }
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(requirement !== undefined ? { requirement } : {}),
    ...(guidelines !== undefined ? { guidelines } : {}),
    ...(developerReportPath !== undefined ? { developerReportPath } : {}),
    ...(designReportPath !== undefined ? { designReportPath } : {}),
    independencePolicy,
    checkFreshness,
    allowRealExecution,
    disclosure,
    scenario,
    evidenceBaseDir,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    simulateZeroTests,
    json,
    positional,
  };
}

function formatRealExecutionDisclosure(disclosure: RealExecutionDisclosure): string {
  const lines: string[] = [
    "",
    "=== Pre-Execution Disclosure (Authorization Preview) ===",
    `Role / Tool:   ${disclosure.role} / ${disclosure.tool.kind} (cliVersion=${disclosure.tool.cliVersion ?? "unknown"})`,
    `Connection:    ${disclosure.connection.name} (provider=${disclosure.connection.provider}, protocol=${disclosure.connection.protocol}, viaGateway=${String(disclosure.connection.viaGateway)}, gateway=${disclosure.connection.gatewayName ?? "(none)"}, declaredUpstream=${disclosure.connection.declaredUpstream ?? "(none)"})`,
    `Endpoint:      ${disclosure.connection.endpointDisplay ?? "(default)"} (ready=${String(disclosure.connection.endpointReady)})`,
    `Auth / Cred:   authType=${disclosure.connection.authType} envVar=${disclosure.connection.credentialEnvVar ?? "(none)"} present=${String(disclosure.connection.credentialPresent)}`,
    `Model Policy:  requested=${disclosure.model.requestedModel} expectedFamily=${disclosure.model.expectedModelFamily ?? "(none)"} strictVerify=${String(disclosure.model.strictModelVerification)} trustedAliasTarget=${disclosure.model.trustedAliasTarget ?? "(none)"}`,
    `Permissions:   workspace=${disclosure.permissions.workspaceMode} mode=${disclosure.permissions.permissionMode} allowedTools=[${disclosure.permissions.allowedTools.join(", ")}] disallowedTools=[${disclosure.permissions.disallowedTools.join(", ")}]`,
    `Isolation:     requested=${disclosure.permissions.isolationRequested} effective=${disclosure.permissions.isolationEffective} cliFlags=[${disclosure.permissions.cliEnforcedFlags.join(", ")}] osSandbox=${String(disclosure.permissions.osSandboxEnforced)}`,
    `Bounds:        timeoutMs=${String(disclosure.bounds.timeoutMs)} maxCliLaunches=${String(disclosure.bounds.maxCliLaunches)} autoRetry=${String(disclosure.bounds.autoRetryEnabled)} maxBudgetUsd=${disclosure.bounds.maxBudgetUsd === null ? "(unset)" : String(disclosure.bounds.maxBudgetUsd)} hardCapEnforced=${String(disclosure.bounds.hardBudgetCapEnforced)}`,
    `Billing Risk:  ${disclosure.bounds.billingRiskNotice}`,
    `Auth Gates:    preflight=${disclosure.authorization.preflightStatus} profile.allowRealExecution=${String(disclosure.authorization.profileAllowRealExecution)} profile.allowSendRepoContent=${String(disclosure.authorization.profileAllowSendRepoContent)} cliFlag=${disclosure.authorization.requiresExplicitCliFlag}`,
    `Allowed Paths: [${disclosure.fixturePayload.allowedPaths.join(", ")}]`,
    "Fixture Payload (fictional data to be sent):",
  ];
  for (const file of disclosure.fixturePayload.files) {
    lines.push(`--- ${file.path} ---`);
    lines.push(file.content.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

function formatPreflightSummary(result: AdapterPreflightResult): string {
  const lines: string[] = [
    `Adapter:       ${result.adapterName} (mode=${result.executionMode})`,
    `Status:        ${result.status} (offlineOnly=${String(result.offlineOnly)})`,
    `Executable:    ${result.executablePath ?? "(not found)"}${result.executableIdentity !== null ? ` [${result.executableIdentity.trustSource}, sha256=${result.executableIdentity.sha256.slice(0, 12)}]` : ""}`,
    `CLI Version:   ${result.cliVersion ?? "(unknown)"}`,
    `Capabilities:  print=${result.capabilities.nonInteractivePrint} json=${result.capabilities.structuredJsonOutput} permissions=${result.capabilities.permissionControls} isolation=${result.capabilities.isolationFlags}`,
    `Credential:    required=${String(result.credentialCheck.required)} envVar=${result.credentialCheck.envVarName ?? "(none)"} present=${String(result.credentialCheck.present)}`,
    `CLI Restrict:  enforceable=${String(result.isolationAssessment.cliPermissionRestrictions.enforceable)} tools=[${result.isolationAssessment.cliPermissionRestrictions.allowedTools.join(", ")}]`,
    `OS Sandbox:    enforced=${String(result.isolationAssessment.osSandbox.enforced)} actor=${String(result.isolationAssessment.osSandbox.appliesToActor)} candidateVerify=${String(result.isolationAssessment.osSandbox.appliesToCandidateVerification)}`,
    `IsolationMode: requested=${result.isolationAssessment.requestedMode} effective=${result.isolationAssessment.effectiveMode}`,
  ];
  for (const issue of result.issues) {
    lines.push(
      `Issue [${issue.severity}/${issue.code}]: ${redactText(issue.message, activeRuntimeSecrets)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatHumanSummary(report: RunReport): string {
  const lines: string[] = [
    `Run ID:        ${report.runId}`,
    `Source:        ${report.source} (isAi=${String(report.isAi)}${report.executionMode !== undefined ? `, mode=${report.executionMode}` : ""})`,
    `Scenario:      ${report.scenario}`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Duration:      ${String(report.durationMs)}ms`,
  ];

  if (report.adapter !== undefined) {
    lines.push(
      `Adapter:       ${report.adapter.name} (version=${report.adapter.cliVersion ?? "unknown"})`,
    );
  }
  if (report.role !== undefined) {
    const providerNote =
      report.connectionProvider !== undefined && report.connectionProvider !== null
        ? `, provider=${report.connectionProvider}`
        : "";
    lines.push(
      `Role / Conn:   ${report.role} / ${report.connectionName ?? "(none)"} (isolation=${report.isolationMode ?? "unknown"}${providerNote})`,
    );
  }
  if (report.isolation !== undefined) {
    lines.push(
      `Isolation:     requested=${report.isolation.requestedMode} effective=${report.isolation.effectiveMode} cliRestrict=${String(report.isolation.cliPermissionRestrictionsEnforced)} osSandbox=${String(report.isolation.osSandboxEnforced)} (actor=${String(report.isolation.osSandboxAppliesToActor)}, verify=${String(report.isolation.osSandboxAppliesToCandidateVerification)})`,
    );
  }
  if (report.model !== undefined) {
    lines.push(
      `Model:         requested=${report.model.requestedModel ?? "(none)"} returned=${report.model.returnedModel ?? "(unknown)"} upstream=${report.model.verifiedUpstreamModel ?? "(unverified)"} verification=${report.model.verificationStatus}`,
    );
  }
  if (report.usage !== undefined && report.cost !== undefined) {
    const costParts: string[] = [report.cost.source];
    if (report.cost.costBasis !== undefined) {
      costParts.push(`basis=${report.cost.costBasis}`);
    }
    if (
      report.cost.cliReportedUsd !== undefined &&
      report.cost.cliReportedUsd !== null &&
      report.cost.totalUsd === null
    ) {
      costParts.push(`cliReportedUsd=${String(report.cost.cliReportedUsd)}`);
    }
    lines.push(
      `Usage / Cost:  cliLaunches=${String(report.usage.cliLaunchCount)} turns=${report.usage.conversationTurns === null ? "unknown" : String(report.usage.conversationTurns)} apiRequests=${report.usage.apiRequestCount === null ? "unknown" : String(report.usage.apiRequestCount)} tokens=${report.usage.totalTokens === null ? "unknown" : String(report.usage.totalTokens)} (${report.usage.source}) costUsd=${report.cost.totalUsd === null ? "unknown" : String(report.cost.totalUsd)} (${costParts.join(", ")})`,
    );
  }

  if (report.actorExecution !== null) {
    lines.push(
      `Actor Process: exitCode=${String(report.actorExecution.exitCode)} signal=${String(report.actorExecution.signal)} exitConfirmed=${String(report.actorExecution.exitConfirmed)}`,
    );
  }

  if (report.baselineAssertions !== null) {
    lines.push(
      `Baseline:      ${report.baselineAssertions.status} (${String(report.baselineAssertions.passedTests)}/${String(report.baselineAssertions.totalTests)} passed)`,
    );
  }

  if (report.candidateAssertions !== null) {
    lines.push(
      `Candidate:     ${report.candidateAssertions.status} (${String(report.candidateAssertions.passedTests)}/${String(report.candidateAssertions.totalTests)} passed)`,
    );
  }

  if (report.cleanReplayAssertions !== undefined && report.cleanReplayAssertions !== null) {
    lines.push(
      `Clean Replay:  ${report.cleanReplayAssertions.status} (${String(report.cleanReplayAssertions.passedTests)}/${String(report.cleanReplayAssertions.totalTests)} passed)`,
    );
  }

  if (report.stages !== undefined) {
    lines.push(
      `Stages:        text=${String(report.stages.textResponseSucceeded)} codeMod=${String(report.stages.codeModificationSucceeded)} verify=${String(report.stages.taskVerificationSucceeded)} cleanReplay=${String(report.stages.cleanReplaySucceeded)}`,
    );
    const withinBounds =
      report.changes !== null &&
      report.changes.unauthorizedPaths.length === 0 &&
      report.changes.symlinkViolations.length === 0 &&
      (report.permissionDenials?.length ?? 0) === 0;
    const codeModVerdict = report.stages.codeModificationSucceeded && withinBounds ? "passed" : "failed";
    const verifyVerdict =
      report.stages.taskVerificationSucceeded && report.stages.cleanReplaySucceeded ? "passed" : "failed";
    const timeoutCancelVerdict =
      report.actorExecution === null
        ? "not_launched"
        : !report.actorExecution.exitConfirmed
          ? "exit_unconfirmed"
          : report.actorExecution.timedOut
            ? "timed_out_confirmed"
            : report.actorExecution.cancelled
              ? "cancelled_confirmed"
              : "normal_exit_confirmed_probe_untested";
    const upstreamModelVerdict = report.model?.verificationStatus ?? "unknown";
    lines.push(
      `Conclusions:   text=${report.stages.textResponseSucceeded ? "passed" : "failed"} codeMod=${codeModVerdict} verifyReplay=${verifyVerdict} timeoutCancel=${timeoutCancelVerdict} upstreamModel=${upstreamModelVerdict}`,
    );
  }

  if (report.changes !== null) {
    lines.push(
      `Changed Files: ${report.changes.changedFiles.length > 0 ? report.changes.changedFiles.join(", ") : "(none)"}`,
    );
    if (report.changes.unauthorizedPaths.length > 0) {
      lines.push(`Unauthorized:  ${report.changes.unauthorizedPaths.join(", ")}`);
    }
    if (report.changes.symlinkViolations.length > 0) {
      lines.push(`Symlinks:      ${report.changes.symlinkViolations.join("; ")}`);
    }
  }

  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }

  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitReport(report: RunReport, asJson: boolean): void {
  const sanitized = sanitizeRunReport(report, activeRuntimeSecrets);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanSummary(sanitized));
  }
}

function formatCrossReviewSummary(
  report: CrossReviewReport,
  reusability?: ReviewReusabilityStatus,
): string {
  const lines: string[] = [
    `Review ID:     ${report.reviewId}`,
    `Developer Run: ${report.developerRunId}${report.developerStatus !== undefined ? ` (status=${report.developerStatus}${report.developerFailureCode !== null && report.developerFailureCode !== undefined ? `/${report.developerFailureCode}` : ""})` : ""}`,
    `Candidate SHA: ${report.candidateDigest.slice(0, 16)}... (version=${report.candidateDigestVersion ?? "v1-legacy"})`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Delivery:      ${report.deliveryEligible === true ? "eligible" : "NOT eligible (diagnostic/non-deliverable)"}`,
    `Duration:      ${String(report.durationMs)}ms`,
    `Programmatic:  ${report.programmaticVerificationPassed ? "passed" : "failed"}`,
    `Developer:     ${report.developer.adapterName} (mode=${report.developer.executionMode}, conn=${report.developer.connectionName ?? "(none)"}, provider=${report.developer.connectionProvider ?? "(none)"}, req=${report.developer.model.requestedModel ?? "(none)"}, ret=${report.developer.model.returnedModel ?? "(unknown)"}, up=${report.developer.model.verifiedUpstreamModel ?? "(unverified)"}, family=${report.developer.canonicalModelFamily ?? "(unknown)"}, verify=${report.developer.model.verificationStatus})`,
    `Reviewer:      ${report.reviewer.adapterName} (mode=${report.reviewer.executionMode}, conn=${report.reviewer.connectionName ?? "(none)"}, provider=${report.reviewer.connectionProvider ?? "(none)"}, req=${report.reviewer.model.requestedModel ?? "(none)"}, ret=${report.reviewer.model.returnedModel ?? "(unknown)"}, up=${report.reviewer.model.verifiedUpstreamModel ?? "(unverified)"}, family=${report.reviewer.canonicalModelFamily ?? "(unknown)"}, verify=${report.reviewer.model.verificationStatus})`,
    `Independence:  policy=${report.independence.policy} passed=${String(report.independence.passed)} level=${report.independence.effectiveLevel} tools=${String(report.independence.differentTools)} sessions=${String(report.independence.differentSessions)} models=${String(report.independence.differentModels)} families=${String(report.independence.differentModelFamilies)} autoDowngraded=${String(report.independence.autoDowngraded)}`,
  ];
  if (report.readOnlyCheck !== null) {
    lines.push(
      `Read-Only:     enforced=${String(report.readOnlyCheck.enforced)} intact=${String(report.readOnlyCheck.readOnlyIntact)} changed=[${report.readOnlyCheck.changedFiles.join(", ")}] symlinks=[${report.readOnlyCheck.symlinkViolations.join("; ")}]`,
    );
  }
  lines.push(
    `Isolation:     requested=${report.reviewerIsolation.requestedMode} effective=${report.reviewerIsolation.effectiveMode} cliRestrict=${String(report.reviewerIsolation.cliPermissionRestrictionsEnforced)} osSandbox=${String(report.reviewerIsolation.osSandboxEnforced)}`,
  );
  if (report.review !== null) {
    const passCount = report.review.criteriaResults.filter((c) => c.status === "pass").length;
    const failCount = report.review.criteriaResults.filter((c) => c.status === "fail").length;
    const unverifiedCount = report.review.criteriaResults.filter((c) => c.status === "unverified").length;
    lines.push(
      `Review:        verdict=${report.review.verdict} findings=${String(report.review.findings.length)} criteria=${String(passCount)}/${String(report.review.criteriaResults.length)} pass (fail=${String(failCount)}, unverified=${String(unverifiedCount)}) unverifiedItems=${String(report.review.unverifiedItems.length)}`,
    );
    lines.push(`Summary:       ${report.review.summary}`);
  }
  if (reusability !== undefined) {
    lines.push(
      `Reusability:   historical=${reusability.historicalStatus} fresh=${String(reusability.fresh)} reusable=${String(reusability.reusable)}${reusability.failureCode !== null ? ` (${reusability.failureCode})` : ""}`,
    );
    lines.push(`FreshnessMsg:  ${reusability.reason}`);
  }
  lines.push(`Decision:      ${report.orchestratorDecision}`);
  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }
  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitCrossReviewReport(
  report: CrossReviewReport,
  asJson: boolean,
  reusability?: ReviewReusabilityStatus,
): void {
  const sanitized = sanitizeCrossReviewReport(report, activeRuntimeSecrets);
  if (asJson) {
    if (reusability !== undefined) {
      process.stdout.write(`${JSON.stringify({ report: sanitized, reusability }, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
    }
  } else {
    process.stdout.write(formatCrossReviewSummary(sanitized, reusability));
  }
}

function formatDesignSummary(report: DesignReport): string {
  const lines: string[] = [
    `Design ID:     ${report.designId}`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Readiness:     ${report.designReadiness}`,
    `Duration:      ${String(report.durationMs)}ms`,
    `Designer:      ${report.designer.adapterName} (mode=${report.designer.executionMode}, conn=${report.designer.connectionName ?? "(none)"}, provider=${report.designer.connectionProvider ?? "(none)"}, req=${report.designer.model.requestedModel ?? "(none)"}, ret=${report.designer.model.returnedModel ?? "(unknown)"}, up=${report.designer.model.verifiedUpstreamModel ?? "(unverified)"}, family=${report.designer.canonicalModelFamily ?? "(unknown)"}, verify=${report.designer.model.verificationStatus})`,
  ];
  if (report.readOnlyCheck !== null) {
    lines.push(
      `Read-Only:     enforced=${String(report.readOnlyCheck.enforced)} intact=${String(report.readOnlyCheck.readOnlyIntact)} changed=[${report.readOnlyCheck.changedFiles.join(", ")}] symlinks=[${report.readOnlyCheck.symlinkViolations.join("; ")}]`,
    );
  }
  lines.push(
    `Isolation:     requested=${report.designerIsolation.requestedMode} effective=${report.designerIsolation.effectiveMode} cliRestrict=${String(report.designerIsolation.cliPermissionRestrictionsEnforced)} osSandbox=${String(report.designerIsolation.osSandboxEnforced)}`,
  );
  if (report.design !== null) {
    lines.push(
      `Design Output: status=${report.design.status} scope=[${report.design.modificationScope.join(", ")}] criteria=${String(report.design.acceptanceCriteria.length)} openQuestions=${String(report.design.openQuestions.length)} risks=${String(report.design.risks.length)}`,
    );
    lines.push(`Summary:       ${report.design.requirementSummary}`);
  }
  lines.push(`Decision:      ${report.orchestratorDecision}`);
  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }
  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitDesignReport(report: DesignReport, asJson: boolean): void {
  const sanitized = sanitizeDesignReport(report, activeRuntimeSecrets);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    process.stdout.write(formatDesignSummary(sanitized));
  }
}

async function resolveEffectiveCliProfile(
  configPath: string,
  flags: ParsedFlags,
): Promise<ExecutionProfile> {
  const loaded = await loadExecutionProfileFromFile(configPath);
  const effective = applyExecutionProfileOverrides(loaded, {
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  });
  activeRuntimeSecrets = collectRuntimeSensitiveValues(effective.connection, process.env);
  return effective;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return;
  }

  const flags = parseFlags(argv.slice(1));

  if (command === "preflight") {
    if (flags.configPath === undefined) {
      throw new Error("Missing required --config <profile.json> for preflight command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const profile = await resolveEffectiveCliProfile(flags.configPath, flags);
      const result = await runAdapterPreflight(profile, {
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
        evidenceBaseDir: flags.evidenceBaseDir,
        signal: controller.signal,
      });
      if (flags.disclosure) {
        const disclosure = buildRealExecutionDisclosure(profile, result);
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ preflight: result, disclosure }, null, 2)}\n`);
        } else {
          process.stdout.write(formatPreflightSummary(result));
          process.stdout.write(formatRealExecutionDisclosure(disclosure));
        }
      } else if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(formatPreflightSummary(result));
      }
      process.exitCode = result.status === "ready" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "demo" || command === "run") {
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      let report: RunReport;
      if (command === "run" && flags.configPath !== undefined) {
        const profile = await resolveEffectiveCliProfile(flags.configPath, flags);
        report = await runAgentTask({
          profile,
          evidenceBaseDir: flags.evidenceBaseDir,
          ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
          ...(profile.tool.kind === "mock" ? { mockScenario: flags.scenario } : {}),
          simulateZeroTests: flags.simulateZeroTests,
          explicitRealExecutionAuthorized: flags.allowRealExecution,
          signal: controller.signal,
        });
      } else {
        report = await runOfflineTask({
          scenario: command === "demo" ? "fix_valid" : flags.scenario,
          evidenceBaseDir: flags.evidenceBaseDir,
          timeoutMs: flags.timeoutMs ?? 15_000,
          ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
          simulateZeroTests: flags.simulateZeroTests,
          signal: controller.signal,
        });
      }

      emitReport(report, flags.json);
      process.exitCode = report.status === "passed" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "design") {
    if (flags.configPath === undefined) {
      throw new Error("Missing required --config <designer.json> for design command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const designerProfile = await resolveEffectiveCliProfile(flags.configPath, flags);
      const report = await runDesignAnalysis({
        designerProfile,
        ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
        ...(flags.guidelines !== undefined ? { projectGuidelines: flags.guidelines } : {}),
        evidenceBaseDir: flags.evidenceBaseDir,
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        explicitRealExecutionAuthorized: flags.allowRealExecution,
        signal: controller.signal,
      });
      emitDesignReport(report, flags.json);
      process.exitCode = report.status === "passed" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "review") {
    if (flags.configPath === undefined) {
      throw new Error("Missing required --config <reviewer.json> for review command.");
    }
    if (flags.developerReportPath === undefined) {
      throw new Error("Missing required --developer-report <runId|path> for review command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const reviewerProfile = await resolveEffectiveCliProfile(flags.configPath, flags);
      const report = await runIndependentReview({
        reviewerProfile,
        developerReportPath: flags.developerReportPath,
        ...(flags.designReportPath !== undefined
          ? { designReportPath: flags.designReportPath }
          : {}),
        independencePolicy: flags.independencePolicy,
        evidenceBaseDir: flags.evidenceBaseDir,
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        explicitRealExecutionAuthorized: flags.allowRealExecution,
        signal: controller.signal,
      });
      emitCrossReviewReport(report, flags.json);
      process.exitCode = report.status === "passed" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "report") {
    const target = flags.positional[0];
    if (target === undefined) {
      throw new Error("Missing <runId|designId|reviewId|path.json> argument for report command.");
    }
    try {
      const report = await readRunReport(target, flags.evidenceBaseDir);
      emitReport(report, flags.json);
      return;
    } catch (runErr: unknown) {
      try {
        const reviewReport = await readCrossReviewReport(target, flags.evidenceBaseDir);
        if (flags.checkFreshness) {
          const reusability = await evaluateCrossReviewFreshness(reviewReport, {
            evidenceBaseDir: flags.evidenceBaseDir,
            ...(flags.developerReportPath !== undefined
              ? { developerReportPath: flags.developerReportPath }
              : {}),
            ...(flags.designReportPath !== undefined
              ? { designReportPath: flags.designReportPath }
              : {}),
          });
          emitCrossReviewReport(reviewReport, flags.json, reusability);
          process.exitCode = reusability.reusable ? 0 : 1;
        } else {
          emitCrossReviewReport(reviewReport, flags.json);
        }
        return;
      } catch {
        try {
          const designReport = await readDesignReport(target, flags.evidenceBaseDir);
          emitDesignReport(designReport, flags.json);
          return;
        } catch {
          throw runErr;
        }
      }
    }
  }

  if (command === "list") {
    const runIds = await listRunIds(flags.evidenceBaseDir);
    const designIds = await listDesignIds(flags.evidenceBaseDir);
    const reviewIds = await listReviewIds(flags.evidenceBaseDir);
    const allIds = [...runIds, ...designIds, ...reviewIds].sort();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(allIds, null, 2)}\n`);
    } else if (allIds.length === 0) {
      process.stdout.write("No runs, designs, or reviews recorded.\n");
    } else {
      process.stdout.write(`${allIds.join("\n")}\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${redactText(message, activeRuntimeSecrets)}\n`);
  process.exitCode = 1;
});
