import { writeFile } from "node:fs/promises";
import path from "node:path";
import { type ProjectProfileOfflineRoleProvider } from "../../src/verification/projectProfileVerifier.js";
import type { NumberedAcceptanceCriterion } from "../../src/types.js";
import type { V02BTestPlanExpectedCase } from "../../src/verification/planVerifier.js";

export const PYTHON_QUOTA_GUARD_CRITERIA: readonly NumberedAcceptanceCriterion[] = [
  {
    id: "AC-1",
    description: "Query failure (remaining=None) preserves previous alert level and emits no recovery notification",
  },
  {
    id: "AC-2",
    description: "Real recovery after threshold breach emits recovered once and repeat normal emits none",
  },
  {
    id: "AC-3",
    description: "Python unittest suite passes cleanly under isolated environment",
  },
];

export const PYTHON_QUOTA_GUARD_EXPECTED_CASES: readonly V02BTestPlanExpectedCase[] = [
  {
    caseId: "case-py-ac1-query-fail-preserves-level",
    criterionId: "AC-1",
    title: "Query failure preserves alert level",
    expectedBehavior: "evaluate_transition(warn/critical, None) preserves level with notify=None and ok=False",
  },
  {
    caseId: "case-py-ac2-real-recovery-once",
    criterionId: "AC-2",
    title: "Real recovery emits recovered once",
    expectedBehavior: "normal->10->2->None->30->30 emits [warn, critical, None, recovered, None]",
  },
  {
    caseId: "case-py-ac3-unittest-suite",
    criterionId: "AC-3",
    title: "Python unittest suite",
    expectedBehavior: "All required Python tests run and pass without skips.",
  },
];

// unittest discovery can exit successfully when every test was skipped.
const pythonSuiteCheck = `
import sys, unittest
sys.path.insert(0, ".")
required = {
    "test_guard.QuotaGuardBaselineTest.test_classify_levels",
    "test_query_failure.QueryFailureTransitionTest.test_query_failure_preserves_level",
    "test_query_failure.QueryFailureTransitionTest.test_real_recovery_once",
}
class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.passed = set()
    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed.add(test.id())

suite = unittest.defaultTestLoader.discover("tests", pattern="test_*.py")
result = Result()
suite.run(result)
missing = sorted(required - result.passed)
print("ran=%d passed=%d skipped=%d missing=%s" %
      (result.testsRun, len(result.passed), len(result.skipped), ",".join(missing)))
if (not result.wasSuccessful() or missing or result.skipped or
        result.testsRun != len(result.passed)):
    sys.exit(1)
`;

export function buildPythonIndependentCasesScriptSource(): string {
  return [
    "import { spawnSync } from 'node:child_process';",
    "",
    "const args = process.argv.slice(2);",
    "const flagVal = (flag) => { const idx = args.indexOf(flag); return idx >= 0 ? args[idx + 1] : undefined; };",
    "const workspaceDir = flagVal('--workspace') || process.env.SOLOFORGE_CLEAN_REPO_DIR || process.cwd();",
    "const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };",
    "const runPy = (code) => spawnSync('python3', ['-B', '-c', code], { cwd: workspaceDir, env: pyEnv, encoding: 'utf8' });",
    "const cases = [];",
    "",
    "const r1 = runPy(\"from quota_guard.guard import evaluate_transition; r1 = evaluate_transition('warn', None); r2 = evaluate_transition('critical', None); assert r1 == {'level': 'warn', 'notify': None, 'ok': False}, r1; assert r2 == {'level': 'critical', 'notify': None, 'ok': False}, r2; print('OK')\");",
    "cases.push({",
    "  caseId: 'case-py-ac1-query-fail-preserves-level',",
    "  criterionId: 'AC-1',",
    "  name: 'Query failure preserves alert level without false recovery',",
    "  passed: r1.status === 0 && (r1.stdout || '').trim() === 'OK',",
    "  minimalRepro: 'evaluate_transition(warn/critical, None)',",
    "  expected: 'level preserved, notify=None, ok=False',",
    "  actual: r1.status === 0 ? 'preserved warn and critical with notify=None' : (r1.stderr || r1.stdout || 'failed').trim(),",
    "  message: r1.status === 0 ? null : (r1.stderr || r1.stdout || 'failed').trim(),",
    "});",
    "",
    "const r2 = runPy(\"from quota_guard.guard import evaluate_transition; a = evaluate_transition('normal', 10.0); b = evaluate_transition('warn', 2.0); c = evaluate_transition('critical', None); d = evaluate_transition('critical', 30.0); e = evaluate_transition('normal', 30.0); assert a['notify']=='warn' and b['notify']=='critical' and c['notify'] is None and d['notify']=='recovered' and e['notify'] is None; print('OK')\");",
    "cases.push({",
    "  caseId: 'case-py-ac2-real-recovery-once',",
    "  criterionId: 'AC-2',",
    "  name: 'Real recovery emits recovered once without duplicates',",
    "  passed: r2.status === 0 && (r2.stdout || '').trim() === 'OK',",
    "  minimalRepro: 'normal->10->2->None->30->30',",
    "  expected: 'warn, critical, None, recovered, None',",
    "  actual: r2.status === 0 ? 'verified exact transitions' : (r2.stderr || r2.stdout || 'failed').trim(),",
    "  message: r2.status === 0 ? null : (r2.stderr || r2.stdout || 'failed').trim(),",
    "});",
    "",
    `const r3 = spawnSync('python3', ['-I', '-B', '-c', ${JSON.stringify(pythonSuiteCheck)}], { cwd: workspaceDir, env: pyEnv, encoding: 'utf8' });`,
    "const summary = (r3.stdout || '').trim();",
    "const suiteOk = r3.status === 0 && summary.endsWith('skipped=0 missing=');",
    "cases.push({",
    "  caseId: 'case-py-ac3-unittest-suite',",
    "  criterionId: 'AC-3',",
    "  name: 'Python unittest suite passes in isolated copy',",
    "  passed: suiteOk,",
    "  minimalRepro: 'python3 -B -m unittest discover -s tests -p test_*.py',",
    "  expected: 'Every required unittest passed, none skipped',",
    "  actual: summary || 'missing unittest result',",
    "  message: suiteOk ? null : (summary || (r3.stderr || 'unittest failed').trim()),",
    "});",
    "",
    "const failed = cases.filter((c) => !c.passed).length;",
    "process.stdout.write(`${JSON.stringify({ cases, telemetry: { runtime: 'python3' } })}\n`);",
    "process.exit(failed > 0 ? 1 : 0);",
    "",
  ].join("\n");
}

