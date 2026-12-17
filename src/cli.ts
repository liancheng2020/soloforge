import { redactText, sanitizeRunReport } from "./redaction.js";
import { getDefaultEvidenceBaseDir, listRunIds, readRunReport, runOfflineTask } from "./runner.js";
import { isMockScenario, MOCK_SCENARIOS, type MockScenario, type RunReport } from "./types.js";

const USAGE = `SoloForge V01-A Offline Executor CLI (mock only — no real AI models or git repos)

Usage:
  node dist/src/cli.js demo [--evidence-dir <dir>] [--json]
  node dist/src/cli.js run [options]
  node dist/src/cli.js report <runId|report.json> [--evidence-dir <dir>] [--json]
  node dist/src/cli.js list [--evidence-dir <dir>]

Run options:
  --scenario <name>       Mock scenario (${MOCK_SCENARIOS.join(", ")})
  --evidence-dir <dir>    Directory for per-run reports/logs (default: .soloforge/runs)
  --timeout-ms <ms>       Execution timeout in milliseconds (default: 15000)
  --repo <path>           Rejected in V01-A (demonstrates real-repo boundary)
  --simulate-zero-tests   Simulate verifier exiting 0 with 0 assertions
  --json                  Output full RunReport as JSON
`;

interface ParsedFlags {
  readonly scenario: MockScenario;
  readonly evidenceBaseDir: string;
  readonly timeoutMs: number;
  readonly repoPath?: string;
  readonly simulateZeroTests: boolean;
  readonly json: boolean;
  readonly positional: readonly string[];
}

function parseFlags(argv: readonly string[]): ParsedFlags {
  let scenario: MockScenario = "fix_valid";
  let evidenceBaseDir = getDefaultEvidenceBaseDir();
  let timeoutMs = 15_000;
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
    if (token === "--scenario") {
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
    scenario,
    evidenceBaseDir,
    timeoutMs,
    ...(repoPath !== undefined ? { repoPath } : {}),
    simulateZeroTests,
    json,
    positional,
  };
}

function formatHumanSummary(report: RunReport): string {
  const lines: string[] = [
    `Run ID:        ${report.runId}`,
    `Source:        ${report.source} (isAi=${String(report.isAi)})`,
    `Scenario:      ${report.scenario}`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Duration:      ${String(report.durationMs)}ms`,
  ];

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

  if (command === "demo" || command === "run") {
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      const report = await runOfflineTask({
        scenario: command === "demo" ? "fix_valid" : flags.scenario,
        evidenceBaseDir: flags.evidenceBaseDir,
        timeoutMs: flags.timeoutMs,
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        simulateZeroTests: flags.simulateZeroTests,
        signal: controller.signal,
      });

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
      throw new Error("Missing <runId|report.json> argument for report command.");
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
