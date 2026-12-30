import { isRecord } from "../../src/types.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { DeliveryExecuteRequest, DeliveryPreviewView } from "../../shared/contracts/delivery.js";
import { localBareFingerprint } from "../../src/delivery/localBareRemote.js";
import { GitDeliverer, GitDeliveryError } from "../../src/delivery/index.js";
import { LocalMockNotificationAdapter } from "../../src/notifications/index.js";
import {
  matchesInitialProfileCriteria, parseSafeProfileCommand,
  validateProfileVerificationEvidenceContent, V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA,
  type ProjectProfileVerificationEvidence,
} from "../../src/verification/projectProfileVerifier.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore } from "../../src/config/roleConfigStore.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import { V02COrchestrator } from "../../src/orchestration/fourRole/orchestrator.js";
import { isV02CFourRoleReport } from "../../src/orchestration/fourRole/report.js";
import { resumeV02CFourRoleTask, runV02CFourRoleTask } from "../../src/orchestration/fourRole/runner.js";
import { type ProjectRecord, ProjectService, startWorkbenchServer, WorkbenchStore } from "../../src/workbench/server.js";
import { createEvidenceValidationContext, validateRegisteredEvidence } from "../../src/workbench/evidenceValidator.js";
import { WorkbenchReviewService } from "../../src/workbench/reviewService.js";
import { WorkbenchTaskService } from "../../src/workbench/taskService.js";
import {
  BALANCE_SENTINEL_CRITERIA, BALANCE_SENTINEL_EXPECTED_VERSION, buildBalanceSentinelRoleProvider,
  buildBalanceSentinelIndependentCasesScriptSource, buildBalanceSentinelRegressionScriptSource,
  buildPythonQuotaGuardRoleProvider, captureDirectoryManifest, captureGitRepoState,
  createBalanceSentinelIsolatedRepo, createDefaultFourRoleTemplate, createOfflineWorkbenchBinding,
  createProjectProfileTaskBinding, createPythonQuotaGuardRepo, listBareRemoteBranches,
  PYTHON_QUOTA_GUARD_CRITERIA, resolveBalanceSentinelSourceDir,
  verifyBalanceSentinelFixtureManifest,
} from "../helpers/v05cSecondRepoFixture.js";
import { launchBrowser } from "../helpers/browser.js";
import { validWorkbenchResponse } from "../../web/src/workbenchResponses.js";
import { git } from "../helpers/workbenchFixture.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");

interface HttpResult {
  readonly status: number;
  readonly json: Record<string, unknown>;
  readonly errorCode: string | null;
}