export function buildPythonQuotaGuardRoleProvider(): ProjectProfileOfflineRoleProvider {
  return {
    design: () => ({
      requirementSummary:
        "Preserve alert level without emitting false recovery on query failure (remaining=None) in quota_guard and add unittest coverage.",
      acceptanceCriteria: PYTHON_QUOTA_GUARD_CRITERIA,
    }),
    plan: () => ({
      scenarios: PYTHON_QUOTA_GUARD_EXPECTED_CASES.map((c) => c.caseId),
      expectedCases: PYTHON_QUOTA_GUARD_EXPECTED_CASES,
      casesScriptSource: buildPythonIndependentCasesScriptSource(),
    }),
    develop: async ({ workspaceDir }) => {
      await writeFile(
        path.join(workspaceDir, "quota_guard", "guard.py"),
        [
          "from __future__ import annotations",
          "",
          "def classify_quota(remaining: float, warn: float = 20.0, critical: float = 5.0) -> str:",
          "    if remaining < critical:",
          '        return "critical"',
          "    if remaining < warn:",
          '        return "warn"',
          '    return "normal"',
          "",
          "def evaluate_transition(prev_level: str, remaining: float | None, warn: float = 20.0, critical: float = 5.0) -> dict[str, object]:",
          "    if remaining is None:",
          '        return {"level": prev_level, "notify": None, "ok": False}',
          "    next_level = classify_quota(remaining, warn, critical)",
          "    if next_level == prev_level:",
          '        return {"level": next_level, "notify": None, "ok": True}',
          '    notify = "recovered" if next_level == "normal" else next_level',
          '    return {"level": next_level, "notify": notify, "ok": True}',
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        path.join(workspaceDir, "tests", "test_query_failure.py"),
        [
          "import unittest",
          "from quota_guard.guard import evaluate_transition",
          "",
          "class QueryFailureTransitionTest(unittest.TestCase):",
          "    def test_query_failure_preserves_level(self) -> None:",
          '        self.assertEqual(evaluate_transition("warn", None), {"level": "warn", "notify": None, "ok": False})',
          '        self.assertEqual(evaluate_transition("critical", None), {"level": "critical", "notify": None, "ok": False})',
          "",
          "    def test_real_recovery_once(self) -> None:",
          '        self.assertEqual(evaluate_transition("critical", 30.0)["notify"], "recovered")',
          '        self.assertIsNone(evaluate_transition("normal", 30.0)["notify"])',
          "",
          'if __name__ == "__main__":',
          "    unittest.main()",
          "",
        ].join("\n"),
        "utf8",
      );
    },
    review: ({ verificationReport, profileEvidence, testScope }) => ({
      ...(testScope ? { testScopeReview: { ...testScope, verdict: "coverage_preserved" as const,
        evidence: "新增查询失败用例并保留原有额度告警断言，核对独立用例和项目测试。" } } : {}),
      disposition: verificationReport.passed && profileEvidence.passed ? "approve" : "implementation_defect",
      suggestedCommitMessage: "fix: 查询失败时保留额度告警等级",
    }),
  };
}
