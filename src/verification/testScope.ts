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

// Identify changes requiring a scope decision, not whether an assertion is meaningful.
export function changedTestScope(
  candidate: { readonly candidateDigest: string; readonly changedFiles: readonly string[] },
  verificationPlanVersion: string,
  testCommand: string | null,
): TestScope | null {
  const files = candidate.changedFiles.filter(file =>
    /(?:^|\/)(?:__tests__|tests?|specs?|e2e|fixtures?|__snapshots__)(?:\/|$)/i.test(file) ||
    /(?:^|[./_-])(?:tests?|spec|selftest|verify|regression|unittest|pytest|jest|vitest|playwright|conftest)(?:[./_-]|$)/i.test(file) ||
    /(?:^|\/)(?:package\.json|pyproject\.toml|tox\.ini|setup\.cfg|[^/]+\.snap)$/i.test(file) ||
    testCommand?.includes(file)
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
