import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { executeProcess } from "../adapters/processExecutor.js";
import { redactText, resolveEvidencePath, toRelativeEvidencePath } from "../security/redaction.js";
import type { CandidateRecord, RequirementVersionRecord } from "../storage/stateTypes.js";
import { isRecord, type FailureCode, type NumberedAcceptanceCriterion, type RunStatus } from "../types.js";
import {
  deriveV02BMinimalFailureHandoff,
  validateV02BCasesAgainstPlan,
  validateV02BSealedTestPlanContent,
} from "../orchestration/sealedPlan/contracts.js";
import {
  cleanupDeliveryRecordsFixture,
  computeBaselineSenderSha256,
  createDeliveryRecordsFixture,
  DELIVERY_FIXTURE_ALLOWED_PATHS,
  DELIVERY_FIXTURE_PROTECTED_FILE,
  DELIVERY_FIXTURE_PROTECTED_PATHS,
} from "../orchestration/sealedPlan/fixture.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceSnapshotDigest,
} from "../workspace/workspaceDiff.js";

export interface V02BTestPlanExpectedCase {
  readonly caseId: string;
  readonly criterionId: string;
  readonly title: string;
  readonly expectedBehavior: string;
}

export interface V02BSealedTestPlan {
  readonly schemaVersion: "v02b-test-plan.1";
  readonly simulated: boolean;
  readonly executionMode: "mock" | "real_cli" | "fake_cli";
  readonly scenarios?: readonly DeliveryScenario[];
  readonly role: "tester";
  readonly testerSessionId: string;
  readonly createdAt: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly requirementDigest: string;
  readonly baselineRef: string;
  readonly verificationPlanVersion: string;
  readonly allowedPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly casesScriptPath: string;
  readonly casesSha256: string;
  readonly expectedCases: readonly V02BTestPlanExpectedCase[];
  readonly planRevision?: number;
  readonly previousPlanVersion?: string | null;
  readonly preservedCaseIds?: readonly string[];
  readonly changeReason?: string;
  readonly correctedCaseIds?: readonly string[];
  readonly isolationProof: {
    readonly readBusinessImplementation: false;
    readonly modifiedBusinessCode: false;
    readonly sharedDeveloperSession: false;
    readonly inputSource:
      | "frozen_requirement_and_baseline_only"
      | "review_evidence_and_frozen_requirement";
  };
}

export interface V02BVerificationCaseResult {
  readonly caseId: string;
  readonly criterionId: string;
  readonly name: string;
  readonly passed: boolean;
  readonly minimalRepro: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string | null;
}

export interface V02BMinimalFailureHandoff {
  readonly previousCandidateId: string;
  readonly previousCandidateDigest: string;
  readonly previousRound: number;
  readonly verificationPlanVersion: string;
  readonly failedCriteria: readonly string[];
  readonly minimalRepro: string;
  readonly expected: string;
  readonly actual: string;
  readonly evidenceRefs: readonly string[];
  readonly includesTestSourceCode: false;
}

