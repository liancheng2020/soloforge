import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { projectTestArgs, readProjectTestResults, hasPassingProjectTests } from "../../src/verification/projectTestResults.js";
import { changedTestScope, readTestScopeReview } from "../../src/verification/testScope.js";

const node = { executable: "node", args: ["--test"] };
function accepted(stdout: string, truncated = false, stderr = "SOLOFORGE_NODE_V1 1 1 1") {
  return hasPassingProjectTests(readProjectTestResults(node, {
    stdout, stderr, summary: { outputTruncated: truncated },
  }), node.args);
}

it("V10-A requires actual Node tests, complete counters and untruncated output", () => {
  const summary = "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 12.34";
  const pass = "✔ example (1ms)\n" + summary;
  assert.equal(accepted(pass), true);
  assert.equal(accepted("TAP version 13\nok 1 - example\n1..1\n" + summary.replaceAll("ℹ", "#")), true);
  assert.equal(accepted(pass, true), false);
  for (const marker of ["", "SOLOFORGE_NODE_V1 0 0 0", "SOLOFORGE_NODE_V1 1 2 1",
    "SOLOFORGE_NODE_V1 1 1 0", "SOLOFORGE_NODE_V1 1 1 1\nSOLOFORGE_NODE_V1 1 1 1"]) {
    assert.equal(accepted(pass, false, marker), false, marker);
  }
  assert.equal(hasPassingProjectTests({
    format: "node", discovered: 1, passed: 1, failed: 0, skipped: 0, todo: 0,
  }, node.args), false, "old summaries cannot authorize delivery");
  for (const output of ["", "ok", summary, pass + "\n" + summary, pass.replace("tests 1", "tests 2"),
    pass.replace("fail 0", "fail 1"),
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

it("V10-A distinguishes file wrappers from registered tests with filename-like titles in spec and TAP", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "sf-node-events-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "blank"), "// no test registrations\n");
  await writeFile(path.join(cwd, "empty file.test.mjs"), "// no test registrations\n");
  await writeFile(path.join(cwd, "real.mjs"), [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('imports main.js', () => assert.equal(2 + 2, 4));",
    "test('real.mjs', () => assert.ok(true));",
  ].join("\n"));
  for (const reporter of [[], ["--test-reporter=tap"]]) {
    for (const file of ["blank", "empty file.test.mjs", "real.mjs"]) {
      const command = { executable: process.execPath, args: ["--test", ...reporter, file] };
      const run = spawnSync(command.executable, projectTestArgs(command), {
        cwd, env: {}, encoding: "utf8", timeout: 15000,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.ok(run.stdout.includes("tests "), "child runner emitted no test summary");
      const result = readProjectTestResults(command, { ...run, summary: { outputTruncated: false } });
      assert.ok(result, run.stdout + run.stderr);
      assert.equal(hasPassingProjectTests(result, command.args), file === "real.mjs", run.stdout);
      if (file === "real.mjs") assert.deepEqual(result?.nodeEvents, { files: 1, tests: 2, passed: 2 });
    }
  }
});

it("V10-A derives unittest scope from discovery defaults, roots, patterns and removed paths", () => {
  const files = (args: string, changedFiles: string[]) => changedTestScope(
    { candidateDigest: "b".repeat(64), changedFiles }, "plan-2", "python3 -B -m unittest discover " + args,
  )?.files ?? [];
  const rename = ["checks/testGreeting.py", "checks/greeting.py", "checks/sub/testA.py", "other/testB.py"];
  assert.deepEqual(files("-s ./checks/", rename), ["checks/sub/testA.py", "checks/testGreeting.py"]);
  assert.deepEqual(files("", ["testGreeting.py", "helper.py"]), ["testGreeting.py"]);
  for (const args of ["-s checks -p 'case*.py'", "--start-directory=checks --pattern=case*.py",
    "-schecks -pcase*.py", "checks case*.py"]) {
    assert.deepEqual(files(args, ["checks/caseOld.py", "checks/sub/caseNew.py", "checks/greeting.py",
      "elsewhere/case.py"]), ["checks/caseOld.py", "checks/sub/caseNew.py"], args);
  }
  assert.deepEqual(files('-s "qa checks" -p "case?.py"', ["qa checks/caseA.py", "qa checks/caseAB.py"]),
    ["qa checks/caseA.py"]);
});

it("V10-A binds Node file selectors to added, changed, deleted and renamed paths", () => {
  const files = (args: string, changedFiles: string[]) => changedTestScope(
    { candidateDigest: "a".repeat(64), changedFiles }, "plan-1", "node --test " + args,
  )?.files ?? [];
  const changed = ["checks/greeter.mjs", "checks/renamed.disabled", "src/greeter.mjs", "checks/sub/extra.mjs"];
  for (const args of [
    "checks/greeter.mjs", "checks/./greeter.mjs", "./checks/sub/../greeter.mjs",
    "checks/*.mjs", "checks/sub/../*.mjs", "--test-reporter=tap 'checks/*.mjs'", "--test-reporter tap -- ./checks/*.mjs",
    "--test-name-pattern greets checks/g?eeter.mjs", "--test-concurrency=2 checks/[gh]*.mjs",
  ]) {
    assert.deepEqual(files(args, changed), ["checks/greeter.mjs"], args);
  }
  assert.deepEqual(files("checks/*", ["checks/sub/index.js", "src/main.js"]), ["checks/sub/index.js"]);
  assert.deepEqual(files("checks/Greeter.mjs", changed), ["checks/greeter.mjs"]);
  assert.deepEqual(files("checks/**/*.mjs", changed), ["checks/greeter.mjs", "checks/sub/extra.mjs"]);
  assert.deepEqual(files('"qa checks/*.mjs" checks/sub/extra.mjs', ["qa checks/a.mjs", ...changed]),
    ["checks/sub/extra.mjs", "qa checks/a.mjs"]);
  assert.deepEqual(files("checks/*.mjs", ["checks/old.mjs", "checks/new.mjs", "src/other.mjs"]),
    ["checks/new.mjs", "checks/old.mjs"]);
  assert.deepEqual(files("checks/*.mjs", ["src/greeter.mjs"]), []);
  assert.deepEqual(files("--test-reporter tap", ["src/greeter.mjs"]), []);
  assert.deepEqual(files("--unknown-option checks/*.mjs", ["checks/greeter.mjs"]), ["checks/greeter.mjs"]);
});
