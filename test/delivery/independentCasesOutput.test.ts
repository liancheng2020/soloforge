import assert from "node:assert/strict";
import { it } from "node:test";
import { parseVerificationCaseResult, validateV02BCasesAgainstPlan } from "../../src/orchestration/sealedPlan/contracts.js";
import { parseIndependentCasesOutput } from "../../src/verification/projectProfileVerifier.js";

const sample = {
  caseId: "C1", criterionId: "AC-1", name: "UTF-8 and bytes", passed: true,
  minimalRepro: "read target", message: null,
  expected: { sha256: "digest", encoding: "UTF-8", trailingNewline: "one LF" },
  actual: { exists: true, byteLength: 386, hasUtf8Bom: false, sha256: "digest" },
};
function parse(change: Record<string, unknown> = {}) {
  return parseIndependentCasesOutput(JSON.stringify({ cases: [{ ...sample, ...change }] }));
}

it("normalizes structured measurements into the existing string report without changing case identity or verdict", () => {
  const result = parse();
  assert.ok(result.ok, result.error ?? undefined);
  assert.deepEqual(result.cases, [{ ...sample, expected: JSON.stringify(sample.expected), actual: JSON.stringify(sample.actual) }]);
  const legacy = parse({ expected: "plain text", actual: "measured text", passed: false, message: "mismatch" });
  assert.equal(legacy.cases[0]?.expected, "plain text");
  assert.equal(legacy.cases[0]?.actual, "measured text");
  assert.equal(legacy.cases[0]?.passed, false);
  assert.equal(legacy.cases[0]?.message, "mismatch");
});

it("redacts nested values before serializing mixed string and structured measurements", () => {
  const result = parse({ expected: "original", actual: [{ token: "private marker value", count: 0, valid: false }] });
  assert.ok(result.ok);
  assert.deepEqual(JSON.parse(result.cases[0]!.actual), [{ token: "[REDACTED]", count: 0, valid: false }]);
  assert.equal(JSON.stringify(result).includes("private marker"), false);
});

it("fails closed on malformed fields, missing measurements or invalid structured data", () => {
  for (const change of [
    { passed: "true" }, { passed: 1 }, { passed: null }, { caseId: " " }, { criterionId: null },
    { minimalRepro: {} }, { message: undefined }, { name: [] }, { expected: undefined },
    { actual: undefined }, { expected: null }, { actual: null }, { expected: {} }, { actual: [] },
  ]) {
    const result = parse(change);
    assert.equal(result.ok, false, JSON.stringify(change));
    assert.deepEqual(result.cases, []);
  }
  const raw = JSON.stringify({ cases: [sample] });
  for (const value of ["1e999", "[".repeat(80) + "0" + "]".repeat(80)]) {
    assert.equal(parseIndependentCasesOutput(raw.replace("386", value)).ok, false);
  }
});

it("keeps persisted reports strict and validates normalized cases against sealed IDs and exit status", () => {
  assert.equal(parseVerificationCaseResult(sample), null);
  const plan = { expectedCases: [{ caseId: "C1", criterionId: "AC-1", title: "bytes", expectedBehavior: "exact match" }] };
  const verify = (entries: unknown[], exitCode = 0) => {
    const { ok, cases } = parseIndependentCasesOutput(JSON.stringify({ cases: entries }));
    assert.equal(ok, true);
    const passedTests = cases.filter(item => item.passed).length;
    return validateV02BCasesAgainstPlan(plan, {
      cases, totalTests: cases.length, passedTests, failedTests: cases.length - passedTests, exitCode,
    }).ok;
  };
  assert.equal(verify([sample]), true);
  assert.equal(verify([]), false);
  assert.equal(verify([sample, sample]), false);
  assert.equal(verify([{ ...sample, caseId: "C2" }]), false);
  assert.equal(verify([{ ...sample, criterionId: "AC-2" }]), false);
  assert.equal(verify([{ ...sample, passed: false }]), false);
  assert.equal(verify([sample], 1), false);
});
