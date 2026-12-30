import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { applyConstraintsToPathPolicy } from "../../workspace/pathPolicy.js";
import { toRelativeEvidencePath } from "../../security/redaction.js";
import type { RequirementVersionRecord } from "../../storage/stateTypes.js";
import type { V02BSealedTestPlan, V02BTestPlanExpectedCase } from "../../verification/planVerifier.js";
import type { V02CDecisionRecord } from "../../orchestration/fourRole/types.js";
import {
  sha256,
  createIsolatedBaselineWorkspace,
  cleanupIsolatedWorkspace,
  type V03CIsolatedProjectConfig,
} from "../../workspace/isolatedWorkspace.js";
import { resolveIsolatedPersistenceMode } from "./intent.js";
import { discoverDeliveryFilterEntry } from "./discovery.js";
import { buildIsolatedBrowserCasesScript } from "./browserCases.js";

export async function generateIsolatedPracticeTestPlan(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly taskId: string;
  readonly requirement: RequirementVersionRecord;
  readonly decisions?: readonly V02CDecisionRecord[];
  readonly evidenceBaseDir: string;
  readonly planDirName: string;
  readonly testerSessionId: string;
  readonly planRevision: number;
  readonly previousPlanVersion?: string;
  readonly changeReason: string;
  readonly tempWorkspaceParent: string;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly plan: V02BSealedTestPlan;
  readonly planRelPath: string;
  readonly planSha256: string;
  readonly casesRelPath: string;
}> {
  const resolvedPersistence = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
  if (resolvedPersistence.kind !== "resolved") {
    throw new Error(
      resolvedPersistence.kind === "unsupported"
        ? resolvedPersistence.reason
        : "Cannot seal isolated test plan without a frozen persistence decision (url_only or local_storage).",
    );
  }
  const persistence = resolvedPersistence.mode;
  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    throw new Error(appliedPolicy.constraintError);
  }
  const workspaceDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  let entryFile: string;
  try {
    const discovered = await discoverDeliveryFilterEntry(workspaceDir, params.config);
    if (discovered === null) {
      throw new Error(`No editable delivery-list UI entry found within effective allowedPaths for baseline ${params.config.headSha}.`);
    }
    entryFile = discovered.entryFile;
  } finally {
    await cleanupIsolatedWorkspace(workspaceDir, params.tempWorkspaceParent).catch(() => undefined);
  }
  const scriptContent = buildIsolatedBrowserCasesScript(entryFile, persistence);
  const casesSha256 = sha256(scriptContent);
  const casesRelPath = toRelativeEvidencePath(params.planDirName, "independent-cases.mjs");
  const planRelPath = toRelativeEvidencePath(params.planDirName, "plan.json");
  const planDirAbs = path.join(params.evidenceBaseDir, params.planDirName);
  await mkdir(planDirAbs, { recursive: true });
  await writeFile(path.join(planDirAbs, "independent-cases.mjs"), scriptContent, "utf8");
  const expectedCases: readonly V02BTestPlanExpectedCase[] = [
    {
      caseId: "TC-AC1-uncertain-only",
      criterionId: "AC-1",
      title: "Filter shows only unknown delivery records (excludes sent and failed)",
      expectedBehavior: "Toggling uncertain filter restricts visible rows to unknown IDs only.",
    },
    {
      caseId: persistence === "url_only"
        ? "TC-AC2-persist-url-refresh-and-new-context"
        : "TC-AC2-persist-local-storage-no-url-no-cross-context",
      criterionId: "AC-2",
      title: persistence === "url_only"
        ? "Refresh and shared URL in fresh browser context preserve uncertain filter"
        : "localStorage preserves filter on reload without writing URL or leaking to fresh context",
      expectedBehavior: persistence === "url_only"
        ? "Reload and isolated new browser context with copied URL keep filter checked and rows filtered."
        : "Reload in same context preserves filter without writing URL; fresh isolated context does not inherit filter.",
    },
    {
      caseId: "TC-AC3-clear-filter-and-refresh-shows-all",
      criterionId: "AC-3",
      title: "Clearing filter removes persisted state and reload shows all records",
      expectedBehavior: "Unchecking removes persisted filter state and reloading shows all 4 records without resurrection.",
    },
    {
      caseId: "TC-AC4-no-send-or-mutation-requests",
      criterionId: "AC-4",
      title: "Zero send, resend, manual-resolve, external, popup, worker-external, or WebSocket requests during filter lifecycle",
      expectedBehavior: "No POST/PUT/DELETE, send, resend, resolve, popup, WebSocket, or external network requests occur.",
    },
  ];
  const plan: V02BSealedTestPlan = {
    schemaVersion: "v02b-test-plan.1",
    simulated: true,
    executionMode: "mock",
    role: "tester",
    testerSessionId: params.testerSessionId,
    createdAt: new Date().toISOString(),
    taskId: params.taskId,
    requirementVersion: params.requirement.version,
    requirementDigest: params.requirement.requirementDigest ?? sha256(params.requirement.rawRequirement),
    baselineRef: params.config.headSha,
    verificationPlanVersion: `v03c-isolated-plan-r${String(params.requirement.version)}-rev${String(params.planRevision)}-${casesSha256.slice(0, 8)}`,
    allowedPaths: params.config.allowedPaths,
    protectedPaths: params.config.protectedPaths,
    casesScriptPath: casesRelPath,
    casesSha256,
    expectedCases,
    planRevision: params.planRevision,
    previousPlanVersion: params.previousPlanVersion ?? null,
    changeReason: params.changeReason,
    isolationProof: {
      readBusinessImplementation: false,
      modifiedBusinessCode: false,
      sharedDeveloperSession: false,
      inputSource: params.planRevision > 1 ? "review_evidence_and_frozen_requirement" : "frozen_requirement_and_baseline_only",
    },
  };
  const planJson = `${JSON.stringify(plan, null, 2)}\n`;
  await writeFile(path.join(planDirAbs, "plan.json"), planJson, "utf8");
  return {
    plan,
    planRelPath,
    planSha256: sha256(planJson),
    casesRelPath,
  };
}
