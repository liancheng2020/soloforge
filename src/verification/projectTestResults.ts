import path from "node:path";
import type { ParsedProfileCommand } from "./profileCommand.js";
import { isRecord } from "../types.js";

export interface ProjectTestResults {
  readonly nodeEvents?: { readonly files: number; readonly tests: number; readonly passed: number };
  readonly format: "node" | "unittest" | "pass-lines";
  readonly discovered: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly todo: number;
}

// Keep the configured reporter on stdout and collect independent counts in the
// same run. Unsupported invocations cannot supply a Node attestation.
function canCollectNodeEvents({ executable, args }: ParsedProfileCommand): boolean {
  return /^(node|nodejs)(\.exe)?$/i.test(path.basename(executable)) && args.includes("--test") &&
    !args.some(arg => arg.startsWith("--test-reporter-destination"));
}

export function projectTestArgs(command: ParsedProfileCommand): readonly string[] {
  if (!canCollectNodeEvents(command)) return command.args;
  const reporter = new URL("./nodeTestReporter.js", import.meta.url);
  const hasReporter = command.args.some(arg => arg === "--test-reporter" || arg.startsWith("--test-reporter="));
  return ["--test-reporter=" + reporter.href, "--test-reporter-destination=stderr",
    "--test-reporter-destination=stdout", ...(hasReporter ? [] : ["--test-reporter=spec"]), ...command.args];
}

// Only a complete runner summary is evidence. An empty Node file may be
// reported as a successful file-level subtest without a single named test.
export function readProjectTestResults(
  command: ParsedProfileCommand,
  output: { stdout: string; stderr: string; summary: { outputTruncated: boolean } },
): ProjectTestResults | null {
  if (output.summary.outputTruncated) return null;
  const stdout = output.stdout.trim().replace(/\r\n/g, "\n");
  const stderr = output.stderr.trim().replace(/\r\n/g, "\n");
  if (command.args.includes("unittest")) {
    const match = /^Ran (\d+) tests? in [\d.]+s\n\nOK(?: \(skipped=(\d+)\))?$/m.exec(stderr);
    if (!match || !stderr.endsWith(match[0]) || stderr.match(/^Ran \d+ tests? in /gm)?.length !== 1) return null;
    const discovered = Number(match[1]), skipped = Number(match[2] ?? 0);
    return { format: "unittest", discovered, passed: discovered - skipped, failed: 0, skipped, todo: 0 };
  }
  const lines = stdout.split("\n");
  const counts = lines.map(line => /^(?:ℹ|#) (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line))
    .filter(match => match !== null);
  if (counts.length || command.args.includes("--test")) {
    if (counts.map(m => m[1]).join() !== "tests,suites,pass,fail,cancelled,skipped,todo" ||
        !counts.every((m, i) => m[0] === lines[lines.length - 8 + i]) ||
        !/^(?:ℹ|#) duration_ms [\d.]+$/.test(lines.at(-1) ?? "")) return null;
    const [discovered, , passed, failed, cancelled, skipped, todo] = counts.map(m => Number(m[2]));
    if (discovered === undefined || passed === undefined || failed === undefined ||
        cancelled !== 0 || skipped === undefined || todo === undefined) return null;
    if (!canCollectNodeEvents(command) ||
        lines.filter(line => /^\s*(?:✔ |ok \d+ - )/.test(line)).length < passed) return null;
    const events = stderr.split("\n").filter(line => line.startsWith("SOLOFORGE_NODE_V1"));
    const match = /^SOLOFORGE_NODE_V1 (\d+) (\d+) (\d+)$/.exec(events[0] ?? "");
    if (!match || events.length !== 1) return null;
    const nodeEvents = { files: Number(match[1]), tests: Number(match[2]), passed: Number(match[3]) };
    return { format: "node", discovered, passed, failed, skipped, todo, nodeEvents };
  }
  // Standalone scripts with per-case PASS/FAIL and a matching final tally.
  const summary = /^(\d+) passed, (\d+) failed$/.exec(lines.at(-1) ?? "");
  if (!summary || lines.filter(line => /^\d+ passed, \d+ failed$/.test(line)).length !== 1) return null;
  const passed = lines.filter(line => /^PASS\s+\S/.test(line)).length;
  const failed = lines.filter(line => /^FAIL\s+\S/.test(line)).length;
  if (passed !== Number(summary[1]) || failed !== Number(summary[2])) return null;
  const skipped = lines.filter(line => /^SKIP\s+\S/.test(line)).length;
  return { format: "pass-lines", discovered: passed + failed + skipped, passed, failed, skipped, todo: 0 };
}

export function hasPassingProjectTests(value: unknown, args: readonly string[]): boolean {
  if (!isRecord(value)) return false;
  const { format, discovered, passed, failed, skipped, todo } = value;
  if (format !== "node" && format !== "unittest" && format !== "pass-lines") return false;
  if (args.includes("--test") !== (format === "node")) return false;
  if (format === "node") {
    const events = value["nodeEvents"];
    if (!isRecord(events) || !Number.isSafeInteger(events["files"]) || Number(events["files"]) < 1 ||
        events["tests"] !== discovered || events["passed"] !== passed) return false;
  }
  if ((format === "unittest") !== args.includes("unittest")) return false;
  return typeof passed === "number" && typeof skipped === "number" && typeof todo === "number" &&
    [discovered, passed, skipped, todo].every(n => Number.isSafeInteger(n) && Number(n) >= 0) &&
    failed === 0 && passed > 0 && discovered === passed + skipped + todo;
}