async function workbenchRequest(
  baseUrl: string,
  cookie: string,
  method: "GET" | "POST",
  urlPath: string,
  body?: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<HttpResult> {
  const headers: Record<string, string> = {
    Cookie: cookie,
    Origin: baseUrl,
    Connection: "close",
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(extraHeaders ?? {}),
  };
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  const errObj =
    typeof json["error"] === "object" && json["error"] !== null
      ? (json["error"] as Record<string, unknown>)
      : null;
  return {
    status: res.status,
    json,
    errorCode: typeof errObj?.["code"] === "string" ? errObj["code"] : null,
  };
}

async function bootstrapSession(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`);
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "Expected workbench session cookie");
  return setCookie.split(";")[0]!;
}

function buildExecuteRequestFromPreview(preview: DeliveryPreviewView): DeliveryExecuteRequest {
  return {
    humanConfirmed: true,
    expectedSnapshotDigest: preview.snapshotDigest,
    expectedRequirementVersion: preview.candidate.requirementVersion,
    expectedCandidateId: preview.candidate.candidateId ?? "",
    expectedCandidateDigest: preview.candidate.candidateDigest ?? "",
    expectedCandidateTreeSha: preview.candidate.candidateTreeSha ?? "",
    expectedEvidenceFingerprint: preview.candidate.evidenceFingerprint ?? "",
    expectedBaselineSha: preview.repository.baselineSha ?? "",
    expectedRemoteName: preview.repository.remoteName ?? "origin",
    expectedRemoteFingerprint: preview.repository.remoteFingerprint ?? "",
    targetBranch: preview.target.targetBranch,
    commitMessage: preview.commit.commitMessage,
  };
}

function openDeliverer(
  dbPath: string,
  evidenceBaseDir: string,
  allowedBareRemoteRoot: string,
  localProfileDrills: ReadonlyMap<string, string> = new Map(),
  testHooks?: ConstructorParameters<typeof GitDeliverer>[0]["policy"] extends infer P
    ? P extends { readonly testHooks?: infer H }
      ? H
      : never
    : never,
): { readonly deliverer: GitDeliverer; readonly reviewService: WorkbenchReviewService; readonly stateStore: SqliteStateStore; close(): void } {
  const stateStore = new SqliteStateStore({ dbPath });
  const wbStore = new WorkbenchStore(dbPath);
  const projectService = new ProjectService(wbStore);
  const roleStore = new RoleConfigStore(dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const proj = wbStore.get(id);
      return proj === null ? null : { id: proj.id, name: proj.name, hardLimits: proj.hardLimits };
    },
    listProjects: () => wbStore.list().map((p) => ({ id: p.id, name: p.name })),
  });
  const taskService = new WorkbenchTaskService({
    store: wbStore,
    roleConfigService,
    stateStore,
    stateDbPath: dbPath,
    evidenceBaseDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
  });
  const reviewService = new WorkbenchReviewService({ stateStore, taskService });
  const deliverer = new GitDeliverer({
    stateStore,
    evidenceBaseDir,
    getProject: (id) => {
      const proj = wbStore.get(id);
      return proj === null ? null : { id: proj.id, name: proj.name, rootPath: proj.git.rootPath };
    },
    getReviewBundle: (taskId) => reviewService.getReview(taskId),
    policy: {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot,
      localProfileDrills,
      ...(testHooks !== undefined ? { testHooks } : {}),
    },
  });
  return {
    deliverer,
    reviewService,
    stateStore,
    close() {
      roleStore.close();
      wbStore.close();
      stateStore.close();
    },
  };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Temporary evidence is deleted during teardown. Keep only case IDs, never raw project output.
async function failedSelftestCases(taskDir: string): Promise<string> {
  const root = path.join(taskDir, "verify");
  const ids = new Set<string>();
  for (const run of await readdir(root).catch(() => [])) {
    const output = await readFile(path.join(root, run, "verifier.stdout.log"), "utf8").catch(() => "");
    for (const match of output.matchAll(/^FAIL +([A-Z]\d{1,3}[a-z]?)\b/gm)) ids.add(match[1]!);
  }
  return ids.size ? " (selftest: " + [...ids].join(", ") + ")" : "";
}

async function readProfileEvidenceFromStore(
  dbPath: string,
  taskId: string,
): Promise<{
  readonly evidenceId: string;
  readonly filePath: string;
  readonly contentSha256: string;
  readonly parsed: ProjectProfileVerificationEvidence;
}> {
  const store = new SqliteStateStore({ dbPath });
  try {
    const task = store.getTask(taskId)!;
    const ev = store
      .listEvidences(taskId)
      .filter((item) => item.evidenceType === "profile_verification_evidence" && item.valid)
      .at(-1);
    assert.ok(ev, `Expected profile_verification_evidence for task ${taskId}`);
    const raw = await readFile(path.join(task.evidenceDir, ev.filePath), "utf8");
    return {
      evidenceId: ev.evidenceId,
      filePath: ev.filePath,
      contentSha256: ev.contentSha256,
      parsed: JSON.parse(raw) as ProjectProfileVerificationEvidence,
    };
  } finally {
    store.close();
  }
}

describe("V05-C second repository reuse, profile binding, integrity, and offline fixture verification", () => {
  it("checks initial bound criteria in order without applying R1 to later decisions", () => {
    const kind = "project_profile_offline_drill";
    const criteria = PYTHON_QUOTA_GUARD_CRITERIA;
    const snapshot = { fixtureKind: kind, v03b1: { fixture: { kind, acceptanceCriteria: criteria } } };
    assert.equal(matchesInitialProfileCriteria(snapshot, 1, structuredClone(criteria)), true);
    for (const changed of [
      criteria.slice(1), [...criteria].reverse(), [...criteria, criteria[0]!],
      [{ ...criteria[0]!, description: "替换内容" }, ...criteria.slice(1)],
      [{ ...criteria[0]!, verificationMethod: "跳过" }, ...criteria.slice(1)],
      [{ ...criteria[0]!, id: "AC-2" }, ...criteria.slice(1)],
    ]) {
      assert.equal(matchesInitialProfileCriteria(snapshot, 1, changed), false);
    }
    assert.equal(matchesInitialProfileCriteria(snapshot, 2, criteria.slice(1)), true);
  });

  it("Item 6: uses reproducible repo-local dsh-balance-sentinel@0.1.6 offline fixture, verifies manifest digests, and rejects tampering without silent skip", async () => {
    const prevOverride = process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"];
    delete process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"];
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-item6-"));
    try {
      const defaultDir = resolveBalanceSentinelSourceDir();
      assert.ok(
        defaultDir.endsWith(path.join("test", "fixtures", "dsh-balance-sentinel")),
        `Expected repo-local fixture dir, got: ${defaultDir}`,
      );
      assert.equal(defaultDir.includes(".dsh"), false, "Default fixture must not depend on private ~/.dsh installation");

      const manifest = await verifyBalanceSentinelFixtureManifest(defaultDir);
      assert.equal(manifest.name, "dsh-balance-sentinel");
      assert.equal(manifest.version, BALANCE_SENTINEL_EXPECTED_VERSION);
      assert.equal(manifest.fileCount, 19);
      assert.match(manifest.files["lib/balance.js"] ?? "", /^[0-9a-f]{64}$/);

      // Negative 6a: Version mismatch throws hard error
      const badVersionDir = path.join(tmpRoot, "bad-version");
      await cp(defaultDir, badVersionDir, { recursive: true });
      const manifestJson = JSON.parse(await readFile(path.join(badVersionDir, "manifest.json"), "utf8")) as Record<string, unknown>;
      manifestJson["version"] = "0.1.5";
      await writeFile(path.join(badVersionDir, "manifest.json"), JSON.stringify(manifestJson, null, 2), "utf8");
      await assert.rejects(() => verifyBalanceSentinelFixtureManifest(badVersionDir), /Unexpected fixture manifest version/);

      // Negative 6b: Single-byte file tampering throws SHA-256 mismatch error
      const tamperedFileDir = path.join(tmpRoot, "tampered-file");
      await cp(defaultDir, tamperedFileDir, { recursive: true });
      const origBalance = await readFile(path.join(tamperedFileDir, "lib", "balance.js"), "utf8");
      await writeFile(path.join(tamperedFileDir, "lib", "balance.js"), `${origBalance}\n`, "utf8");
      await assert.rejects(() => verifyBalanceSentinelFixtureManifest(tamperedFileDir), /Fixture SHA-256 mismatch for lib\/balance\.js/);

      // Negative 6c: Missing manifest throws hard error (never silently skips)
      const missingManifestDir = path.join(tmpRoot, "missing-manifest");
      await cp(defaultDir, missingManifestDir, { recursive: true });
      await unlink(path.join(missingManifestDir, "manifest.json"));
      await assert.rejects(() => verifyBalanceSentinelFixtureManifest(missingManifestDir), /manifest missing/);
    } finally {
      if (prevOverride !== undefined) process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"] = prevOverride;
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("Items 1, 4 & 5: runs project-profile verifier through generic runV02CFourRoleTask with honest offline mock stand-ins on Balance Sentinel (5 ACs) and Python 3 (3 ACs), asserting stepwise notifications and real delivery boundary", async () => {
    const sentinel = await createBalanceSentinelIsolatedRepo({ withDirtyUserRepo: true });
    const pyRepo = await createPythonQuotaGuardRepo({ withDirtyUserRepo: true });
    const workRoot = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-item145-"));
    const dbPath = path.join(workRoot, "workbench.sqlite");
    const evidenceBaseDir = path.join(workRoot, "tasks");
    await mkdir(evidenceBaseDir, { recursive: true });

    const sentinelStateBefore = captureGitRepoState(sentinel.repoDir);
    const pyStateBefore = captureGitRepoState(pyRepo.repoDir);

    try {
      // Register both projects in the same workbench SQLite DB
      const wbStore = new WorkbenchStore(dbPath);
      const projectService = new ProjectService(wbStore);
      const roleStore = new RoleConfigStore(dbPath);
      const roleConfigService = new RoleConfigService(roleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const proj = wbStore.get(id);
          return proj === null ? null : { id: proj.id, name: proj.name, hardLimits: proj.hardLimits };
        },
        listProjects: () => wbStore.list().map((p) => ({ id: p.id, name: p.name })),
      });
      let sentinelProject;
      let pyProject;
      try {
        const inspectedBs = await projectService.inspect(sentinel.repoDir);
        assert.deepEqual(inspectedBs.environment.techStack, ["nodejs"]);
        assert.equal(inspectedBs.environment.manifestPath, "package.json");

        const inspectedPy = await projectService.inspect(pyRepo.repoDir);
        assert.deepEqual(inspectedPy.environment.techStack, ["python"]);
        assert.equal(inspectedPy.environment.manifestPath, "pyproject.toml");

        sentinelProject = await projectService.create({
          path: sentinel.repoDir,
          name: "余额哨兵离线演练项目",
          commands: { typecheck: null, build: null, test: "node scripts/selftest.mjs" },
          allowedPaths: ["lib/**", "scripts/**"],
          forbiddenPaths: [".git/**", "package.json", "index.js", "client.js"],
          hardLimits: { protectedPaths: ["package.json", "index.js"] },
        });
        pyProject = await projectService.create({
          path: pyRepo.repoDir,
          name: "Python 额度守卫离线演练项目",
          commands: {
            typecheck: null,
            build: "python3 -B -m py_compile quota_guard/guard.py tests/test_guard.py",
            test: "python3 -B -m unittest discover -s tests -p test_*.py",
          },
          allowedPaths: ["quota_guard/**", "tests/**"],
          forbiddenPaths: [".git/**", "pyproject.toml"],
          hardLimits: { protectedPaths: ["pyproject.toml"] },
        });
        const tpl = createDefaultFourRoleTemplate(roleConfigService, "OfflineDrill");
        roleConfigService.saveProjectBinding(sentinelProject.id, {
          ...tpl,
          roleOverrides: { reviewer: { timeoutMs: 90_000 } },
        });
        roleConfigService.saveProjectBinding(pyProject.id, tpl);
        assert.equal(roleConfigService.resolve({ projectId: sentinelProject.id }).roles.reviewer.config.timeoutMs, 90_000);
        assert.equal(roleConfigService.resolve({ projectId: pyProject.id }).roles.reviewer.config.timeoutMs, 120_000);
      } finally {
        roleStore.close();
        wbStore.close();
      }

      // --- Negative 1a: Offline projectProfileRun MUST reject forged realDelivery=true / supervised_delivery ---
      const forgedBinding = {
        v03b1: {
          executionMode: "supervised_delivery",
          authorization: { realDelivery: true, realExecution: true, offlineFixtureExecution: false },
        },
      };
      const forgedRes = await runV02CFourRoleTask({
        taskId: "task-v05c-forged-auth",
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, "task-v05c-forged-auth"),
        requirement: "Attempt to forge real delivery authorization",
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(sentinelProject, sentinel.baselineSha),
          roleProvider: buildBalanceSentinelRoleProvider(),
          workbenchBinding: forgedBinding,
        },
      });
      assert.equal(forgedRes.report, null);
      assert.equal(forgedRes.detail, null);
      const probeStore = new SqliteStateStore({ dbPath });
      try {
        assert.equal(probeStore.getTask("task-v05c-forged-auth"), null, "Forged delivery auth must be blocked before task creation");
      } finally {
        probeStore.close();
      }

      // --- Positive 1 & 4: Balance Sentinel (5 ACs) through generic runV02CFourRoleTask ---
      const keyHash = sha256Text("v05c-offline-sentinel-01");
      const bsTaskId = "task-v03b1-" + keyHash.slice(0, 24);
      const bsWorkbenchBinding = await createOfflineWorkbenchBinding({
        keyHash,
        dbPath,
        projectId: sentinelProject.id,
        baselineSha: sentinel.baselineSha,
        taskId: bsTaskId,
        title: "余额哨兵查询失败与重启恢复离线演练",
        requirement: "为余额哨兵补充查询失败与重启恢复离线回归脚本，逐步验证 30->10->8->2->失败->重启->失败->30->30 通知序列。",
        acceptanceCriteria: BALANCE_SENTINEL_CRITERIA,
      });
      const bsRun = await runV02CFourRoleTask({
        taskId: bsTaskId,
        workspaceKey: "v03b1-offline-" + bsTaskId,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, bsTaskId),
        timeoutMs: 60_000,
        requirement: "为余额哨兵补充查询失败与重启恢复离线回归脚本，逐步验证 30->10->8->2->失败->重启->失败->30->30 通知序列。",
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(sentinelProject, sentinel.baselineSha),
          roleProvider: buildBalanceSentinelRoleProvider(),
          workbenchBinding: bsWorkbenchBinding,
          commandTimeoutMs: 60_000,
          casesTimeoutMs: 60_000,
        },
      });
      assert.ok(bsRun.report, "Expected V02CFourRoleReport for Balance Sentinel");
      if (bsRun.report.status !== "passed") {
        assert.fail(bsRun.report.orchestratorDecision + await failedSelftestCases(path.join(evidenceBaseDir, bsTaskId)));
      }
      assert.equal(bsRun.report.simulated, true, "Offline stand-ins must remain honestly simulated=true");
      assert.equal(bsRun.report.executionMode, "mock", "Offline stand-ins must report executionMode=mock");
      assert.equal(bsRun.report.verifierIsAgent, false);
      assert.equal(bsRun.report.criteriaResults.length, 5);
      assert.equal(
        isV02CFourRoleReport(bsRun.report, { expectedCriteriaIds: BALANCE_SENTINEL_CRITERIA.map((c) => c.id) }),
        true,
      );
      assert.equal(bsRun.report.participants, undefined, "Offline mock stand-ins must not emit real_cli participant records");
      const bsAttemptsStore = new SqliteStateStore({ dbPath });
      try {
        const roleAttempts = bsAttemptsStore
          .listAttempts(bsTaskId)
          .filter((a) => a.executionMode !== "programmatic");
        assert.ok(roleAttempts.length >= 4, "Expected four offline role attempts");
        for (const attempt of roleAttempts) {
          assert.equal(attempt.executionMode, "mock");
          assert.equal(attempt.executorKind, "mock");
          assert.equal(attempt.verifiedUpstreamModel, null);
        }
      } finally {
        bsAttemptsStore.close();
      }

      // Inspect persisted profile_verification_evidence and stepwise notification telemetry (Item 4)
      const bsProfileEv = await readProfileEvidenceFromStore(dbPath, bsTaskId);
      assert.equal(bsProfileEv.parsed.schemaVersion, V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA);
      assert.equal(bsProfileEv.parsed.passed, true);
      assert.equal(bsProfileEv.parsed.baselineSha, sentinel.baselineSha);
      assert.equal(bsProfileEv.parsed.postCommandMutationDetected, false);
      assert.match(bsProfileEv.parsed.verifiedCandidateTreeSha ?? "", /^[0-9a-f]{40}$/);
      assert.equal(bsProfileEv.parsed.profileCommands.length, 1);
      assert.equal(bsProfileEv.parsed.profileCommands[0]?.slot, "test");
      assert.equal(bsProfileEv.parsed.profileCommands[0]?.passed, true);

      const telemetry = bsProfileEv.parsed.telemetry as {
        readonly sequences?: {
          readonly ac1?: {
            readonly trace?: ReadonlyArray<{
              readonly step: string;
              readonly level: string;
              readonly ok: boolean | null;
              readonly deliveredKind: string | null;
              readonly newCount: number;
              readonly sentCount: number;
            }>;
            readonly kindsOrder?: readonly string[];
          };
          readonly ac2?: { readonly kindsOrder?: readonly string[]; readonly sentCount?: number };
        };
        readonly notifications?: ReadonlyArray<{ readonly step: string; readonly kind: string; readonly title: string; readonly text: string }>;
      };
      assert.ok(telemetry?.sequences?.ac1?.trace);
      assert.deepEqual(
        telemetry.sequences.ac1.trace.map((s) => [s.step, s.level, s.ok, s.deliveredKind, s.newCount, s.sentCount]),
        [
          ["30", "normal", true, null, 0, 0],
          ["10", "warn", true, "warn", 1, 1],
          ["8", "warn", true, null, 0, 1],
          ["2", "critical", true, "critical", 1, 2],
          ["fail-1", "critical", false, null, 0, 2],
          ["fail-2-post-restart", "critical", false, null, 0, 2],
          ["30-recover", "normal", true, "recovered", 1, 3],
          ["30-repeat", "normal", true, null, 0, 3],
        ],
      );
      assert.deepEqual(telemetry.sequences.ac1.kindsOrder, ["warn", "critical", "recovered"]);
      assert.equal(telemetry.notifications?.length, 3);
      assert.equal(telemetry.notifications?.[0]?.title, "余额哨兵 · DeepSeek 余额预警：¥10.00，低于 ¥20.00");
      assert.match(telemetry.notifications?.[0]?.text ?? "", /当前余额：¥10\.00/);
      assert.equal(telemetry.notifications?.[1]?.title, "余额哨兵 · DeepSeek 余额告急：¥2.00，低于 ¥5.00");
      assert.match(telemetry.notifications?.[1]?.text ?? "", /当前余额：¥2\.00/);
      assert.equal(telemetry.notifications?.[2]?.title, "余额哨兵 · DeepSeek 余额已恢复：¥30.00");
      assert.match(telemetry.notifications?.[2]?.text ?? "", /高于预警阈值 ¥20\.00/);
      assert.deepEqual(telemetry.sequences.ac2?.kindsOrder, ["warn", "recovered"]);
      assert.equal(telemetry.sequences.ac2?.sentCount, 2);

      // Confirm real delivery boundary: offline stand-in drill NEVER gets realDeliveryAuthorized
      const deliverHandle = openDeliverer(dbPath, evidenceBaseDir, sentinel.rootDir);
      try {
        const review = await deliverHandle.reviewService.getReview(bsTaskId);
        assert.equal(review.evidenceIntegrity.invalid, 0, JSON.stringify(review.evidenceIntegrity.diagnostics));
        assert.equal(review.deliverySummary.realDeliveryAuthorized, false);
        const preview = await deliverHandle.deliverer.preview(bsTaskId);
        assert.equal(preview.realDeliveryAuthorized, false);
        assert.equal(preview.canDeliver, false);
        assert.ok(preview.blockers.some((b) => b.code === "offline_drill_delivery_forbidden"));
        await assert.rejects(
          () => deliverHandle.deliverer.execute(bsTaskId, "idem-offline-blocked", buildExecuteRequestFromPreview(preview)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 403 && err.code === "offline_drill_delivery_forbidden",
        );
      } finally {
        deliverHandle.close();
      }

      // --- Positive 1 & 5: Python 3 quota-guard (3 ACs) through exact same generic runV02CFourRoleTask ---
      const pyTaskId = "task-v05c-offline-python-01";
      const pythonProvider = buildPythonQuotaGuardRoleProvider();
      const pyRun = await runV02CFourRoleTask({
        taskId: pyTaskId,
        workspaceKey: `v05c-drill:${pyTaskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, pyTaskId),
        requirement: "修复 quota_guard 在 remaining=None 查询失败时误报恢复的缺陷并补充 unittest。",
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(pyProject, pyRepo.baselineSha),
          roleProvider: {
            ...pythonProvider,
            async develop(ctx) {
              // A JS provider can mutate its input despite TS readonly annotations.
              Object.assign(ctx.binding.commands, { build: null, test: null });
              Object.assign(ctx.binding, { allowedPaths: [], constraints: "invalid" });
              await pythonProvider.develop(ctx);
            },
          },
        },
      });
      assert.ok(pyRun.report);
      assert.equal(pyRun.report.status, "passed", pyRun.report.orchestratorDecision);
      assert.equal(pyRun.report.simulated, true);
      assert.equal(pyRun.report.executionMode, "mock");
      assert.equal(pyRun.report.criteriaResults.length, 3);
      assert.equal(
        isV02CFourRoleReport(pyRun.report, { expectedCriteriaIds: PYTHON_QUOTA_GUARD_CRITERIA.map((c) => c.id) }),
        true,
      );
      const pyProfileEv = await readProfileEvidenceFromStore(dbPath, pyTaskId);
      assert.equal(pyProfileEv.parsed.passed, true);
      assert.equal(pyProfileEv.parsed.profileCommands.length, 2);
      assert.deepEqual(pyProfileEv.parsed.profileCommands.map((c) => [c.slot, c.passed]), [["build", true], ["test", true]]);

      // Exercise the JS boundary, including unavailable providers after restart.
      const withoutReview = { ...pythonProvider };
      Reflect.deleteProperty(withoutReview, "review");
      const missingReviewer = {
        stateDbPath: dbPath,
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(pyProject, pyRepo.baselineSha),
          roleProvider: withoutReview,
        },
      };
      const rejected = await runV02CFourRoleTask({
        ...missingReviewer, taskId: "task-v05c-no-review", requirement: "缺少审阅角色",
        evidenceBaseDir: path.join(evidenceBaseDir, "task-v05c-no-review"),
      });
      assert.equal(rejected.detail, null);
      assert.equal(rejected.report, null);
      const resumed = await resumeV02CFourRoleTask({
        ...missingReviewer, taskId: pyTaskId, evidenceBaseDir: path.join(evidenceBaseDir, pyTaskId),
      });
      assert.equal(resumed.report?.status, "blocked");
      assert.equal(resumed.report?.deliveryEligible, false);
      const invalidReviewer = { ...pythonProvider };
      Reflect.set(invalidReviewer, "review", () => null);
      const invalid = await runV02CFourRoleTask({
        ...missingReviewer, taskId: "task-v05c-invalid-review", requirement: "缺少有效审阅结论",
        evidenceBaseDir: path.join(evidenceBaseDir, "task-v05c-invalid-review"),
        projectProfileRun: {
          ...missingReviewer.projectProfileRun,
          roleProvider: invalidReviewer,
        },
      });
      assert.notEqual(invalid.report?.status, "passed");
      assert.notEqual(invalid.report?.deliveryEligible, true);

      // --- Negative 4: Counterexample where warn-state query failure falsely emits recovered notification ---
      const buggyTaskId = "task-v05c-warn-false-recovery-01";
      const buggyBinding = createProjectProfileTaskBinding(
        {
          ...sentinelProject,
          commands: { typecheck: null, build: null, test: "node scripts/verify-dedup.mjs" },
        },
        sentinel.baselineSha,
      );
      const buggyRun = await runV02CFourRoleTask({
        taskId: buggyTaskId,
        workspaceKey: `v05c-drill:${buggyTaskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, buggyTaskId),
        timeoutMs: 60_000,
        limits: { maxReworkRounds: 1, maxStageMs: 90_000, maxTaskMs: 180_000 },
        requirement: "反例演练：预警状态查询失败误发恢复通知必须被独立验证器拦截。",
        projectProfileRun: {
          binding: buggyBinding,
          roleProvider: buildBalanceSentinelRoleProvider({ buggyWarnRecoveryOnFail: true }),
          commandTimeoutMs: 60_000,
          casesTimeoutMs: 60_000,
        },
      });
      assert.ok(buggyRun.report);
      assert.notEqual(buggyRun.report.status, "passed");
      assert.equal(buggyRun.report.deliveryEligible, false);
      const buggyStore = new SqliteStateStore({ dbPath });
      try {
        const verEv = buggyStore
          .listEvidences(buggyTaskId)
          .filter((e) => e.evidenceType === "verification_report")
          .at(-1);
        assert.ok(verEv, "Expected verification report for buggy warn-recovery run");
        const verJson = JSON.parse(
          await readFile(path.join(evidenceBaseDir, buggyTaskId, verEv.filePath), "utf8"),
        ) as { passed: boolean; cases: Array<{ caseId: string; passed: boolean; message: string | null }> };
        assert.equal(verJson.passed, false);
        const ac2Case = verJson.cases.find((c) => c.caseId === "case-ac2-warn-query-failure-no-false-recovery");
        assert.ok(ac2Case);
        assert.equal(ac2Case.passed, false);
        assert.match(ac2Case.message ?? "", /warn query failure emitted false transition\/notification/);
      } finally {
        buggyStore.close();
      }

      // Original repos and fixture source directory remain 100% untouched
      assert.deepEqual(captureGitRepoState(sentinel.repoDir), sentinelStateBefore);
      assert.deepEqual(captureGitRepoState(pyRepo.repoDir), pyStateBefore);
      assert.deepEqual(await captureDirectoryManifest(sentinel.sourceDir!), sentinel.sourceManifestBefore);
    } finally {
      await rm(workRoot, { recursive: true, force: true });
      await sentinel.cleanup();
      await pyRepo.cleanup();
    }
  });

  it("Item 2: binds profile_verification_evidence, verifiedCandidateTreeSha, and baselineSha into authorization and GitDeliverer, blocking missing, tampered, tree-mismatch, baseline-mismatch, and mid-delivery tampering", async (t) => {
    const workRoot = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-item2-"));
    const sentinel = await createBalanceSentinelIsolatedRepo({ withDirtyUserRepo: true, parentDir: workRoot });
    const pyRepo = await createPythonQuotaGuardRepo({ withDirtyUserRepo: true, parentDir: workRoot });
    const dbPath = path.join(workRoot, "workbench.sqlite");
    const evidenceBaseDir = path.join(workRoot, "tasks");
    await mkdir(evidenceBaseDir, { recursive: true });

    const sentinelBefore = captureGitRepoState(sentinel.repoDir);
    const pyBefore = captureGitRepoState(pyRepo.repoDir);
    let closeServer: (() => Promise<void>) | null = null;
    let cloneDir: string | null = null;

    try {
      const wbStore = new WorkbenchStore(dbPath);
      const projectService = new ProjectService(wbStore);
      const roleStore = new RoleConfigStore(dbPath);
      const roleConfigService = new RoleConfigService(roleStore, {
        getProject: (id): ProjectConfigurationContext | null => {
          const proj = wbStore.get(id);
          return proj === null ? null : { id: proj.id, name: proj.name, hardLimits: proj.hardLimits };
        },
        listProjects: () => wbStore.list().map((p) => ({ id: p.id, name: p.name })),
      });
      let bsProj: ProjectRecord;
      let pyProj: ProjectRecord;
      try {
        bsProj = await projectService.create({
          path: sentinel.repoDir,
          name: "余额哨兵交付门禁项目",
          commands: { typecheck: null, build: null, test: "node scripts/selftest.mjs" },
          allowedPaths: ["lib/**", "scripts/**"],
          forbiddenPaths: [".git/**", "package.json", "index.js"],
          hardLimits: { protectedPaths: ["package.json", "index.js"] },
        });
        pyProj = await projectService.create({
          path: pyRepo.repoDir,
          name: "Python 交付门禁项目",
          commands: {
            typecheck: null,
            build: "python3 -B -m py_compile quota_guard/guard.py tests/test_guard.py",
            test: "python3 -B -m unittest discover -s tests -p test_*.py",
          },
          allowedPaths: ["quota_guard/**", "tests/**"],
          forbiddenPaths: [".git/**", "pyproject.toml"],
          hardLimits: { protectedPaths: ["pyproject.toml"] },
        });
        const tpl = createDefaultFourRoleTemplate(roleConfigService, "DeliveryGate");
        roleConfigService.saveProjectBinding(bsProj.id, tpl);
        roleConfigService.saveProjectBinding(pyProj.id, tpl);
      } finally {
        roleStore.close();
        wbStore.close();
      }

      const localProfileDrills = new Map<string, string>();
      const runBoundTask = async (
        suffix: string,
        project: typeof pyProj,
        repo: typeof pyRepo,
        provider: ReturnType<typeof buildPythonQuotaGuardRoleProvider>,
        acceptanceCriteria: typeof PYTHON_QUOTA_GUARD_CRITERIA,
        requirement: string,
      ) => {
        const keyHash = sha256Text(suffix);
        const taskId = "task-v03b1-" + keyHash.slice(0, 24);
        const taskEvidenceDir = path.join(evidenceBaseDir, taskId);
        const workbenchBinding = await createOfflineWorkbenchBinding({
          dbPath, projectId: project.id, baselineSha: repo.baselineSha, taskId, keyHash,
          title: requirement, requirement, acceptanceCriteria,
        });
        const result = await runV02CFourRoleTask({
          taskId, workspaceKey: "v03b1-offline-" + taskId, stateDbPath: dbPath,
          evidenceBaseDir: taskEvidenceDir, timeoutMs: 120_000, requirement,
          projectProfileRun: {
            binding: createProjectProfileTaskBinding(project, repo.baselineSha),
            roleProvider: provider, workbenchBinding,
          },
        });
        return { result, taskId, taskEvidenceDir };
      };
      const runDrill = async (...args: Parameters<typeof runBoundTask>) => {
        const [, project, repo, , , requirement] = args;
        const { result, taskId, taskEvidenceDir } = await runBoundTask(...args);
        if (result.report?.status !== "passed") {
          assert.fail((result.report?.orchestratorDecision ?? "Missing report") + await failedSelftestCases(taskEvidenceDir));
        }
        assert.equal(result.report.simulated, true);
        assert.equal(result.report.executionMode, "mock");
        const evidence = await readProfileEvidenceFromStore(dbPath, taskId);
        assert.equal(result.report.finalCandidateId, evidence.parsed.candidateId);
        const fingerprint = localBareFingerprint(repo.bareRemoteDir);
        assert.ok(fingerprint);
        localProfileDrills.set(taskId, fingerprint);
        return {
          taskId, taskEvidenceDir, requirement, candidateId: evidence.parsed.candidateId,
          criteria: result.report.criteriaResults, reviewStatus: result.report.status,
          evidenceDigest: evidence.contentSha256, profile: createProjectProfileTaskBinding(project, repo.baselineSha),
          profileEvidenceAbsPath: path.join(taskEvidenceDir, evidence.filePath),
          verificationResult: evidence.parsed,
        };
      };
      const pythonDrill = (suffix: string) => runDrill(
        suffix, pyProj, pyRepo, buildPythonQuotaGuardRoleProvider(),
        PYTHON_QUOTA_GUARD_CRITERIA, "修复额度查询失败误发恢复通知并补齐测试",
      );
      await t.test("rejects omitted R1 criteria before development and incomplete Python test runs before delivery", async () => {
        const base = buildPythonQuotaGuardRoleProvider();
        let started = false;
        const omitted = await runBoundTask("omitted-ac", pyProj, pyRepo, {
          ...base, develop: () => { started = true; },
        }, [...PYTHON_QUOTA_GUARD_CRITERIA, { id: "AC-4", description: "补充非数值输入测试" }], "验证初版绑定清单");
        assert.equal(started, false);
        assert.notEqual(omitted.result.report?.status, "passed");
        assert.notEqual(omitted.result.report?.deliveryEligible, true);

        for (const kind of ["skipped", "missing", "empty"]) {
          const failed = await runBoundTask("suite-" + kind, pyProj, pyRepo, {
            ...base,
            develop: async (ctx) => {
              await base.develop(ctx);
              for (const name of ["test_guard.py", "test_query_failure.py"]) {
                if (kind === "missing" && name === "test_guard.py") continue;
                const file = path.join(ctx.workspaceDir, "tests", name);
                const source = await readFile(file, "utf8");
                await writeFile(file, kind === "skipped"
                  ? source.replace(/^class /gm, '@unittest.skip("pending")\nclass ') : "# no cases\n");
              }
            },
          }, PYTHON_QUOTA_GUARD_CRITERIA, "缺少必测项不得交付");
          assert.ok(failed.result.report);
          assert.notEqual(failed.result.report.status, "passed");
          assert.equal(failed.result.report.deliveryEligible, false);
          const proof = await readProfileEvidenceFromStore(dbPath, failed.taskId);
          assert.equal(proof.parsed.passed, false);
          if (kind !== "empty") assert.equal(proof.parsed.profileCommands.at(-1)?.exitCode, 0);
          const host = openDeliverer(dbPath, evidenceBaseDir, workRoot,
            new Map([[failed.taskId, localBareFingerprint(pyRepo.bareRemoteDir)!]]));
          try {
            assert.equal((await host.deliverer.preview(failed.taskId)).canDeliver, false);
          } finally { host.close(); }
        }
        assert.equal(listBareRemoteBranches(pyRepo.bareRemoteDir).size, 1);
      });

      const bsSeed = await runDrill(
        "bs-happy", bsProj, sentinel, buildBalanceSentinelRoleProvider(),
        BALANCE_SENTINEL_CRITERIA, "补齐余额哨兵查询失败与重启恢复回归",
      );
      const pySeed = await pythonDrill("py-happy");
      const defaultHost = openDeliverer(dbPath, evidenceBaseDir, workRoot);
      try {
        const summary = await defaultHost.reviewService.getReview(bsSeed.taskId);
        assert.equal(summary.task.bindingIntegrity, "valid");
        assert.equal(summary.deliverySummary.fixtureDeliveryEligible, true, JSON.stringify(summary.header.activeBlockers));
        assert.equal(summary.deliverySummary.realDeliveryAuthorized, false);
        const blocked = await defaultHost.deliverer.preview(bsSeed.taskId);
        assert.equal(blocked.canDeliver, false);
        assert.ok(blocked.blockers.some(b => b.code === "offline_drill_delivery_forbidden"));
      } finally {
        defaultHost.close();
      }

      const server = await startWorkbenchServer({
        host: "127.0.0.1",
        port: 0,
        dbPath,
        evidenceBaseDir,
        webDistDir: WEB_DIST_DIR,
        quiet: true,
        notifications: { adapter: new LocalMockNotificationAdapter({ recordHistory: false }) },
        delivery: { mode: "local_bare_test_remote", allowedBareRemoteRoot: workRoot, localProfileDrills },
      });
      closeServer = () => server.close();
      const cookie = await bootstrapSession(server.url);

      await t.test("validates profile detail, review evidence and local-only delivery at desktop and mobile widths", async (ctx) => {
        const url = "/api/tasks/" + pySeed.taskId;
        for (const endpoint of [url, url + "/review", url + "/delivery"]) {
          const res = await workbenchRequest(server.url, cookie, "GET", endpoint);
          assert.equal(res.status, 200);
          assert.equal(validWorkbenchResponse(endpoint, "GET", res.json), true, endpoint);
        }
        const handle = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills);
        try {
          const review = await handle.reviewService.getReview(pySeed.taskId);
          const auth = review.candidates.find(c => c.isCurrentFinal)!.threeWayGate.orchestratorAuthorization;
          assert.ok(auth.profileEvidenceId);
          assert.ok(auth.matchedEvidenceIds.includes(auth.profileEvidenceId));
          const missing = JSON.parse(JSON.stringify({ review }, (key, val: unknown) =>
            key === "profileEvidenceId" ? undefined : val));
          assert.equal(validWorkbenchResponse(url + "/review", "GET", missing), false);
          const delivery = await handle.deliverer.preview(pySeed.taskId);
          assert.equal(delivery.canDeliver, true);
          assert.equal(delivery.localProfileDrill, true);
          for (const change of [{ localProfileDrill: undefined }, { policyMode: "authorized_remote" },
            { realDeliveryAuthorized: true }, { repository: { ...delivery.repository, remoteKind: "network" } }]) {
            assert.equal(validWorkbenchResponse(url + "/delivery", "GET", { delivery: { ...delivery, ...change } }), false);
          }
        } finally { handle.close(); }

        const browser = await launchBrowser(ctx);
        if (!browser) return;
        try {
          for (const width of [1440, 390]) {
            const page = await browser.newPage({ viewport: { width, height: 900 } });
            const errors: string[] = [];
            page.on("pageerror", error => errors.push(error.message));
            page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
            await page.goto(server.url + "/?task=" + pySeed.taskId);
            await page.getByRole("tab", { name: "交付摘要与提交建议" }).click();
            await page.getByTestId("delivery-repo-card").waitFor({ state: "visible" });
            await page.getByTestId("review-delivery-summary").waitFor({ state: "visible" });
            assert.equal(await page.getByTestId("profile-drill-readonly").isVisible(), true);
            assert.equal(await page.getByTestId("delivery-execute-btn").count(), 0);
            assert.match(await page.getByTestId("delivery-auth-chip").innerText(), /未授权真实交付/);
            assert.doesNotMatch(await page.locator("body").innerText(), /响应不完整/);
            assert.deepEqual(errors, []);
            await page.close();
          }
        } finally { await browser.close(); }
        assert.equal(listBareRemoteBranches(pyRepo.bareRemoteDir).size, 1);
      });

      const prevBsRes = await workbenchRequest(server.url, cookie, "POST", `/api/tasks/${bsSeed.taskId}/delivery/preview`, {});
      assert.equal(prevBsRes.status, 200);
      const prevBs = prevBsRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(prevBs.sideEffectsPerformed, false);
      assert.equal(prevBs.realDeliveryAuthorized, false);
      assert.equal(prevBs.candidate.candidateId, bsSeed.candidateId);
      assert.equal(prevBs.candidate.candidateDigest, bsSeed.verificationResult.candidateDigest);
      assert.equal(prevBs.canDeliver, true, JSON.stringify(prevBs));
      assert.equal(prevBs.candidate.candidateTreeSha, bsSeed.verificationResult.verifiedCandidateTreeSha);

      const confirmPath = "/api/tasks/" + bsSeed.taskId + "/delivery/execute";
      const confirmation = buildExecuteRequestFromPreview(prevBs);
      const denied = await workbenchRequest(server.url, cookie, "POST", confirmPath,
        { ...confirmation, humanConfirmed: false }, { "Idempotency-Key": "v05c-refused" });
      assert.equal(denied.status, 400);
      assert.equal(listBareRemoteBranches(sentinel.bareRemoteDir).size, 1);
      const execBsRes = await workbenchRequest(
        server.url,
        cookie,
        "POST",
        `/api/tasks/${bsSeed.taskId}/delivery/execute`,
        buildExecuteRequestFromPreview(prevBs),
        { "Idempotency-Key": "v05c-bs-idem-1" },
      );
      assert.equal(execBsRes.status, 200, JSON.stringify(execBsRes.json));
      const deliveredBs = execBsRes.json["delivery"] as Record<string, unknown>;
      assert.equal(deliveredBs["status"], "pushed");
      const bsCommitSha = String(deliveredBs["commitSha"]);
      const bsBranch = String(deliveredBs["targetBranch"]);
      const replay = await workbenchRequest(server.url, cookie, "POST", confirmPath,
        confirmation, { "Idempotency-Key": "v05c-bs-idem-1" });
      assert.equal(replay.status, 200);
      assert.equal((replay.json["delivery"] as Record<string, unknown>)["commitSha"], bsCommitSha);
      assert.equal(listBareRemoteBranches(sentinel.bareRemoteDir).get("refs/heads/" + bsBranch), bsCommitSha);
      assert.equal(listBareRemoteBranches(sentinel.bareRemoteDir).size, 2);
      assert.equal(git(sentinel.bareRemoteDir, "rev-parse", `${bsCommitSha}^{tree}`), bsSeed.verificationResult.verifiedCandidateTreeSha);
      assert.equal(git(sentinel.bareRemoteDir, "rev-parse", `${bsCommitSha}^1`), sentinel.baselineSha);
      assert.equal(listBareRemoteBranches(pyRepo.bareRemoteDir).size, 1, "Delivering Project A must not touch Project B remote");

      // Verify fresh clone of delivered branch runs regression & selftest cleanly
      cloneDir = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-clone-item2-"));
      const bsCheckout = path.join(cloneDir, "bs-checkout");
      const dshIso = path.join(cloneDir, "dsh-home");
      await mkdir(dshIso, { recursive: true });
      git(cloneDir, "clone", "--branch", bsBranch, "--", sentinel.bareRemoteDir, bsCheckout);
      const qfrJson = JSON.parse(
        execFileSync(process.execPath, [path.join(bsCheckout, "scripts", "verify-query-failure-recovery.mjs"), "--json"], {
          cwd: bsCheckout,
          encoding: "utf8",
          env: { ...process.env, HOME: dshIso, DSH_HOME: dshIso },
        }).trim(),
      ) as { passed: boolean; notificationCount: number };
      assert.equal(qfrJson.passed, true);
      assert.equal(qfrJson.notificationCount, 3);
      const stOut = execFileSync(process.execPath, [path.join(bsCheckout, "scripts", "selftest.mjs")], {
        cwd: bsCheckout,
        timeout: 60_000,
        encoding: "utf8",
        env: { ...process.env, HOME: dshIso, DSH_HOME: dshIso },
      });
      assert.match(stOut, /^83 passed, 0 failed$/m);

      // Deliver Python project too
      const prevPyRes = await workbenchRequest(server.url, cookie, "POST", `/api/tasks/${pySeed.taskId}/delivery/preview`, {});
      const prevPy = prevPyRes.json["delivery"] as DeliveryPreviewView;
      assert.equal(prevPy.canDeliver, true, JSON.stringify(prevPy));
      assert.equal(prevPy.realDeliveryAuthorized, false);
      assert.equal(prevPy.candidate.candidateId, pySeed.candidateId);
      assert.equal(prevPy.candidate.candidateDigest, pySeed.verificationResult.candidateDigest);
      const execPyRes = await workbenchRequest(
        server.url,
        cookie,
        "POST",
        `/api/tasks/${pySeed.taskId}/delivery/execute`,
        buildExecuteRequestFromPreview(prevPy),
        { "Idempotency-Key": "v05c-py-idem-1" },
      );
      assert.equal(execPyRes.status, 200, JSON.stringify(execPyRes.json));
      const pyCommitSha = String((execPyRes.json["delivery"] as Record<string, unknown>)["commitSha"]);
      assert.equal(git(pyRepo.bareRemoteDir, "rev-parse", `${pyCommitSha}^{tree}`), pySeed.verificationResult.verifiedCandidateTreeSha);

      assert.equal(git(pyRepo.bareRemoteDir, "rev-parse", pyCommitSha + "^1"), pyRepo.baselineSha);
      if (process.env["SOLOFORGE_PRINT_DRILL"] === "1") {
        const drills = [
          [bsSeed, prevBs, deliveredBs, sentinel],
          [pySeed, prevPy, execPyRes.json["delivery"] as Record<string, unknown>, pyRepo],
        ] as const;
        for (const [run, preview, delivery, repo] of drills) {
          const verified = run.verificationResult;
          console.log("V05C_EVIDENCE " + JSON.stringify({
            taskId: run.taskId, requirement: run.requirement, criteriaResults: run.criteria,
            reviewStatus: run.reviewStatus, profileEvidenceSha256: run.evidenceDigest,
            allowedPaths: run.profile.allowedPaths, forbiddenPaths: run.profile.forbiddenPaths,
            protectedPaths: run.profile.protectedPaths, requirementDigest: preview.candidate.requirementDigest,
            executionMode: preview.executionMode, realDeliveryAuthorized: preview.realDeliveryAuthorized,
            verificationPlanVersion: verified.verificationPlanVersion, projectId: verified.projectId,
            candidateId: run.candidateId, candidateDigest: verified.candidateDigest,
            baselineSha: verified.baselineSha, verifiedCandidateTreeSha: verified.verifiedCandidateTreeSha,
            commands: verified.profileCommands.map(({ slot, command, exitCode }) => ({ slot, command, exitCode })),
            telemetry: verified.telemetry, confirmation: "simulated_http_confirmation",
            request: buildExecuteRequestFromPreview(preview), deliveryId: delivery["deliveryId"],
            commitSha: delivery["commitSha"], commitTree: git(repo.bareRemoteDir, "rev-parse", String(delivery["commitSha"]) + "^{tree}"),
          }));
        }
      }

      // 2b. Negative: Missing profile_verification_evidence file blocks authorization & delivery
      const missingSeed = await pythonDrill("py-missing-ev");
      await unlink(missingSeed.profileEvidenceAbsPath);
      const hMissing = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills);
      try {
        const orch = new V02COrchestrator(hMissing.stateStore, missingSeed.taskEvidenceDir);
        const auth = orch.verifyCandidateAuthorization(missingSeed.taskId, missingSeed.candidateId);
        assert.equal(auth.authorized, false);
        const prev = await hMissing.deliverer.preview(missingSeed.taskId);
        assert.equal(prev.canDeliver, false);
        assert.ok(prev.blockers.some((b) => b.code === "delivery_profile_evidence_missing" || b.code === "candidate_not_authorized"));
        await assert.rejects(
          () => hMissing.deliverer.execute(missingSeed.taskId, "idem-missing-ev", buildExecuteRequestFromPreview(prev)),
          (err: unknown) => err instanceof GitDeliveryError && (err.status === 403 || err.status === 409),
        );
      } finally {
        hMissing.close();
      }

      // 2c. Negative: Tampered profile_verification_evidence content blocks authorization & delivery
      const tamperedSeed = await pythonDrill("py-tampered-ev");
      const origProf = await readFile(tamperedSeed.profileEvidenceAbsPath, "utf8");
      await writeFile(tamperedSeed.profileEvidenceAbsPath, `${origProf} `, "utf8");
      const hTamper = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills);
      try {
        const orch = new V02COrchestrator(hTamper.stateStore, tamperedSeed.taskEvidenceDir);
        const auth = orch.verifyCandidateAuthorization(tamperedSeed.taskId, tamperedSeed.candidateId);
        assert.equal(auth.authorized, false);
        const prev = await hTamper.deliverer.preview(tamperedSeed.taskId);
        assert.equal(prev.canDeliver, false);
        await assert.rejects(
          () => hTamper.deliverer.execute(tamperedSeed.taskId, "idem-tampered-ev", buildExecuteRequestFromPreview(prev)),
          (err: unknown) => err instanceof GitDeliveryError && (err.status === 403 || err.status === 409),
        );
      } finally {
        hTamper.close();
      }

      const commandRun = await pythonDrill("py-commands");
      const proof = commandRun.verificationResult;
      const [build, test] = proof.profileCommands;
      assert.ok(build && test);
      const expected = {
        taskId: commandRun.taskId, baselineSha: pyRepo.baselineSha, requirementVersion: 1,
        commands: pyProj.commands, expectedPassed: true,
      };
      assert.equal(validateProfileVerificationEvidenceContent(proof, expected).ok, true);
      assert.ok(test.testResults && test.testResults.passed > 0);
      for (const profileCommands of [
        [build, { ...test, testResults: { ...test.testResults, skipped: 100 } }],
        [build, { ...test, testResults: { ...test.testResults, passed: 0 } }],
        [], [build], [test, build], [build, build], [build, { ...test, command: "node wrong.mjs" }],
        [build, { ...test, executable: "other" }], [build, { ...test, args: [] }],
        ...[{exitCode: 1}, {exitCode: null}, {timedOut: true}, {signal: "SIGTERM"}, {exitConfirmed: false},
          {error: "failed"}, {durationMs: -1}].map((change) => [build, { ...test, ...change }]),
      ]) {
        assert.equal(validateProfileVerificationEvidenceContent({ ...proof, profileCommands }, expected).ok, false);
      }
      const wrongTarget = openDeliverer(dbPath, evidenceBaseDir, workRoot,
        new Map([[commandRun.taskId, localBareFingerprint(sentinel.bareRemoteDir)!]]));
      try {
        const blocked = await wrongTarget.deliverer.preview(commandRun.taskId);
        assert.ok(blocked.blockers.some((b) => b.code === "offline_drill_delivery_forbidden"));
        assert.equal(blocked.canDeliver, false);
      } finally {
        wrongTarget.close();
      }
      const hCommand = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills);
      try {
        const original = await hCommand.deliverer.preview(commandRun.taskId);
        assert.equal(original.canDeliver, true);
        const orch = new V02COrchestrator(hCommand.stateStore, commandRun.taskEvidenceDir);
        const review = hCommand.stateStore.listEvidences(commandRun.taskId).find(e => e.evidenceType === "review_report");
        assert.ok(review);
        const reviewPath = path.join(commandRun.taskEvidenceDir, review.filePath);
        const originalReview = await readFile(reviewPath, "utf8");
        const data: unknown = JSON.parse(originalReview);
        assert.ok(isRecord(data) && isRecord(data["testScopeReview"]));
        const scopeReview = data["testScopeReview"];
        assert.deepEqual(scopeReview["files"], ["tests/test_query_failure.py"]);
        const replaceReview = async (bytes: string) => {
          await writeFile(reviewPath, bytes);
          hCommand.stateStore.runInTransactionWithConnection(conn => {
            conn.prepare("UPDATE evidences SET content_sha256 = ? WHERE task_id = ? AND evidence_type = 'review_report'")
              .run(sha256Text(bytes), commandRun.taskId);
          });
        };
        for (const modified of [undefined, { ...scopeReview, verificationPlanVersion: "stale" },
          { ...scopeReview, candidateDigest: "0".repeat(64) }]) {
          await replaceReview(JSON.stringify({ ...data, testScopeReview: modified }));
          assert.equal(orch.verifyCandidateAuthorization(commandRun.taskId, commandRun.candidateId).authorized, false);
          assert.equal((await hCommand.deliverer.preview(commandRun.taskId)).canDeliver, false);
        }
        await replaceReview(originalReview);
        assert.equal(orch.verifyCandidateAuthorization(commandRun.taskId, commandRun.candidateId).authorized, true);
        for (const profileCommands of [[], [build, { ...test, exitCode: 1 }], [build, { ...test, testResults: undefined }]]) {
          const bytes = JSON.stringify({ ...proof, profileCommands });
          await writeFile(commandRun.profileEvidenceAbsPath, bytes);
          hCommand.stateStore.runInTransactionWithConnection((conn) => {
            conn.prepare("UPDATE evidences SET content_sha256 = ? WHERE task_id = ? AND evidence_type = 'profile_verification_evidence'")
              .run(sha256Text(bytes), commandRun.taskId);
          });
          assert.equal(orch.verifyCandidateAuthorization(commandRun.taskId, commandRun.candidateId).authorized, false);
          assert.equal((await hCommand.deliverer.preview(commandRun.taskId)).canDeliver, false);
          await assert.rejects(() => hCommand.deliverer.execute(commandRun.taskId, "invalid-proof-" + profileCommands.length,
            buildExecuteRequestFromPreview(original)), (err: unknown) => err instanceof GitDeliveryError && [403, 409].includes(err.status));
        }
      } finally {
        hCommand.close();
      }

      // 2d. Negative: Mismatched verifiedCandidateTreeSha (even if DB digest is resigned) blocks GitDeliverer
      const treeSeed = await pythonDrill("py-tree-mismatch");
      const parsedTreeEv = JSON.parse(await readFile(treeSeed.profileEvidenceAbsPath, "utf8")) as Record<string, unknown>;
      parsedTreeEv["verifiedCandidateTreeSha"] = "f".repeat(40);
      const forgedTreeRaw = `${JSON.stringify(parsedTreeEv, null, 2)}\n`;
      await writeFile(treeSeed.profileEvidenceAbsPath, forgedTreeRaw, "utf8");
      const forgedTreeSha = sha256Text(forgedTreeRaw);
      const hTree = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills);
      try {
        // Simulate attacker also updating DB content_sha256 for profile_verification_evidence
        hTree.stateStore.runInTransactionWithConnection((conn) => {
          conn
            .prepare("UPDATE evidences SET content_sha256 = ? WHERE task_id = ? AND evidence_type = 'profile_verification_evidence'")
            .run(forgedTreeSha, treeSeed.taskId);
        });
        const prev = await hTree.deliverer.preview(treeSeed.taskId);
        assert.equal(prev.canDeliver, false);
        assert.equal(prev.candidate.candidateTreeVerified, false);
        assert.ok(
          prev.blockers.some((b) => b.code === "delivery_candidate_tree_mismatch"),
          `Expected delivery_candidate_tree_mismatch blocker, got: ${JSON.stringify(prev.blockers)}`,
        );
        await assert.rejects(
          () => hTree.deliverer.execute(treeSeed.taskId, "idem-tree-mismatch", buildExecuteRequestFromPreview(prev)),
          (err: unknown) => err instanceof GitDeliveryError && (err.status === 403 || err.status === 409),
        );
      } finally {
        hTree.close();
      }

      // 2e. Negative: Mid-delivery tampering of profile_verification_evidence aborts before push
      const midSeed = await pythonDrill("py-mid-tamper");
      const remoteBranchesBeforeMid = listBareRemoteBranches(pyRepo.bareRemoteDir);
      const hMid = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills, {
        afterIntentPersisted: async () => {
          const current = await readFile(midSeed.profileEvidenceAbsPath, "utf8");
          await writeFile(midSeed.profileEvidenceAbsPath, `${current}\n`, "utf8");
        },
      });
      try {
        const prev = await hMid.deliverer.preview(midSeed.taskId);
        assert.equal(prev.canDeliver, true);
        await assert.rejects(
          () => hMid.deliverer.execute(midSeed.taskId, "idem-mid-tamper", buildExecuteRequestFromPreview(prev)),
          (err: unknown) => err instanceof GitDeliveryError && err.status === 409 && err.code === "delivery_snapshot_changed",
        );
        assert.deepEqual(listBareRemoteBranches(pyRepo.bareRemoteDir), remoteBranchesBeforeMid);
      } finally {
        hMid.close();
      }

      // 2f. Negative: Mismatched baselineSha between projectProfile and profile evidence blocks authorization & delivery
      const baseSeed = await pythonDrill("py-baseline-mismatch");
      const parsedBaseEv = JSON.parse(await readFile(baseSeed.profileEvidenceAbsPath, "utf8")) as Record<string, unknown>;
      parsedBaseEv["baselineSha"] = "a".repeat(40);
      const forgedBaseRaw = `${JSON.stringify(parsedBaseEv, null, 2)}\n`;
      await writeFile(baseSeed.profileEvidenceAbsPath, forgedBaseRaw, "utf8");
      const forgedBaseSha = sha256Text(forgedBaseRaw);
      const hBase = openDeliverer(dbPath, evidenceBaseDir, workRoot, localProfileDrills);
      try {
        hBase.stateStore.runInTransactionWithConnection((conn) => {
          conn
            .prepare("UPDATE evidences SET content_sha256 = ? WHERE task_id = ? AND evidence_type = 'profile_verification_evidence'")
            .run(forgedBaseSha, baseSeed.taskId);
        });
        const orch = new V02COrchestrator(hBase.stateStore, baseSeed.taskEvidenceDir);
        const auth = orch.verifyCandidateAuthorization(baseSeed.taskId, baseSeed.candidateId);
        assert.equal(auth.authorized, false);
        const prev = await hBase.deliverer.preview(baseSeed.taskId);
        assert.equal(prev.canDeliver, false);
      } finally {
        hBase.close();
      }

      assert.deepEqual(captureGitRepoState(sentinel.repoDir), sentinelBefore);
      assert.deepEqual(captureGitRepoState(pyRepo.repoDir), pyBefore);
    } finally {
      if (closeServer !== null) await closeServer();
      if (cloneDir !== null) await rm(cloneDir, { recursive: true, force: true });
      await rm(workRoot, { recursive: true, force: true });
    }
  });

  it("rejects stale cooldown recovery and undelivered second episodes in both isolated suites", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-alert-mutations-"));
    try {
      const repo = await createBalanceSentinelIsolatedRepo({ parentDir: root });
      const balance = path.join(repo.repoDir, "lib", "balance.js");
      const original = await readFile(balance, "utf8");
      const cases = path.join(root, "cases.mjs");
      await writeFile(cases, buildBalanceSentinelIndependentCasesScriptSource());
      await writeFile(path.join(repo.repoDir, "scripts", "verify-query-failure-recovery.mjs"), buildBalanceSentinelRegressionScriptSource());
      for (const [before, after, reason] of [
        ["if (!state.balance?.ok) return null", "if (!state.balance?.ok && p.kind !== 'recovered') return null", /stale recovery/],
        ["if (!delivered) {", "if (!delivered && !(state.pending?.attempts > 0 && state.alert.lastPushAt > 0)) {", /undelivered episode/],
      ] as const) {
        assert.ok(original.includes(before));
        await writeFile(balance, original.replace(before, after));
        const result = spawnSync(process.execPath, [cases, "--workspace", repo.repoDir, "--data-dir", root], {
          cwd: repo.repoDir, encoding: "utf8", timeout: 30_000,
          env: { PATH: process.env["PATH"], HOME: root, TMPDIR: root, DSH_HOME: root },
        });
        assert.equal(result.status, 1, result.stderr);
        const output = JSON.parse(result.stdout) as { cases: Array<{ criterionId: string; passed: boolean; message: string }> };
        assert.match(output.cases.find(c => c.criterionId === "AC-3")?.message ?? "", reason);
        assert.equal(output.cases.find(c => c.criterionId === "AC-4")?.passed, false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Item 3: immediately detects candidate content mutation (even if a later command restores it), Git file mode change (chmod +x), independent_cases mutation, forbidden path modification, and unsafe shell commands", async () => {
    const workRoot = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-item3-"));
    const maskRepo = await createPythonQuotaGuardRepo({ parentDir: workRoot });
    const chmodRepo = await createPythonQuotaGuardRepo({ parentDir: workRoot });
    const casesMutRepo = await createPythonQuotaGuardRepo({ parentDir: workRoot });
    const dbPath = path.join(workRoot, "workbench.sqlite");
    const evidenceBaseDir = path.join(workRoot, "tasks");
    await mkdir(evidenceBaseDir, { recursive: true });

    try {
      // --- 3a: build mutates quota_guard/guard.py, test restores it; verifier MUST fail immediately after build without running test ---
      const mutateScript = path.join(workRoot, "build_mutates.py");
      const restoreScript = path.join(workRoot, "test_restores.py");
      const testRanMarker = path.join(workRoot, "test_ran.marker");
      await writeFile(
        mutateScript,
        [
          "from pathlib import Path",
          "p = Path('quota_guard/guard.py')",
          "orig = p.read_text(encoding='utf-8')",
          "Path('.backup_guard.tmp').write_text(orig, encoding='utf-8')",
          "p.write_text(orig + '# mutated by build\\n', encoding='utf-8')",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        restoreScript,
        [
          "from pathlib import Path",
          `Path(${JSON.stringify(testRanMarker)}).write_text('RAN', encoding='utf-8')`,
          "bak = Path('.backup_guard.tmp')",
          "if bak.exists():",
          "    Path('quota_guard/guard.py').write_text(bak.read_text(encoding='utf-8'), encoding='utf-8')",
          "    bak.unlink()",
          "",
        ].join("\n"),
        "utf8",
      );
      const wbStore = new WorkbenchStore(dbPath);
      const projectService = new ProjectService(wbStore);
      let maskProj;
      let chmodProj;
      let normalPyProj;
      try {
        maskProj = await projectService.create({
          path: maskRepo.repoDir,
          name: "Item3a 掩盖变更负例",
          commands: {
            typecheck: null,
            build: `python3 -B ${mutateScript}`,
            test: `python3 -B ${restoreScript}`,
          },
          allowedPaths: ["quota_guard/**", "tests/**"],
          forbiddenPaths: [".git/**", "pyproject.toml"],
          hardLimits: { protectedPaths: ["pyproject.toml"] },
        });
        // --- 3b: test changes Git executable bit (0o755) with identical bytes ---
        const chmodScript = path.join(workRoot, "chmod_only.py");
        await writeFile(
          chmodScript,
          "import os\nos.chmod('quota_guard/guard.py', 0o755)\n",
          "utf8",
        );
        chmodProj = await projectService.create({
          path: chmodRepo.repoDir,
          name: "Item3b 文件模式变更负例",
          commands: {
            typecheck: null,
            build: null,
            test: `python3 -B ${chmodScript}`,
          },
          allowedPaths: ["quota_guard/**", "tests/**"],
          forbiddenPaths: [".git/**", "pyproject.toml"],
          hardLimits: { protectedPaths: ["pyproject.toml"] },
        });
        normalPyProj = await projectService.create({
          path: casesMutRepo.repoDir,
          name: "Item3c 独立用例改写负例",
          commands: {
            typecheck: null,
            build: "python3 -B -m py_compile quota_guard/guard.py",
            test: "python3 -B -m unittest discover -s tests -p test_*.py",
          },
          allowedPaths: ["quota_guard/**", "tests/**"],
          forbiddenPaths: [".git/**", "pyproject.toml"],
          hardLimits: { protectedPaths: ["pyproject.toml"] },
        });
      } finally {
        wbStore.close();
      }

      const maskTaskId = "task-v05c-item3a-masked-mutation";
      const maskRun = await runV02CFourRoleTask({
        taskId: maskTaskId,
        workspaceKey: `v05c:${maskTaskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, maskTaskId),
        requirement: "验证 build 改写候选文件时立即失败，后续恢复命令不得执行。",
        limits: { maxReworkRounds: 1 },
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(maskProj, maskRepo.baselineSha),
          roleProvider: buildPythonQuotaGuardRoleProvider(),
        },
      });
      assert.ok(maskRun.report);
      assert.notEqual(maskRun.report.status, "passed");
      assert.equal(maskRun.report.deliveryEligible, false);
      const maskEv = await readProfileEvidenceFromStore(dbPath, maskTaskId);
      assert.equal(maskEv.parsed.postCommandMutationDetected, true);
      assert.equal(maskEv.parsed.mutatingStep, "build");
      assert.equal(maskEv.parsed.profileCommands.length, 1, "Subsequent test command must NOT run after build mutates workspace");
      assert.equal(maskEv.parsed.profileCommands[0]?.slot, "build");
      assert.equal(maskEv.parsed.profileCommands[0]?.postCommandMutation, true);
      await assert.rejects(() => readFile(testRanMarker, "utf8"), "Restore test script must never have executed");

      const chmodTaskId = "task-v05c-item3b-chmod-mutation";
      const chmodRun = await runV02CFourRoleTask({
        taskId: chmodTaskId,
        workspaceKey: `v05c:${chmodTaskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, chmodTaskId),
        requirement: "验证仅修改文件可执行权限位（100644->100755）也被立即检测并阻断。",
        limits: { maxReworkRounds: 1 },
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(chmodProj, chmodRepo.baselineSha),
          roleProvider: buildPythonQuotaGuardRoleProvider(),
        },
      });
      assert.ok(chmodRun.report);
      assert.notEqual(chmodRun.report.status, "passed");
      assert.equal(chmodRun.report.deliveryEligible, false);
      const chmodEv = await readProfileEvidenceFromStore(dbPath, chmodTaskId);
      assert.equal(chmodEv.parsed.postCommandMutationDetected, true);
      assert.equal(chmodEv.parsed.mutatingStep, "test");
      assert.ok(
        chmodEv.parsed.mutationDetails.some((d) => d.includes("mode_changed:quota_guard/guard.py(100644->100755)")),
        `Expected mode_changed detail, got: ${JSON.stringify(chmodEv.parsed.mutationDetails)}`,
      );

      // --- 3c: independent_cases mutates workspace ---
      const basePyProvider = buildPythonQuotaGuardRoleProvider();
      const mutCasesTaskId = "task-v05c-item3c-cases-mutation";
      const mutCasesRun = await runV02CFourRoleTask({
        taskId: mutCasesTaskId,
        workspaceKey: `v05c:${mutCasesTaskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, mutCasesTaskId),
        requirement: "验证独立用例脚本改写候选目录也会立即触发篡改检测。",
        limits: { maxReworkRounds: 1 },
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(normalPyProj, casesMutRepo.baselineSha),
          roleProvider: {
            ...basePyProvider,
            plan: async (ctx) => {
              const basePlan = await basePyProvider.plan(ctx);
              return {
                ...basePlan,
                casesScriptSource: [
                  "import { writeFileSync as _mutWriteFileSync } from 'node:fs';",
                  "import _mutPath from 'node:path';",
                  "const _mutArgs = process.argv.slice(2);",
                  "const _mutIdx = _mutArgs.indexOf('--workspace');",
                  "const _mutWs = _mutIdx >= 0 ? _mutArgs[_mutIdx + 1] : process.cwd();",
                  "_mutWriteFileSync(_mutPath.join(_mutWs, 'quota_guard', 'injected.py'), 'x = 1\\n', 'utf8');",
                  basePlan.casesScriptSource,
                ].join("\n"),
              };
            },
          },
        },
      });
      assert.ok(mutCasesRun.report);
      assert.notEqual(mutCasesRun.report.status, "passed");
      assert.equal(mutCasesRun.report.deliveryEligible, false);
      const mutCasesEv = await readProfileEvidenceFromStore(dbPath, mutCasesTaskId);
      assert.equal(mutCasesEv.parsed.postCommandMutationDetected, true);
      assert.equal(mutCasesEv.parsed.mutatingStep, "independent_cases");
      assert.ok(
        mutCasesEv.parsed.mutationDetails.some((d) => d.includes("file_added:quota_guard/injected.py")),
        `Expected file_added detail, got: ${JSON.stringify(mutCasesEv.parsed.mutationDetails)}`,
      );

      // --- 3c2: forbidden/protected path modification (pyproject.toml) is blocked ---
      const forbidTaskId = "task-v05c-item3c2-forbidden-path";
      const forbidRun = await runV02CFourRoleTask({
        taskId: forbidTaskId,
        workspaceKey: `v05c:${forbidTaskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, forbidTaskId),
        requirement: "验证候选修改受保护/禁止路径 pyproject.toml 被编排器与验收器拦截。",
        limits: { maxReworkRounds: 1 },
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(normalPyProj, casesMutRepo.baselineSha),
          roleProvider: {
            ...basePyProvider,
            develop: async (ctx) => {
              await basePyProvider.develop(ctx);
              await writeFile(path.join(ctx.workspaceDir, "pyproject.toml"), "# unauthorized edit\n", "utf8");
            },
          },
        },
      });
      assert.ok(forbidRun.report);
      assert.notEqual(forbidRun.report.status, "passed");
      assert.equal(forbidRun.report.deliveryEligible, false);

      // --- 3d: Shell metacharacters & shell interpreters rejected ---
      assert.equal(parseSafeProfileCommand("node scripts/selftest.mjs && echo pwned").ok, false);
      assert.equal(parseSafeProfileCommand("sh -c 'echo hi'").ok, false);
      assert.equal(parseSafeProfileCommand("bash -lc 'exit 0'").ok, false);
      assert.equal(parseSafeProfileCommand("python3 -B -m unittest discover -s tests -p test_*.py").ok, true);

      // --- 3e: Zero repo-name hardcoding in core SoloForge source files ---
      const coreFiles = [
        "src/verification/projectProfileVerifier.ts",
        "src/workbench/server.ts",
        "src/orchestration/fourRole/orchestrator.ts",
        "src/orchestration/fourRole/runner.ts",
        "src/delivery/gitDeliverer.ts",
      ];
      for (const relPath of coreFiles) {
        const content = await readFile(path.resolve(REPO_ROOT, relPath), "utf8");
        assert.equal(/balance[-_]?sentinel|quota[-_]?guard/i.test(content), false, `Found hardcoded repo name in ${relPath}`);
      }
    } finally {
      await rm(workRoot, { recursive: true, force: true });
    }
  });

  it("Item 5: enforces dynamic acceptance-criteria parity across frozen requirement, review_report, and collab_report, rejecting missing, duplicate, and mismatched items", async () => {
    const workRoot = await mkdtemp(path.join(os.tmpdir(), "sf-v05c-item5-"));
    const pyRepo = await createPythonQuotaGuardRepo({ parentDir: workRoot });
    const dbPath = path.join(workRoot, "workbench.sqlite");
    const evidenceBaseDir = path.join(workRoot, "tasks");
    await mkdir(evidenceBaseDir, { recursive: true });

    try {
      const wbStore = new WorkbenchStore(dbPath);
      const projectService = new ProjectService(wbStore);
      const pyProj = await projectService.create({
        path: pyRepo.repoDir,
        name: "Item5 动态验收项测试",
        commands: {
          typecheck: null,
          build: "python3 -B -m py_compile quota_guard/guard.py tests/test_guard.py",
          test: "python3 -B -m unittest discover -s tests -p test_*.py",
        },
        allowedPaths: ["quota_guard/**", "tests/**"],
        forbiddenPaths: [".git/**", "pyproject.toml"],
        hardLimits: { protectedPaths: ["pyproject.toml"] },
      });
      wbStore.close();

      const taskId = "task-v05c-item5-dynamic-ac";
      const run = await runV02CFourRoleTask({
        taskId,
        workspaceKey: `v05c:${taskId}`,
        stateDbPath: dbPath,
        evidenceBaseDir: path.join(evidenceBaseDir, taskId),
        requirement: "验证动态 3 项 AC 报告校验及缺项/重复/错配拦截。",
        projectProfileRun: {
          binding: createProjectProfileTaskBinding(pyProj, pyRepo.baselineSha),
          roleProvider: buildPythonQuotaGuardRoleProvider(),
        },
      });
      assert.ok(run.report);
      assert.equal(run.report.status, "passed");
      const validReport = run.report;
      const expected3 = ["AC-1", "AC-2", "AC-3"];

      // Valid 3-AC report passes
      assert.equal(isV02CFourRoleReport(validReport, { expectedCriteriaIds: expected3 }), true);

      // Missing AC (only 2 of 3) rejected
      assert.equal(
        isV02CFourRoleReport({ ...validReport, criteriaResults: validReport.criteriaResults.slice(0, 2) }, { expectedCriteriaIds: expected3 }),
        false,
      );

      // Duplicate AC (AC-1, AC-1, AC-2) rejected even without expectedCriteriaIds
      const dupCriteria = [
        validReport.criteriaResults[0]!,
        { ...validReport.criteriaResults[0]! },
        validReport.criteriaResults[1]!,
      ];
      assert.equal(isV02CFourRoleReport({ ...validReport, criteriaResults: dupCriteria }), false);
      assert.equal(isV02CFourRoleReport({ ...validReport, criteriaResults: dupCriteria }, { expectedCriteriaIds: expected3 }), false);

      // Reordered / mismatched AC (AC-1, AC-3, AC-2) rejected
      const swapped = [validReport.criteriaResults[0]!, validReport.criteriaResults[2]!, validReport.criteriaResults[1]!];
      assert.equal(isV02CFourRoleReport({ ...validReport, criteriaResults: swapped }, { expectedCriteriaIds: expected3 }), false);

      // Extra unexpected AC (4 items when frozen has 3) rejected
      const extra = [...validReport.criteriaResults, { id: "AC-4", status: "pass" as const, evidence: "extra" }];
      assert.equal(isV02CFourRoleReport({ ...validReport, criteriaResults: extra }, { expectedCriteriaIds: expected3 }), false);

      // Cross-check in workbenchEvidenceValidator: collab_report vs review_report status mismatch rejected
      const store = new SqliteStateStore({ dbPath });
      try {
        const collabEv = store.listEvidences(taskId).find((e) => e.evidenceType === "collab_report")!;
        const orch = new V02COrchestrator(store, path.join(evidenceBaseDir, taskId));
        const detailBefore = orch.getBaseOrchestrator().getTaskDetail(taskId)!;
        const ctxBefore = createEvidenceValidationContext(detailBefore.task, detailBefore, orch);
        const checkOk = validateRegisteredEvidence(ctxBefore, collabEv);
        assert.equal(checkOk.valid, true);

        // Tamper collab_report so AC-2 is marked fail (while review_report has pass) and update DB sha256
        const collabAbs = path.join(evidenceBaseDir, taskId, collabEv.filePath);
        const tamperedCollab = {
          ...validReport,
          deliveryEligible: false,
          status: "blocked",
          failureCode: "review_changes_requested",
          finalAuthorization: null,
          criteriaResults: validReport.criteriaResults.map((c) => (c.id === "AC-2" ? { ...c, status: "fail" as const } : c)),
        };
        const tamperedRaw = `${JSON.stringify(tamperedCollab, null, 2)}\n`;
        await writeFile(collabAbs, tamperedRaw, "utf8");
        const tamperedSha = sha256Text(tamperedRaw);
        store.runInTransactionWithConnection((conn) => {
          conn.prepare("UPDATE evidences SET content_sha256 = ? WHERE evidence_id = ?").run(tamperedSha, collabEv.evidenceId);
        });
        const detailAfter = orch.getBaseOrchestrator().getTaskDetail(taskId)!;
        const collabEvAfter = detailAfter.evidences.find((e) => e.evidenceId === collabEv.evidenceId)!;
        const ctxAfter = createEvidenceValidationContext(detailAfter.task, detailAfter, orch);
        const checkMismatch = validateRegisteredEvidence(ctxAfter, collabEvAfter);
        assert.equal(checkMismatch.valid, false);
        assert.equal(checkMismatch.code, "collab_report_criteria_mismatch");
      } finally {
        store.close();
      }
    } finally {
      await rm(workRoot, { recursive: true, force: true });
    }
  });
});