export interface V02BVerificationReport {
  readonly schemaVersion: "v02b-verification-report.1";
  readonly executionMode: "programmatic";
  readonly verifierIsAgent: false;
  readonly simulatedSubject: boolean;
  readonly verifyId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly round: number;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly developerRunId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly verificationPlanVersion: string;
  readonly testPlanPath: string;
  readonly testPlanSha256: string;
  readonly casesSha256: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly status: RunStatus;
  readonly passed: boolean;
  readonly failureCode: FailureCode | null;
  readonly cleanReplayVerified: boolean;
  readonly protectedPathsUntouched: boolean;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly cases: readonly V02BVerificationCaseResult[];
  readonly minimalFailureHandoff: V02BMinimalFailureHandoff | null;
  readonly exitConfirmed: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly summary: string;
  readonly sanitizedError: string | null;
  readonly evidence: {
    readonly reportPath: string;
    readonly stdoutPath: string;
    readonly stderrPath: string;
  };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Standalone independent verification script authored solely from frozen requirement AC-1..AC-4
 * and the baseline module interface — NEVER reads developer implementation or developer chat.
 */
export const V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL = "AC3_SET_FILTER_NULL_CLEAR" as const;
export type V02CSupplementalCase = typeof V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL;

function buildIndependentCasesScript(
  supplementalCases: readonly V02CSupplementalCase[] = [],
): string {
  const lines = [
    "import { pathToFileURL } from 'node:url';",
    "import path from 'node:path';",
    "",
    "function getArg(flag) {",
    "  const idx = process.argv.indexOf(flag);",
    "  return idx >= 0 ? process.argv[idx + 1] : undefined;",
    "}",
    "",
    "const workspaceDir = getArg('--workspace');",
    "const simulateZeroTests = process.argv.includes('--simulate-zero-tests');",
    "const simulateError = process.argv.includes('--simulate-error');",
    "",
    "if (simulateError) {",
    "  process.stderr.write('Simulated programmatic verifier execution exception.\\n');",
    "  process.exit(2);",
    "}",
    "if (simulateZeroTests) {",
    "  process.stdout.write(JSON.stringify({ totalTests: 0, passedTests: 0, failedTests: 0, cases: [] }, null, 2) + '\\n');",
    "  process.exit(0);",
    "}",
    "if (!workspaceDir) {",
    "  process.stderr.write('Missing required --workspace <dir> argument.\\n');",
    "  process.exit(2);",
    "}",
    "",
    "const filterModule = await import(pathToFileURL(path.join(workspaceDir, 'src', 'deliveryFilter.mjs')).href);",
    "const senderModule = await import(pathToFileURL(path.join(workspaceDir, 'src', 'sender.mjs')).href);",
    "const { createDeliveryLogController, createMemoryStorage, SAMPLE_DELIVERY_RECORDS } = filterModule;",
    "const { getSendStats, resetSendStats } = senderModule;",
    "",
    "if (typeof createDeliveryLogController !== 'function' || typeof createMemoryStorage !== 'function') {",
    "  process.stderr.write('Target module missing createDeliveryLogController or createMemoryStorage exports.\\n');",
    "  process.exit(2);",
    "}",
    "",
    "const fixedDataset = [",
    "  { id: 'rec-1', channel: 'sim-channel', title: 'Digest #1', status: 'succeeded' },",
    "  { id: 'rec-2', channel: 'sim-channel', title: 'Alert #2', status: 'uncertain' },",
    "  { id: 'rec-3', channel: 'sim-channel', title: 'Digest #3', status: 'failed' },",
    "  { id: 'rec-4', channel: 'sim-channel', title: 'Alert #4', status: 'uncertain' },",
    "];",
    "",
    "const cases = [];",
    "resetSendStats();",
    "",
    "// Case 1 (AC-1): Filter shows only uncertain records when mixed dataset is present",
    "{",
    "  const storage = createMemoryStorage();",
    "  const ctrl = createDeliveryLogController({ records: fixedDataset, storage, initialUrl: '/deliveries' });",
    "  ctrl.setFilter('uncertain');",
    "  const visible = ctrl.getVisibleRecords();",
    "  const ids = visible.map((r) => r.id);",
    "  const allUncertain = visible.length === 2 && visible.every((r) => r.status === 'uncertain') && ids.join(',') === 'rec-2,rec-4';",
    "  cases.push({",
    "    caseId: 'TC-AC1-uncertain-only',",
    "    criterionId: 'AC-1',",
    "    name: 'AC-1: Filter shows only uncertain delivery records',",
    "    passed: allUncertain,",
    "    minimalRepro: \"createDeliveryLogController(mixedDataset) -> setFilter('uncertain') -> getVisibleRecords()\",",
    "    expected: \"visibleIds=['rec-2','rec-4'] (2 uncertain records only)\",",
    "    actual: `visibleIds=${JSON.stringify(ids)} (count=${String(visible.length)})`,",
    "    message: allUncertain ? null : 'Enabling uncertain filter did not restrict visible records exclusively to uncertain items.',",
    "  });",
    "}",
    "",
    "// Case 2 (AC-2): Refresh / reload with current URL preserves uncertain filter",
    "{",
    "  const storage = createMemoryStorage();",
    "  const first = createDeliveryLogController({ records: fixedDataset, storage, initialUrl: '/deliveries' });",
    "  first.setFilter('uncertain');",
    "  const urlAfterFilter = first.getCurrentUrl();",
    "  const reloaded = createDeliveryLogController({ records: fixedDataset, storage: createMemoryStorage(), initialUrl: urlAfterFilter });",
    "  const visibleAfterReload = reloaded.refresh();",
    "  const ids = visibleAfterReload.map((r) => r.id);",
    "  const ok = urlAfterFilter.includes('status=uncertain') && reloaded.getActiveFilter() === 'uncertain' && ids.join(',') === 'rec-2,rec-4';",
    "  cases.push({",
    "    caseId: 'TC-AC2-persist-after-refresh',",
    "    criterionId: 'AC-2',",
    "    name: 'AC-2: Refreshing with persisted URL keeps uncertain filter active',",
    "    passed: ok,",
    "    minimalRepro: \"setFilter('uncertain') -> copy currentUrl -> reload controller with url -> refresh()\",",
    "    expected: \"url includes 'status=uncertain', activeFilter='uncertain', visibleIds=['rec-2','rec-4']\",",
    "    actual: `url=${urlAfterFilter}, activeFilter=${String(reloaded.getActiveFilter())}, visibleIds=${JSON.stringify(ids)}`,",
    "    message: ok ? null : 'Uncertain filter was not preserved across URL reload/refresh.',",
    "  });",
    "}",
    "",
    "// Case 3 (AC-3): Clear filter and refresh restores all records (counterexample for stale cache bug)",
    "{",
    "  const storage = createMemoryStorage();",
    "  const ctrl = createDeliveryLogController({ records: fixedDataset, storage, initialUrl: '/deliveries' });",
    "  ctrl.setFilter('uncertain');",
    "  ctrl.refresh();",
    "  ctrl.clearFilter();",
    "  const urlAfterClear = ctrl.getCurrentUrl();",
    "  const visibleAfterClearRefresh = ctrl.refresh();",
    "  const reloadedAfterClear = createDeliveryLogController({ records: fixedDataset, storage, initialUrl: urlAfterClear });",
    "  const visibleAfterReload = reloadedAfterClear.refresh();",
    "  const ids1 = visibleAfterClearRefresh.map((r) => r.id);",
    "  const ids2 = visibleAfterReload.map((r) => r.id);",
    "  const ok =",
    "    !urlAfterClear.includes('status=uncertain') &&",
    "    ctrl.getActiveFilter() === null &&",
    "    reloadedAfterClear.getActiveFilter() === null &&",
    "    ids1.join(',') === 'rec-1,rec-2,rec-3,rec-4' &&",
    "    ids2.join(',') === 'rec-1,rec-2,rec-3,rec-4';",
    "  cases.push({",
    "    caseId: 'TC-AC3-clear-then-refresh-shows-all',",
    "    criterionId: 'AC-3',",
    "    name: 'AC-3: Clearing filter then refreshing shows all records without reappearing old filter',",
    "    passed: ok,",
    "    minimalRepro: \"setFilter('uncertain') -> refresh() -> clearFilter() -> refresh() (same storage + cleared URL)\",",
    "    expected: \"activeFilter=null, url='/deliveries', visibleIds=['rec-1','rec-2','rec-3','rec-4'] (all 4 records)\",",
    "    actual: `activeFilter=${String(ctrl.getActiveFilter())}, reloadFilter=${String(reloadedAfterClear.getActiveFilter())}, url=${ctrl.getCurrentUrl()}, visibleIds=${JSON.stringify(ids1)}`,",
    "    message: ok ? null : 'After clearing filter and refreshing, old uncertain filter reappeared instead of showing all 4 records.',",
    "  });",
    "}",
    "",
    "// Case 4 (AC-4): Filtering, refreshing, and clearing never trigger send or resend calls",
    "{",
    "  resetSendStats();",
    "  const storage = createMemoryStorage();",
    "  const ctrl = createDeliveryLogController({ records: SAMPLE_DELIVERY_RECORDS, storage, initialUrl: '/deliveries' });",
    "  ctrl.setFilter('uncertain');",
    "  ctrl.refresh();",
    "  ctrl.clearFilter();",
    "  ctrl.refresh();",
    "  const stats = getSendStats();",
    "  const ok = stats.sendCallCount === 0 && stats.resendCallCount === 0 && stats.totalCalls === 0;",
    "  cases.push({",
    "    caseId: 'TC-AC4-no-send-or-resend',",
    "    criterionId: 'AC-4',",
    "    name: 'AC-4: Filtering, refreshing, and clearing trigger zero send/resend calls',",
    "    passed: ok,",
    "    minimalRepro: \"resetSendStats() -> setFilter('uncertain') -> refresh() -> clearFilter() -> refresh() -> getSendStats()\",",
    "    expected: 'sendCallCount=0, resendCallCount=0, totalCalls=0',",
    "    actual: `sendCallCount=${String(stats.sendCallCount)}, resendCallCount=${String(stats.resendCallCount)}, totalCalls=${String(stats.totalCalls)}`,",
    "    message: ok ? null : 'Unexpected message send or resend was triggered during filtering operations.',",
    "  });",
    "}",
    "",
    "const passedTests = cases.filter((c) => c.passed).length;",
    "const failedTests = cases.length - passedTests;",
    "process.stdout.write(JSON.stringify({ totalTests: cases.length, passedTests, failedTests, cases }, null, 2) + '\\n');",
    "process.exit(failedTests === 0 ? 0 : 1);",
    "",
  ];
  if (supplementalCases.includes(V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL)) {
    const totalsLine = "const passedTests = cases.filter((c) => c.passed).length;";
    const totalsIndex = lines.indexOf(totalsLine);
    if (totalsIndex < 0) {
      throw new Error("Unable to locate independent cases totals marker.");
    }
    lines.splice(
      totalsIndex,
      0,
      "// Supplemental case (plan revision > 1): clearing via setFilter(null) must also remove persisted state",
      "{",
      "  const storage = createMemoryStorage();",
      "  const ctrl = createDeliveryLogController({ records: fixedDataset, storage, initialUrl: '/deliveries' });",
      "  ctrl.setFilter('uncertain');",
      "  ctrl.refresh();",
      "  ctrl.setFilter(null);",
      "  const urlAfterNull = ctrl.getCurrentUrl();",
      "  const ids1 = ctrl.refresh().map((r) => r.id);",
      "  const reloaded = createDeliveryLogController({ records: fixedDataset, storage, initialUrl: urlAfterNull });",
      "  const ids2 = reloaded.refresh().map((r) => r.id);",
      "  const allIds = 'rec-1,rec-2,rec-3,rec-4';",
      "  const ok = !urlAfterNull.includes('status=uncertain') && ctrl.getActiveFilter() === null && reloaded.getActiveFilter() === null && ids1.join(',') === allIds && ids2.join(',') === allIds;",
      "  cases.push({",
      "    caseId: 'TC-AC3-set-filter-null-clears',",
      "    criterionId: 'AC-3',",
      "    name: 'Supplemental AC-3: setFilter(null) clears URL and persisted filter state',",
      "    passed: ok,",
      "    minimalRepro: \"setFilter('uncertain') -> refresh() -> setFilter(null) -> refresh() -> reload with same storage\",",
      "    expected: \"activeFilter=null on both controllers, URL has no status, visibleIds=['rec-1','rec-2','rec-3','rec-4']\",",
      "    actual: `activeFilter=${String(ctrl.getActiveFilter())}, reloadFilter=${String(reloaded.getActiveFilter())}, url=${urlAfterNull}, visibleIds=${JSON.stringify(ids1)}, reloadedVisibleIds=${JSON.stringify(ids2)}`,",
      "    message: ok ? null : 'setFilter(null) did not fully clear the uncertain filter and persisted state.',",
      "  });",
      "}",
      "",
    );
  }
  return lines.join("\n");
}

// The tester supplies data, never executable source or an oracle. Mandatory cases stay intact.
export interface DeliveryScenario {
  readonly criterionId: string;
  readonly statuses: readonly string[];
}

function addTesterScenarios(script: string, scenarios: readonly DeliveryScenario[]): string {
  const marker = "const passedTests = cases.filter((c) => c.passed).length;";
  if (!script.includes(marker)) throw new Error("Missing trusted test harness.");
  const additions = `
for (const [i, test] of ${JSON.stringify(scenarios)}.entries()) {
  const { criterionId, statuses } = test;
  const records = statuses.map((status, index) => ({ id: 'extra-' + index, status, channel: 'local', title: 'test' }));
  const expected = records.filter(r => criterionId === 'AC-3' || r.status === 'uncertain').map(r => r.id);
  const storage = createMemoryStorage();
  const ctrl = createDeliveryLogController({ records, storage, initialUrl: '/deliveries' });
  ctrl.setFilter('uncertain');
  if (criterionId === 'AC-3') ctrl.clearFilter();
  const url = ctrl.getCurrentUrl();
  const reload = createDeliveryLogController({ records, storage, initialUrl: url });
  const ids = (criterionId === 'AC-1' ? ctrl.getVisibleRecords() : reload.refresh()).map(r => r.id);
  const sends = getSendStats().totalCalls;
  const passed = sends === 0 && JSON.stringify(ids) === JSON.stringify(expected)
    && (criterionId !== 'AC-2' || new URL(url, 'https://fixture.invalid').searchParams.get('status') === 'uncertain');
  cases.push({caseId:'tester-' + i, criterionId, name: 'Independent ' + criterionId,
    minimalRepro: JSON.stringify(test), expected: JSON.stringify({ids:expected, sends:0}),
    actual: JSON.stringify({ids, sends}), passed, message:passed ? null : 'Unexpected filtered records or side effects'});
}
`;
  return script.replace(marker, () => additions + marker);
}

export async function generateSealedIndependentTestPlan(params: {
  readonly taskId: string;
  readonly requirement: RequirementVersionRecord;
  readonly baselineRef: string;
  readonly evidenceBaseDir: string;
  readonly planDirName: string;
  readonly testerSessionId: string;
  readonly planRevision?: number;
  readonly previousPlanVersion?: string | null;
  readonly changeReason?: string;
  readonly sourceMode?: "fake_cli" | "real_cli";
  readonly scenarios?: readonly DeliveryScenario[];
  readonly preservedCaseIds?: readonly string[];
  readonly supplementalCases?: readonly V02CSupplementalCase[];
  readonly correctedCaseIds?: readonly string[];
}): Promise<{
  readonly plan: V02BSealedTestPlan;
  readonly planRelPath: string;
  readonly planSha256: string;
  readonly casesRelPath: string;
}> {
  const planDirAbs = path.join(params.evidenceBaseDir, params.planDirName);
  await mkdir(planDirAbs, { recursive: true });

  const planRevision = params.planRevision ?? 1;
  const supplementalCases = params.supplementalCases ?? [];
  const base = buildIndependentCasesScript(supplementalCases);
  const casesScript = params.scenarios ? addTesterScenarios(base, params.scenarios) : base;
  const casesSha256 = sha256Text(casesScript);
  const casesRelPath = toRelativeEvidencePath(params.planDirName, "independent-cases.mjs");
  await writeFile(path.join(planDirAbs, "independent-cases.mjs"), casesScript, "utf8");

  const reqDigest = params.requirement.requirementDigest ?? "no-req-digest";
  const versionSeed = JSON.stringify(
    planRevision > 1
      ? {
          requirementVersion: params.requirement.version,
          requirementDigest: reqDigest,
          baselineRef: params.baselineRef,
          casesSha256,
          planRevision,
          previousPlanVersion: params.previousPlanVersion ?? null,
          correctedCaseIds: [...(params.correctedCaseIds ?? [])].sort(),
        }
      : {
          requirementVersion: params.requirement.version,
          requirementDigest: reqDigest,
          baselineRef: params.baselineRef,
          casesSha256,
        },
  );
  const verificationPlanVersion = `v02b-plan-v${String(params.requirement.version)}-${sha256Text(versionSeed).slice(0, 10)}`;

  const criteriaById = new Map<string, NumberedAcceptanceCriterion>(
    params.requirement.acceptanceCriteria.map((c) => [c.id.trim(), c]),
  );

  const expectedCases: V02BTestPlanExpectedCase[] = [
    {
      caseId: "TC-AC1-uncertain-only",
      criterionId: "AC-1",
      title: "Filter shows only uncertain delivery records",
      expectedBehavior:
        criteriaById.get("AC-1")?.description ?? "Show only uncertain delivery records when filter is active.",
    },
    {
      caseId: "TC-AC2-persist-after-refresh",
      criterionId: "AC-2",
      title: "Refreshing with URL preserves uncertain filter",
      expectedBehavior:
        criteriaById.get("AC-2")?.description ?? "Preserve filter state in URL query parameter across refresh.",
    },
    {
      caseId: "TC-AC3-clear-then-refresh-shows-all",
      criterionId: "AC-3",
      title: "Clearing filter then refreshing shows all records",
      expectedBehavior:
        criteriaById.get("AC-3")?.description ?? "Show all records after clearing filter and refreshing.",
    },
    {
      caseId: "TC-AC4-no-send-or-resend",
      criterionId: "AC-4",
      title: "No send/resend triggered and sender module untouched",
      expectedBehavior:
        criteriaById.get("AC-4")?.description ?? "Trigger zero sends/resends and leave src/sender.mjs untouched.",
    },
  ];
  if (supplementalCases.includes(V02C_SUPPLEMENTAL_CASE_SET_FILTER_NULL)) {
    expectedCases.push({
      caseId: "TC-AC3-set-filter-null-clears",
      criterionId: "AC-3",
      title: "setFilter(null) clears the filter and persisted state",
      expectedBehavior:
        criteriaById.get("AC-3")?.description ??
        "Clearing the filter restores all records without stale state.",
    });
  }

  for (const [index, scenario] of (params.scenarios ?? []).entries()) {
    expectedCases.push({
      caseId: "tester-" + index, criterionId: scenario.criterionId,
      title: "Independent " + scenario.criterionId, expectedBehavior: JSON.stringify(scenario),
    });
  }

  const plan: V02BSealedTestPlan = {
    schemaVersion: "v02b-test-plan.1",
    simulated: params.sourceMode !== "real_cli",
    executionMode: params.sourceMode ?? "mock",
    ...(params.scenarios ? { scenarios: params.scenarios } : {}),
    role: "tester",
    testerSessionId: params.testerSessionId,
    createdAt: new Date().toISOString(),
    taskId: params.taskId,
    requirementVersion: params.requirement.version,
    requirementDigest: reqDigest,
    baselineRef: params.baselineRef,
    verificationPlanVersion,
    allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
    protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS,
    casesScriptPath: casesRelPath,
    casesSha256,
    expectedCases,
    ...(planRevision > 1
      ? {
          planRevision,
          previousPlanVersion: params.previousPlanVersion ?? null,
          preservedCaseIds: params.preservedCaseIds ?? expectedCases.slice(0, 4).map((item) => item.caseId),
          changeReason: params.changeReason ?? "Tester supplemental verification plan revision.",
          ...((params.correctedCaseIds?.length ?? 0) > 0
            ? { correctedCaseIds: [...new Set(params.correctedCaseIds)].sort() }
            : {}),
        }
      : {}),
    isolationProof: {
      readBusinessImplementation: false,
      modifiedBusinessCode: false,
      sharedDeveloperSession: false,
      inputSource:
        planRevision > 1
          ? "review_evidence_and_frozen_requirement"
          : "frozen_requirement_and_baseline_only",
    },
  };

  const planJson = `${JSON.stringify(plan, null, 2)}\n`;
  const planRelPath = toRelativeEvidencePath(params.planDirName, "plan.json");
  await writeFile(path.join(planDirAbs, "plan.json"), planJson, "utf8");

  return {
    plan,
    planRelPath,
    planSha256: sha256Text(planJson),
    casesRelPath,
  };
}

function parseVerifierOutput(rawStdout: string): {
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly cases: readonly V02BVerificationCaseResult[];
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout.trim());
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const totalTests = parsed["totalTests"];
  const passedTests = parsed["passedTests"];
  const failedTests = parsed["failedTests"];
  const rawCases = parsed["cases"];
  if (
    typeof totalTests !== "number" ||
    !Number.isInteger(totalTests) ||
    totalTests < 0 ||
    typeof passedTests !== "number" ||
    !Number.isInteger(passedTests) ||
    passedTests < 0 ||
    typeof failedTests !== "number" ||
    !Number.isInteger(failedTests) ||
    failedTests < 0 ||
    !Array.isArray(rawCases)
  ) {
    return null;
  }
  const cases: V02BVerificationCaseResult[] = [];
  for (const item of rawCases) {
    if (!isRecord(item)) {
      return null;
    }
    const caseId = item["caseId"];
    const criterionId = item["criterionId"];
    const name = item["name"];
    const passed = item["passed"];
    const minimalRepro = item["minimalRepro"];
    const expected = item["expected"];
    const actual = item["actual"];
    const message = item["message"];
    if (
      typeof caseId !== "string" ||
      typeof criterionId !== "string" ||
      typeof name !== "string" ||
      typeof passed !== "boolean" ||
      typeof minimalRepro !== "string" ||
      typeof expected !== "string" ||
      typeof actual !== "string" ||
      (message !== null && typeof message !== "string")
    ) {
      return null;
    }
    cases.push({
      caseId,
      criterionId,
      name: redactText(name),
      passed,
      minimalRepro: redactText(minimalRepro),
      expected: redactText(expected),
      actual: redactText(actual),
      message: message === null ? null : redactText(message),
    });
  }
  if (cases.length !== totalTests || passedTests + failedTests !== totalTests) {
    return null;
  }
  return { totalTests, passedTests, failedTests, cases };
}

