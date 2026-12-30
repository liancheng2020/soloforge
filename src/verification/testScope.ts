import { posix } from "node:path";
import { parseSafeProfileCommand } from "./profileCommand.js";
import { isRecord } from "../types.js";
import { redactText } from "../security/redaction.js";

export interface TestScope {
  readonly candidateDigest: string;
  readonly verificationPlanVersion: string;
  readonly files: readonly string[];
}

export interface TestScopeReview extends TestScope {
  readonly verdict: "coverage_preserved";
  readonly evidence: string;
}

function nodeTestDiscovery(args: readonly string[]): (file: string) => boolean {
  const reviewAll = () => true;
  const selectors: string[] = [];
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!positional && arg === "--") { positional = true; continue; }
    if (!positional && arg.startsWith("-")) {
      if (["--test", "--test-only", "--test-force-exit", "--test-update-snapshots"].includes(arg)) continue;
      const option = /^--test-(reporter|name-pattern|skip-pattern|concurrency|timeout|shard|isolation)(?:=(.*))?$/.exec(arg);
      if (!option) return reviewAll;
      const value = option[2] ?? args[++i];
      if (!value || (option[1] === "reporter" && value !== "tap" && value !== "spec")) return reviewAll;
      continue;
    }
    // Never expand against the current checkout. A deleted test or the old
    // side of a rename is only available in the sealed list of changed files.
    const wildcard = arg.search(/[*?[{]/);
    if (arg.includes("\\") || arg.startsWith("!") || arg.startsWith("/") ||
        (wildcard >= 0 && arg.slice(wildcard).split("/").includes(".."))) return reviewAll;
    const selector = posix.normalize(arg).replace(/\/$/, "");
    if (selector === "." || selector === ".." || selector.startsWith("../")) return reviewAll;
    selectors.push(selector);
  }

  // Node's default discovery names are covered by the shared rules below.
  // Also compare folded paths for case-insensitive, Unicode-normalizing volumes.
  if (!selectors.length) return () => false;
  const fold = (value: string) => value.normalize("NFC").toLowerCase();
  const matches = (file: string, selector: string) => file === selector || posix.matchesGlob(file, selector);
  return file => {
    // A glob can select a directory whose entry point is run by Node.
    for (let entry = file; entry !== "." && entry !== "/"; entry = posix.dirname(entry)) {
      if (selectors.some(selector => matches(entry, selector) || matches(fold(entry), fold(selector)))) return true;
    }
    return false;
  };
}

function unittestDiscovery(args: readonly string[]): (file: string) => boolean {
  const module = args.indexOf("unittest");
  if (module < 0) return () => false;
  const pythonFile = (file: string) => file.endsWith(".py");
  const options = args.slice(module + 1);
  if (options[0]?.toLowerCase() === "discover") options.shift();
  else if (options.some(arg => !arg.startsWith("-"))) return pythonFile;

  let start = ".", pattern = "test*.py";
  const positional: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i]!;
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    if (/^(?:-[vqbfc]+|--(?:verbose|quiet|buffer|failfast|catch|locals))$/.test(arg)) continue;
    const option = /^(?:-([spt])(.*)|--(start-directory|pattern|top-level-directory)(?:=(.*))?)$/.exec(arg);
    // Unknown syntax can widen discovery. Require review rather than assume a narrower scope.
    if (!option) return pythonFile;
    const key = option[1] ?? option[3]?.[0];
    const value = (option[2] || option[4]) ?? options[++i];
    if (!value) return pythonFile;
    if (key === "s") start = value.replace(/^=/, "");
    if (key === "p") pattern = value.replace(/^=/, "");
  }
  const root = posix.normalize(positional[0] ?? start).replace(/\/$/, "");
  pattern = positional[1] ?? pattern;
  if (root.startsWith("/") || root.startsWith("..") || !root) return pythonFile;
  const roots = [root, root.replaceAll(".", "/")]; // dotted importable start directory
  return file => {
    if (!pythonFile(file) || (root !== "." && !roots.some(dir => file.startsWith(dir + "/")))) return false;
    const name = posix.basename(file);
    // Packages can define load_tests. For patterns outside the common fnmatch
    // subset, err on the side of reviewing the Python files under the root.
    return name === "__init__.py" || !/^[\w.*?[\]!-]+$/.test(pattern) ||
      posix.matchesGlob(name, pattern);
  };
}

function commandDiscovery(command: string | null): (file: string) => boolean {
  if (!command) return () => false;
  const parsed = parseSafeProfileCommand(command);
  if (!parsed.ok) return () => true;
  const { args } = parsed.parsed;
  if (args.includes("--test")) return nodeTestDiscovery(args);
  const discovered = unittestDiscovery(args);
  return file => discovered(file) || command.includes(file);
}

// Identify changes requiring a scope decision, not whether an assertion is meaningful.
export function changedTestScope(
  candidate: { readonly candidateDigest: string; readonly changedFiles: readonly string[] },
  verificationPlanVersion: string,
  testCommand: string | null,
): TestScope | null {
  const discovered = commandDiscovery(testCommand);
  const files = candidate.changedFiles.filter(file =>
    discovered(file) ||
    /(?:^|\/)(?:__tests__|tests?|specs?|e2e|fixtures?|__snapshots__)(?:\/|$)/i.test(file) ||
    /(?:^|[./_-])(?:tests?|spec|selftest|verify|regression|unittest|pytest|jest|vitest|playwright|conftest)(?:[./_-]|$)/i.test(file) ||
    /(?:^|\/)(?:package\.json|pyproject\.toml|tox\.ini|setup\.cfg|[^/]+\.snap)$/i.test(file)
  ).sort();
  return files.length ? { files, candidateDigest: candidate.candidateDigest, verificationPlanVersion } : null;
}

export function readTestScopeReview(value: unknown, expected: TestScope): TestScopeReview | null {
  if (!isRecord(value) || value["verdict"] !== "coverage_preserved" ||
      value["candidateDigest"] !== expected.candidateDigest ||
      value["verificationPlanVersion"] !== expected.verificationPlanVersion ||
      typeof value["evidence"] !== "string" || !value["evidence"].trim()) return null;
  const files = value["files"];
  if (!Array.isArray(files) || files.length !== expected.files.length ||
      !files.every(file => typeof file === "string") ||
      ![...files].sort().every((file, i) => file === expected.files[i])) return null;
  return { ...expected, verdict: "coverage_preserved", evidence: redactText(value["evidence"].trim()) };
}
