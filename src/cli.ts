import type { AdapterPreflightResult } from "./adapter.js";
import { loadExecutionProfileFromFile } from "./executionConfig.js";
import { redactText, sanitizeRunReport } from "./redaction.js";
import {
  getDefaultEvidenceBaseDir,
  listRunIds,
  readRunReport,
  runAdapterPreflight,
  runAgentTask,
  runOfflineTask,
} from "./runner.js";
import { isMockScenario, MOCK_SCENARIOS, type MockScenario, type RunReport } from "./types.js";

const USAGE = `SoloForge V01-B1 Executor & Offline Preflight CLI

Usage:
  node dist/src/cli.js demo [--evidence-dir <dir>] [--json]
  node dist/src/cli.js preflight --config <profile.json> [--json]
  node dist/src/cli.js run [options]
  node dist/src/cli.js report <runId|runId/report.json|path.json> [--evidence-dir <dir>] [--json]
  node dist/src/cli.js list [--evidence-dir <dir>]

Run options:
  --config <file>          Execution profile JSON (enables adapter mode; real CLI disabled by default)
  --allow-real-execution   Explicitly authorize real AI CLI execution (must also be enabled in profile)
  --scenario <name>        Mock scenario (${MOCK_SCENARIOS.join(", ")})
  --evidence-dir <dir>     Directory for per-run reports/logs (default: .soloforge/runs)
  --timeout-ms <ms>        Execution timeout in milliseconds (default: 15000 for mock)
  --repo <path>            Rejected in V01-A/V01-B1 (demonstrates real-repo boundary)
  --simulate-zero-tests    Simulate verifier exiting 0 with 0 assertions
  --json                   Output structured JSON
`;

interface ParsedFlags {
  readonly configPath?: string;
  readonly allowRealExecution: boolean;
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
  let allowRealExecution = false;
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
    } else if (token === "--allow-real-execution") {
      allowRealExecution = true;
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
    allowRealExecution,
    scenario,
    evidenceBaseDir,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    simulateZeroTests,
    json,
    positional,
  };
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
    lines.push(`Issue [${issue.severity}/${issue.code}]: ${redactText(issue.message)}`);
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
    lines.push(
      `Role / Conn:   ${report.role} / ${report.connectionName ?? "(none)"} (isolation=${report.isolationMode ?? "unknown"})`,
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
    lines.push(
      `Usage / Cost:  cliLaunches=${String(report.usage.cliLaunchCount)} turns=${report.usage.conversationTurns === null ? "unknown" : String(report.usage.conversationTurns)} apiRequests=${report.usage.apiRequestCount === null ? "unknown" : String(report.usage.apiRequestCount)} tokens=${report.usage.totalTokens === null ? "unknown" : String(report.usage.totalTokens)} (${report.usage.source}) costUsd=${report.cost.totalUsd === null ? "unknown" : String(report.cost.totalUsd)} (${report.cost.source})`,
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
  const sanitized = sanitizeRunReport(report);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanSummary(sanitized));
  }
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
      const profile = await loadExecutionProfileFromFile(flags.configPath);
      const result = await runAdapterPreflight(profile, {
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
        evidenceBaseDir: flags.evidenceBaseDir,
        signal: controller.signal,
      });
      if (flags.json) {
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
        const loaded = await loadExecutionProfileFromFile(flags.configPath);
        const profile =
          flags.timeoutMs !== undefined
            ? { ...loaded, policy: { ...loaded.policy, timeoutMs: flags.timeoutMs } }
            : loaded;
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

  if (command === "report") {
    const target = flags.positional[0];
    if (target === undefined) {
      throw new Error("Missing <runId|runId/report.json|path.json> argument for report command.");
    }
    const report = await readRunReport(target, flags.evidenceBaseDir);
    emitReport(report, flags.json);
    return;
  }

  if (command === "list") {
    const runIds = await listRunIds(flags.evidenceBaseDir);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(runIds, null, 2)}\n`);
    } else if (runIds.length === 0) {
      process.stdout.write("No runs recorded.\n");
    } else {
      process.stdout.write(`${runIds.join("\n")}\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${redactText(message)}\n`);
  process.exitCode = 1;
});