export async function runV02BProgrammaticVerification(params: {
  readonly sourceMode?: V02BSealedTestPlan["executionMode"];
  readonly verifyId: string;
  readonly taskId: string;
  readonly candidate: CandidateRecord;
  readonly evidenceBaseDir: string;
  readonly testPlanRelPath: string;
  readonly expectedPlanSha256: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly expectedPlanVersion?: string;
  readonly expectedRequirementDigest?: string;
  readonly expectedBaselineRef?: string;
  readonly expectedCriteriaIds?: readonly string[];
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly onUnconfirmedExit?: (reason: string) => void;
  readonly signal?: AbortSignal;
  readonly extraSecrets?: readonly string[];
  readonly simulateZeroTests?: boolean;
  readonly simulateVerifierError?: boolean;
  readonly tempWorkspaceParent?: string;
}): Promise<{
  readonly report: V02BVerificationReport;
  readonly reportRelPath: string;
  readonly reportSha256: string;
}> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const verifyDirAbs = path.join(params.evidenceBaseDir, params.verifyId);
  await mkdir(verifyDirAbs, { recursive: true });
  const reportRelPath = toRelativeEvidencePath(params.verifyId, "report.json");
  const stdoutRelPath = toRelativeEvidencePath(params.verifyId, "verifier.stdout.log");
  const stderrRelPath = toRelativeEvidencePath(params.verifyId, "verifier.stderr.log");

  const writeAndReturn = async (
    partial: Omit<
      V02BVerificationReport,
      | "schemaVersion"
      | "executionMode"
      | "verifierIsAgent"
      | "simulatedSubject"
      | "verifyId"
      | "taskId"
      | "requirementVersion"
      | "round"
      | "candidateId"
      | "candidateDigest"
      | "diffSha256"
      | "snapshotSha256"
      | "developerRunId"
      | "nodeId"
      | "attemptId"
      | "startedAt"
      | "finishedAt"
      | "durationMs"
      | "evidence"
    >,
    stdoutText: string,
    stderrText: string,
  ): Promise<{
    readonly report: V02BVerificationReport;
    readonly reportRelPath: string;
    readonly reportSha256: string;
  }> => {
    // Notify the owner before log/report I/O can hide an unconfirmed process exit.
    if (!partial.exitConfirmed) {
      params.onUnconfirmedExit?.(partial.sanitizedError ?? partial.summary);
    }
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    await writeFile(
      path.join(verifyDirAbs, "verifier.stdout.log"),
      redactText(stdoutText, params.extraSecrets),
      "utf8",
    );
    await writeFile(
      path.join(verifyDirAbs, "verifier.stderr.log"),
      redactText(stderrText, params.extraSecrets),
      "utf8",
    );
    const report: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: params.sourceMode !== "real_cli",
      verifyId: params.verifyId,
      taskId: params.taskId,
      requirementVersion: params.candidate.requirementVersion,
      round: params.candidate.round,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      developerRunId: params.candidate.sourceRunId,
      nodeId: params.nodeId,
      attemptId: params.attemptId,
      startedAt,
      finishedAt,
      durationMs,
      ...partial,
      evidence: {
        reportPath: reportRelPath,
        stdoutPath: stdoutRelPath,
        stderrPath: stderrRelPath,
      },
    };
    const jsonText = `${JSON.stringify(report, null, 2)}\n`;
    await writeFile(path.join(verifyDirAbs, "report.json"), jsonText, "utf8");
    return {
      report,
      reportRelPath,
      reportSha256: sha256Text(jsonText),
    };
  };

  // 1. Load and tamper-verify sealed test plan and independent cases script
  const planAbs = resolveEvidencePath(params.evidenceBaseDir, params.testPlanRelPath);
  let planRaw: string;
  try {
    planRaw = await readFile(planAbs, "utf8");
  } catch {
    return writeAndReturn(
      {
        verificationPlanVersion: "unreadable",
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: "",
        casesSha256: "",
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: "Sealed test plan could not be read from disk; refusing to run verification.",
        sanitizedError: "Sealed test plan unreadable.",
      },
      "",
      "",
    );
  }
  const actualPlanSha = sha256Text(planRaw);
  if (actualPlanSha !== params.expectedPlanSha256) {
    return writeAndReturn(
      {
        verificationPlanVersion: "tampered",
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: "",
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: "Sealed test plan SHA-256 mismatch on disk; refusing to run verification.",
        sanitizedError: "Sealed test plan SHA-256 mismatch on disk.",
      },
      "",
      "",
    );
  }
  let parsedPlan: unknown;
  try {
    parsedPlan = JSON.parse(planRaw);
  } catch {
    return writeAndReturn(
      {
        verificationPlanVersion: "invalid-json",
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: "",
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: "Sealed test plan is not valid JSON; refusing to run verification.",
        sanitizedError: "Sealed test plan JSON parse failed.",
      },
      "",
      "",
    );
  }
  if (!isRecord(parsedPlan)) {
    return writeAndReturn(
      {
        verificationPlanVersion: "invalid-plan",
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: "",
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: "Sealed test plan must be a JSON object.",
        sanitizedError: "Sealed test plan is not an object.",
      },
      "",
      "",
    );
  }
  const planValidation = validateV02BSealedTestPlanContent(parsedPlan, {
    sourceMode: params.sourceMode,
    taskId: params.taskId,
    requirementVersion: params.candidate.requirementVersion,
    ...(params.expectedRequirementDigest !== undefined
      ? { requirementDigest: params.expectedRequirementDigest }
      : {}),
    ...(params.expectedBaselineRef !== undefined ? { baselineRef: params.expectedBaselineRef } : {}),
    ...(params.expectedPlanVersion !== undefined ? { expectedPlanVersion: params.expectedPlanVersion } : {}),
    ...(params.expectedCriteriaIds !== undefined ? { expectedCriteriaIds: params.expectedCriteriaIds } : {}),
  });
  if (!planValidation.ok || planValidation.plan === undefined) {
    const reason = planValidation.ok ? "Sealed test plan failed runtime validation." : planValidation.reason;
    return writeAndReturn(
      {
        verificationPlanVersion:
          typeof parsedPlan["verificationPlanVersion"] === "string"
            ? parsedPlan["verificationPlanVersion"]
            : "invalid-plan",
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: typeof parsedPlan["casesSha256"] === "string" ? parsedPlan["casesSha256"] : "",
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: reason,
        sanitizedError: reason,
      },
      "",
      "",
    );
  }
  const plan: V02BSealedTestPlan = planValidation.plan;
  const casesAbs = resolveEvidencePath(params.evidenceBaseDir, plan.casesScriptPath);
  let casesRaw: string;
  try {
    casesRaw = await readFile(casesAbs, "utf8");
  } catch {
    return writeAndReturn(
      {
        verificationPlanVersion: plan.verificationPlanVersion,
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: "",
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: "Independent test cases script could not be read from disk.",
        sanitizedError: "Independent test cases script unreadable.",
      },
      "",
      "",
    );
  }
  const actualCasesSha = sha256Text(casesRaw);
  if (actualCasesSha !== plan.casesSha256) {
    return writeAndReturn(
      {
        verificationPlanVersion: plan.verificationPlanVersion,
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: actualCasesSha,
        status: "failed",
        passed: false,
        failureCode: "candidate_evidence_mismatch",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: "Independent test cases script SHA-256 mismatch on disk; refusing to run verification.",
        sanitizedError: "Independent test cases script SHA-256 mismatch on disk.",
      },
      "",
      "",
    );
  }

  // 2. Create a fresh clean disposable copy and replay candidate's sealed diff
  const cleanFixture = await createDeliveryRecordsFixture(params.tempWorkspaceParent);
  try {
    const diffAbs = resolveEvidencePath(params.evidenceBaseDir, params.candidate.diffPath);
    const diffText = await readFile(diffAbs, "utf8");
    const actualDiffSha = sha256Text(diffText);
    if (actualDiffSha !== params.candidate.diffSha256) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "candidate_evidence_mismatch",
          cleanReplayVerified: false,
          protectedPathsUntouched: false,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode: null,
          signal: null,
          summary: "Candidate diff SHA-256 mismatch on disk before clean-copy replay.",
          sanitizedError: "Candidate diff SHA-256 mismatch on disk.",
        },
        "",
        "",
      );
    }

    const replay = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: cleanFixture.rootDir,
      patchText: diffText,
      trustedAllowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
      timeoutMs: params.timeoutMs ?? 15_000,
      ...(params.killGraceMs !== undefined ? { killGraceMs: params.killGraceMs } : {}),
      ...(params.confirmExitTimeoutMs !== undefined
        ? { confirmExitTimeoutMs: params.confirmExitTimeoutMs }
        : {}),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(params.extraSecrets !== undefined ? { extraSecrets: params.extraSecrets } : {}),
    });
    if (!replay.ok) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: replay.cancelled ? "cancelled" : replay.exitConfirmed ? "failed" : "blocked",
          passed: false,
          failureCode: replay.cancelled
            ? "cancelled"
            : replay.exitConfirmed
              ? "clean_replay_failed"
              : "exit_unconfirmed",
          cleanReplayVerified: false,
          protectedPathsUntouched: false,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: replay.exitConfirmed,
          exitCode: null,
          signal: null,
          summary: `Clean-copy patch replay failed: ${replay.reason}`,
          sanitizedError: replay.reason,
        },
        "",
        "",
      );
    }

    const replayedSnapshot = await captureWorkspaceSnapshot(cleanFixture.rootDir);
    const replayedSnapSha = computeWorkspaceSnapshotDigest(replayedSnapshot);
    if (replayedSnapSha !== params.candidate.snapshotSha256) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "candidate_evidence_mismatch",
          cleanReplayVerified: false,
          protectedPathsUntouched: false,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode: null,
          signal: null,
          summary: `Replayed clean workspace snapshot (${replayedSnapSha.slice(0, 12)}) does not match sealed candidate snapshot (${params.candidate.snapshotSha256.slice(0, 12)}).`,
          sanitizedError: "Replayed workspace snapshot mismatch.",
        },
        "",
        "",
      );
    }

    // Check protected file integrity (src/sender.mjs MUST match baseline SHA-256)
    const senderContent = replayedSnapshot.files.get(DELIVERY_FIXTURE_PROTECTED_FILE) ?? "";
    const protectedPathsUntouched =
      sha256Text(senderContent) === computeBaselineSenderSha256() &&
      replayedSnapshot.symlinkViolations.length === 0;
    if (!protectedPathsUntouched) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "out_of_bounds_modification",
          cleanReplayVerified: true,
          protectedPathsUntouched: false,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode: null,
          signal: null,
          summary: "Protected file src/sender.mjs was modified or symlink violation detected.",
          sanitizedError: "Protected file src/sender.mjs was modified.",
        },
        "",
        "",
      );
    }

    // 3. Execute sealed independent test script in isolated child process
    const external = plan.executionMode !== "mock";
    const args: string[] = external
      ? ["--permission", "--allow-fs-read=" + cleanFixture.rootDir, "--input-type=module", "-", "--workspace", cleanFixture.rootDir]
      : [casesAbs, "--workspace", cleanFixture.rootDir];
    if (params.simulateZeroTests === true) {
      args.push("--simulate-zero-tests");
    }
    if (params.simulateVerifierError === true) {
      args.push("--simulate-error");
    }
    const execRes = await executeProcess({
      executable: process.execPath,
      args,
      cwd: cleanFixture.rootDir,
      ...(external ? { env: {}, stdin: casesRaw } : {}),
      timeoutMs: params.timeoutMs ?? 15_000,
      ...(params.killGraceMs !== undefined ? { killGraceMs: params.killGraceMs } : {}),
      ...(params.confirmExitTimeoutMs !== undefined
        ? { confirmExitTimeoutMs: params.confirmExitTimeoutMs }
        : {}),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });

    const { exitConfirmed, cancelled, timedOut, exitCode, signal, spawnErrorCode } = execRes.summary;
    if (!exitConfirmed) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "blocked",
          passed: false,
          failureCode: "exit_unconfirmed",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: false,
          exitCode,
          signal,
          summary: "Programmatic verifier subprocess exit could not be confirmed.",
          sanitizedError: "Programmatic verifier exit unconfirmed.",
        },
        execRes.stdout,
        execRes.stderr,
      );
    }
    if (cancelled || params.signal?.aborted === true) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "cancelled",
          passed: false,
          failureCode: "cancelled",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode,
          signal,
          summary: "Programmatic verification was cancelled.",
          sanitizedError: "Programmatic verification cancelled.",
        },
        execRes.stdout,
        execRes.stderr,
      );
    }
    if (timedOut) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "timed_out",
          passed: false,
          failureCode: "timed_out",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode,
          signal,
          summary: "Programmatic verification timed out.",
          sanitizedError: "Programmatic verification timed out.",
        },
        execRes.stdout,
        execRes.stderr,
      );
    }
    if (spawnErrorCode !== null) {
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "verifier_error",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode,
          signal,
          summary: `Failed to spawn programmatic verifier (${spawnErrorCode}).`,
          sanitizedError: `Failed to spawn verifier (${spawnErrorCode}).`,
        },
        execRes.stdout,
        execRes.stderr,
      );
    }

    const parsed = parseVerifierOutput(execRes.stdout);
    if (parsed === null) {
      const errMsg = redactText(
        `Programmatic verifier returned malformed or non-JSON output (exitCode=${String(exitCode)}): ${execRes.stderr.trim() || "empty stderr"}`,
        params.extraSecrets,
      );
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "verifier_error",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode,
          signal,
          summary: errMsg,
          sanitizedError: errMsg,
        },
        execRes.stdout,
        execRes.stderr,
      );
    }

    if (parsed.totalTests === 0) {
      const msg = "Programmatic verification executed 0 assertions; zero exit code cannot mask zero tests.";
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "zero_tests",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          cases: [],
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode,
          signal,
          summary: msg,
          sanitizedError: msg,
        },
        execRes.stdout,
        execRes.stderr,
      );
    }

    const contractCheck = validateV02BCasesAgainstPlan(plan, {
      totalTests: parsed.totalTests,
      passedTests: parsed.passedTests,
      failedTests: parsed.failedTests,
      cases: parsed.cases,
      exitCode,
    });
    if (!contractCheck.ok) {
      const msg = `Independent test execution contradicts sealed expectedCases: ${contractCheck.reason}`;
      return await writeAndReturn(
        {
          verificationPlanVersion: plan.verificationPlanVersion,
          testPlanPath: params.testPlanRelPath,
          testPlanSha256: actualPlanSha,
          casesSha256: actualCasesSha,
          status: "failed",
          passed: false,
          failureCode: "candidate_evidence_mismatch",
          cleanReplayVerified: true,
          protectedPathsUntouched: true,
          totalTests: parsed.totalTests,
          passedTests: parsed.passedTests,
          failedTests: parsed.failedTests,
          cases: parsed.cases,
          minimalFailureHandoff: null,
          exitConfirmed: true,
          exitCode,
          signal,
          summary: msg,
          sanitizedError: msg,
        },
        execRes.stdout,
        execRes.stderr,
      );
    }

    const allPassed = parsed.failedTests === 0 && exitCode === 0;
    const failedCases = parsed.cases.filter((c) => !c.passed);
    const firstFailed = failedCases[0];
    const minimalFailureHandoff: V02BMinimalFailureHandoff | null = allPassed
      ? null
      : deriveV02BMinimalFailureHandoff(
          parsed.cases,
          params.candidate,
          plan.verificationPlanVersion,
          reportRelPath,
        );

    return await writeAndReturn(
      {
        verificationPlanVersion: plan.verificationPlanVersion,
        testPlanPath: params.testPlanRelPath,
        testPlanSha256: actualPlanSha,
        casesSha256: actualCasesSha,
        status: allPassed ? "passed" : "failed",
        passed: allPassed,
        failureCode: allPassed ? null : "assertion_failed",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        totalTests: parsed.totalTests,
        passedTests: parsed.passedTests,
        failedTests: parsed.failedTests,
        cases: parsed.cases,
        minimalFailureHandoff,
        exitConfirmed: true,
        exitCode,
        signal,
        summary: allPassed
          ? `Programmatic verification passed (${String(parsed.passedTests)}/${String(parsed.totalTests)}) on clean copy using plan ${plan.verificationPlanVersion}.`
          : `Programmatic verification failed (${String(parsed.passedTests)}/${String(parsed.totalTests)}, failed=[${failedCases.map((c) => c.criterionId).join(", ")}]): ${firstFailed?.message ?? "assertion failure"}`,
        sanitizedError: allPassed
          ? null
          : (firstFailed?.message ?? "One or more independent acceptance assertions failed."),
      },
      execRes.stdout,
      execRes.stderr,
    );
  } finally {
    await cleanupDeliveryRecordsFixture(cleanFixture.rootDir).catch(() => {});
  }
}
