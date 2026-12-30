import assert from "node:assert/strict";
import { it } from "node:test";
import { readProjectTestResults, hasPassingProjectTests } from "../../src/verification/projectTestResults.js";
import { changedTestScope, readTestScopeReview } from "../../src/verification/testScope.js";

const node = { executable: "node", args: ["--test"] };
function accepted(stdout: string, truncated = false) {
  return hasPassingProjectTests(readProjectTestResults(node, {
    stdout, stderr: "", summary: { outputTruncated: truncated },
  }), node.args);
}

it("V10-A requires actual Node tests, complete counters and untruncated output", () => {
  const summary = "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 12.34";
  const pass = "✔ example (1ms)\n" + summary;
  assert.equal(accepted(pass), true);
  assert.equal(accepted("TAP version 13\nok 1 - example\n1..1\n" + summary.replaceAll("ℹ", "#")), true);
  assert.equal(accepted(pass, true), false);
  for (const output of ["", "ok", summary, pass + "\n" + summary, pass.replace("tests 1", "tests 2"),
    pass.replace("example", "test/empty file.test.mjs"), pass.replace("fail 0", "fail 1"),
    pass.replace("cancelled 0", "cancelled 1"), pass.replace("pass 1", "pass 0").replace("todo 0", "todo 1"),
    pass.replace("pass 1", "pass 0").replace("skipped 0", "skipped 1"),
    summary.replace("tests 1", "tests 0").replace("pass 1", "pass 0")]) {
    assert.equal(accepted(output), false, output);
  }
});

it("V10-A rejects missing, contradictory and empty unittest or standalone script results", () => {
  function check(args: string[], stdout: string, stderr = "") {
    const results = readProjectTestResults({ executable: "runner", args },
      { stdout, stderr, summary: { outputTruncated: false } });
    return hasPassingProjectTests(results, args);
  }
  const py = ["-m", "unittest", "discover"];
  assert.equal(check(py, "", "..\nRan 2 tests in 0.005s\n\nOK"), true);
  assert.equal(check(py, "", "Ran 0 tests in 0.000s\n\nOK"), false);
  assert.equal(check(py, "", "Ran 1 test in 0.005s\n\nOK (skipped=1)"), false);
  assert.equal(check([], "PASS example\n1 passed, 0 failed"), true);
  assert.equal(check([], "1 passed, 0 failed"), false);
  assert.equal(check([], "FAIL example\n1 passed, 0 failed"), false);
});

it("V10-A ties coverage approval to the exact candidate, plan, and reviewed files", () => {
  const candidate = { candidateDigest: "a".repeat(64), changedFiles: [
    "src/main.ts", "test/api.ts", "a.spec.mjs", "smoke.py", "src/test_feature.py",
  ] };
  const scope = changedTestScope(candidate, "plan-1", "python3 smoke.py");
  assert.ok(scope);
  assert.deepEqual(scope.files, ["a.spec.mjs", "smoke.py", "src/test_feature.py", "test/api.ts"]);
  const approval = { ...scope, verdict: "coverage_preserved", evidence: "Existing assertions retained, new edge cases added." };
  assert.deepEqual(readTestScopeReview(approval, scope), approval);
  for (const change of [{ files: scope.files.slice(1) }, { files: scope.files.map(() => "smoke.py") },
    { evidence: " " }, { verdict: "approve" }, { candidateDigest: "old" }, { verificationPlanVersion: "old" }]) {
    assert.equal(readTestScopeReview({ ...approval, ...change }, scope), null);
  }
  assert.equal(changedTestScope({ ...candidate, changedFiles: ["src/main.ts"] }, "plan-1", "node --test"), null);
});
