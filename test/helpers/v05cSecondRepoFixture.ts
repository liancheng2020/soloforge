export {
  type RepoSnapshotState as GitRepoStateSnapshot, captureRepoState as captureGitRepoState,
  listBareRemoteBranches,
} from "./workbenchFixture.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  V05C_PROJECT_PROFILE_BINDING_SCHEMA, type ProjectProfileTaskBinding,
} from "../../src/verification/projectProfileVerifier.js";
import { redactUnknown } from "../../src/security/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/config/roleConfigService.js";
import { RoleConfigStore, insertSnapshotRecord } from "../../src/config/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/config/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/storage/stateStore.js";
import type { AgentRole, NumberedAcceptanceCriterion } from "../../src/types.js";
import { V02C_LIMIT_DEFAULTS, type V02CLimits } from "../../src/orchestration/fourRole/types.js";
import { ProjectService, WorkbenchStore, type ProjectRecord } from "../../src/workbench/server.js";
import { V03B1_TASK_SCHEMA, V03B1_EXECUTION_MODE } from "../../src/workbench/taskService.js";
import { canonicalJson, connectionFactory, git, sha256 } from "./workbenchFixture.js";

const v05cConnectionPayload = connectionFactory("V05C_REUSE", "V05C Reuse Fixture");

export const BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA = "v05c-fixture-manifest.1" as const;
export const BALANCE_SENTINEL_EXPECTED_VERSION = "0.1.6" as const;

export function resolveSoloForgeRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cursor = here;
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(cursor, "package.json");
    const fixturePath = path.join(cursor, "test", "fixtures", "dsh-balance-sentinel", "manifest.json");
    if (existsSync(pkgPath) && existsSync(fixturePath)) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  throw new Error(`Unable to locate SoloForge repository root containing test/fixtures/dsh-balance-sentinel from ${here}`);
}

export function resolveBalanceSentinelSourceDir(): string {
  if (process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"]) {
    return path.resolve(process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"]);
  }
  return path.join(resolveSoloForgeRepoRoot(), "test", "fixtures", "dsh-balance-sentinel");
}

export interface VerifiedFixtureManifest {
  readonly schemaVersion: typeof BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA;
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly fileCount: number;
  readonly files: Readonly<Record<string, string>>;
}

export async function captureDirectoryManifest(
  rootDir: string,
  skipNames: ReadonlySet<string> = new Set([".git", "node_modules"]),
): Promise<Readonly<Record<string, string>>> {
  const out: Record<string, string> = {};
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (skipNames.has(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        const buf = await readFile(abs);
        out[rel] = createHash("sha256").update(buf).digest("hex");
      }
    }
  };
  await walk(rootDir, "");
  return out;
}

export async function verifyBalanceSentinelFixtureManifest(
  sourceDir: string = resolveBalanceSentinelSourceDir(),
): Promise<VerifiedFixtureManifest> {
  const manifestPath = path.join(sourceDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Balance sentinel offline fixture manifest missing: ${manifestPath}`);
  }
  const rawManifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  if (rawManifest["schemaVersion"] !== BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA) {
    throw new Error(`Invalid fixture manifest schemaVersion: ${String(rawManifest["schemaVersion"])}`);
  }
  if (rawManifest["name"] !== "dsh-balance-sentinel") {
    throw new Error(`Unexpected fixture package name: ${String(rawManifest["name"])}`);
  }
  if (rawManifest["version"] !== BALANCE_SENTINEL_EXPECTED_VERSION) {
    throw new Error(
      `Unexpected fixture manifest version: expected ${BALANCE_SENTINEL_EXPECTED_VERSION}, got ${String(rawManifest["version"])}`,
    );
  }
  const expectedFiles = rawManifest["files"];
  if (typeof expectedFiles !== "object" || expectedFiles === null || Array.isArray(expectedFiles)) {
    throw new Error("Fixture manifest files map is missing or invalid.");
  }
  const filesRecord = expectedFiles as Record<string, unknown>;
  const expectedKeys = Object.keys(filesRecord).sort();
  if (rawManifest["fileCount"] !== expectedKeys.length) {
    throw new Error(
      `Fixture manifest fileCount (${String(rawManifest["fileCount"])}) does not match files entry count (${String(expectedKeys.length)}).`,
    );
  }

  const pkgJsonPath = path.join(sourceDir, "package.json");
  const pkg = JSON.parse(await readFile(pkgJsonPath, "utf8")) as Record<string, unknown>;
  if (pkg["name"] !== rawManifest["name"] || pkg["version"] !== rawManifest["version"]) {
    throw new Error(
      `Fixture package.json (${String(pkg["name"])}@${String(pkg["version"])}) does not match manifest (${String(rawManifest["name"])}@${String(rawManifest["version"])}).`,
    );
  }

  const actualManifest = await captureDirectoryManifest(
    sourceDir,
    new Set([".git", "node_modules", "manifest.json"]),
  );
  const actualKeys = Object.keys(actualManifest).sort();
  const missing = expectedKeys.filter((k) => !(k in actualManifest));
  const extra = actualKeys.filter((k) => !(k in filesRecord));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `Fixture file list mismatch (missing=[${missing.join(", ")}], extra=[${extra.join(", ")}]).`,
    );
  }
  for (const relPath of expectedKeys) {
    const expectedHash = filesRecord[relPath];
    const actualHash = actualManifest[relPath];
    if (typeof expectedHash !== "string" || actualHash !== expectedHash) {
      throw new Error(
        `Fixture SHA-256 mismatch for ${relPath}: expected ${String(expectedHash)}, actual ${String(actualHash)}.`,
      );
    }
  }

  return {
    schemaVersion: BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA,
    name: rawManifest["name"] as string,
    version: rawManifest["version"] as string,
    license: String(rawManifest["license"] ?? "MIT"),
    fileCount: expectedKeys.length,
    files: filesRecord as Readonly<Record<string, string>>,
  };
}

export interface IsolatedRepoFixture {
  readonly rootDir: string;
  readonly repoDir: string;
  readonly bareRemoteDir: string;
  readonly baselineSha: string;
  readonly sourceDir: string | null;
  readonly sourceManifestBefore: Readonly<Record<string, string>> | null;
  readonly fixtureManifest: VerifiedFixtureManifest | null;
  cleanup(): Promise<void>;
}

export async function createBalanceSentinelIsolatedRepo(options?: {
  readonly withDirtyUserRepo?: boolean;
  readonly sourceDir?: string;
  readonly parentDir?: string;
}): Promise<IsolatedRepoFixture> {
  const sourceDir = options?.sourceDir ?? resolveBalanceSentinelSourceDir();
  const srcStat = await stat(sourceDir);
  if (!srcStat.isDirectory()) {
    throw new Error(`dsh-balance-sentinel fixture directory not found: ${sourceDir}`);
  }
  const fixtureManifest = await verifyBalanceSentinelFixtureManifest(sourceDir);
  const sourceManifestBefore = await captureDirectoryManifest(sourceDir);

  const rootDir = await mkdtemp(path.join(options?.parentDir ?? os.tmpdir(), "sf-v05c-sentinel-"));
  const bareRemoteDir = path.join(rootDir, "remote.git");
  const repoDir = path.join(rootDir, "user-repo");
  await mkdir(bareRemoteDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  await cp(sourceDir, repoDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== ".git" && base !== "node_modules" && base !== "manifest.json";
    },
  });

  git(bareRemoteDir, "init", "--bare", "-b", "main");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "sentinel-test@example.invalid");
  git(repoDir, "config", "user.name", "SoloForge Isolated Fixture");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-m", "init: freeze dsh-balance-sentinel@0.1.6 baseline copy");
  git(repoDir, "remote", "add", "origin", bareRemoteDir);
  git(repoDir, "push", "-u", "origin", "main");
  const baselineSha = git(repoDir, "rev-parse", "HEAD");

  if (options?.withDirtyUserRepo) {
    await writeFile(path.join(repoDir, "local-user-notes.txt"), "untracked user notes must remain untouched\n", "utf8");
  }

  return {
    rootDir,
    repoDir,
    bareRemoteDir,
    baselineSha,
    sourceDir,
    sourceManifestBefore,
    fixtureManifest,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

export async function createPythonQuotaGuardRepo(options?: {
  readonly withDirtyUserRepo?: boolean;
  readonly parentDir?: string;
}): Promise<IsolatedRepoFixture> {
  const rootDir = await mkdtemp(path.join(options?.parentDir ?? os.tmpdir(), "sf-v05c-python-"));
  const bareRemoteDir = path.join(rootDir, "remote.git");
  const repoDir = path.join(rootDir, "user-repo");
  await mkdir(bareRemoteDir, { recursive: true });
  await mkdir(path.join(repoDir, "quota_guard"), { recursive: true });
  await mkdir(path.join(repoDir, "tests"), { recursive: true });

  await writeFile(
    path.join(repoDir, "pyproject.toml"),
    [
      "[project]",
      'name = "quota-guard"',
      'version = "0.1.0"',
      'description = "Offline Python quota threshold guard fixture for multi-stack verification"',
      'requires-python = ">=3.10"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(repoDir, "README.md"),
    "# quota-guard\n\nOffline Python 3 fixture repository for SoloForge multi-stack reuse verification.\n",
    "utf8",
  );
  await writeFile(path.join(repoDir, "quota_guard", "__init__.py"), "from .guard import classify_quota, evaluate_transition\n", "utf8");
  await writeFile(
    path.join(repoDir, "quota_guard", "guard.py"),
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
      "    # Baseline bug: returns normal when remaining is None (query failure).",
      "    if remaining is None:",
      '        return {"level": "normal", "notify": "recovered", "ok": False}',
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
    path.join(repoDir, "tests", "test_guard.py"),
    [
      "import unittest",
      "from quota_guard.guard import classify_quota",
      "",
      "class QuotaGuardBaselineTest(unittest.TestCase):",
      "    def test_classify_levels(self) -> None:",
      '        self.assertEqual(classify_quota(30.0), "normal")',
      '        self.assertEqual(classify_quota(10.0), "warn")',
      '        self.assertEqual(classify_quota(2.0), "critical")',
      "",
      'if __name__ == "__main__":',
      "    unittest.main()",
      "",
    ].join("\n"),
    "utf8",
  );

  git(bareRemoteDir, "init", "--bare", "-b", "main");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "python-test@example.invalid");
  git(repoDir, "config", "user.name", "SoloForge Python Fixture");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-m", "init: baseline python quota guard");
  git(repoDir, "remote", "add", "origin", bareRemoteDir);
  git(repoDir, "push", "-u", "origin", "main");
  const baselineSha = git(repoDir, "rev-parse", "HEAD");

  if (options?.withDirtyUserRepo) {
    await writeFile(path.join(repoDir, "scratch-local.txt"), "dirty user file in python repo\n", "utf8");
  }

  return {
    rootDir,
    repoDir,
    bareRemoteDir,
    baselineSha,
    sourceDir: null,
    sourceManifestBefore: null,
    fixtureManifest: null,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

export function createProjectProfileTaskBinding(
  project: Pick<ProjectRecord, "id" | "name" | "path" | "commands" | "allowedPaths" | "forbiddenPaths" | "hardLimits">,
  baselineSha: string,
  constraints: string | null = null,
): ProjectProfileTaskBinding {
  return {
    schemaVersion: V05C_PROJECT_PROFILE_BINDING_SCHEMA,
    projectId: project.id,
    projectName: project.name,
    rootPath: project.path,
    baselineSha,
    allowedPaths: [...project.allowedPaths],
    forbiddenPaths: [...project.forbiddenPaths],
    protectedPaths: [...project.hardLimits.protectedPaths],
    commands: {
      typecheck: project.commands.typecheck,
      build: project.commands.build,
      test: project.commands.test,
    },
    constraints,
    requiresProfileEvidence: true,
  };
}

export {
  buildBalanceSentinelRegressionScriptSource,
  buildBalanceSentinelIndependentCasesScriptSource,
  BALANCE_SENTINEL_CRITERIA,
  BALANCE_SENTINEL_EXPECTED_CASES,
  buildBalanceSentinelRoleProvider,
} from "./balanceSentinelRoles.js";

export {
  PYTHON_QUOTA_GUARD_CRITERIA,
  PYTHON_QUOTA_GUARD_EXPECTED_CASES,
  buildPythonIndependentCasesScriptSource,
  buildPythonQuotaGuardRoleProvider,
} from "./pythonQuotaRoles.js";

export function createDefaultFourRoleTemplate(
  roleConfigService: RoleConfigService,
  label: string,
): { readonly templateId: string; readonly templateVersion: number } {
  const designerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Designer`, "openai"));
  const developerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Developer`, "gateway"));
  const testerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Tester`, "deepseek"));
  const reviewerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Reviewer`, "openai"));
  const roleOf = (
    toolKind: RoleConfig["toolKind"],
    conn: ConnectionView,
    requestedModel: string,
    expectedModelFamily: string,
    permissionMode: RoleConfig["permissionMode"],
    allowedTools: readonly string[],
  ): RoleConfig => ({
    toolKind,
    connectionId: conn.id,
    connectionVersion: conn.configVersion,
    requestedModel,
    expectedModelFamily,
    strictModelVerification: true,
    timeoutMs: 120_000,
    maxLaunches: 2,
    permissionMode,
    allowedTools,
  });
  const tpl = roleConfigService.createTemplate({
    name: `${label} 四角色模板`,
    independencePolicy: "independent_session",
    roles: {
      designer: roleOf("codex_cli", designerConn, "gpt-5.4", "gpt", "plan", ["Read"]),
      developer: roleOf("claude_code_cli", developerConn, "claude-sonnet-4-6", "claude", "acceptEdits", ["Read", "Edit"]),
      tester: roleOf("codex_cli", testerConn, "deepseek-reasoner", "deepseek", "plan", ["Read"]),
      reviewer: roleOf("codex_cli", reviewerConn, "gpt-5.4", "gpt", "plan", ["Read"]),
    },
  });
  return { templateId: tpl.id, templateVersion: tpl.configVersion };
}

export async function createOfflineWorkbenchBinding(params: {
  readonly dbPath: string;
  readonly projectId: string;
  readonly baselineSha: string;
  readonly taskId: string;
  readonly keyHash: string;
  readonly title: string;
  readonly requirement: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
}): Promise<Readonly<Record<string, unknown>>> {
  const wbStore = new WorkbenchStore(params.dbPath);
  const projectService = new ProjectService(wbStore);
  const roleStore = new RoleConfigStore(params.dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = wbStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => wbStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath: params.dbPath });
  try {
    const project = wbStore.get(params.projectId)!;
    const inspected = await projectService.inspect(project.path);
    const resolution = roleConfigService.resolve({ projectId: project.id });
    const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS };
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    };
    const snapshot = stateStore.runInTransactionWithConnection((connection) =>
      roleConfigService.freezeSnapshotInTransaction(
        { projectId: project.id, expectedPreviewDigest: resolution.previewDigest },
        (rec) => {
          insertSnapshotRecord(connection, rec);
        },
      ),
    );
    const binding = {
      schemaVersion: V03B1_TASK_SCHEMA,
      taskId: params.taskId,
      title: params.title,
      requirement: params.requirement,
      requirementDigest: sha256(params.requirement),
      constraints: null,
      executionMode: V03B1_EXECUTION_MODE,
      fixture: {
        kind: "project_profile_offline_drill" as const,
        rawRequirement: params.requirement,
        baselineRef: params.baselineSha,
        acceptanceCriteria: params.acceptanceCriteria,
      },
      project: {
        id: project.id,
        name: project.name,
        path: project.path,
        rootPath: inspected.git.rootPath,
        configVersion: project.configVersion,
        branch: inspected.git.branch,
        headSha: inspected.git.headSha!,
        detachedHead: inspected.git.detachedHead,
        dirty: inspected.git.dirty,
        changedFileCount: inspected.git.changedFileCount,
        stagedCount: inspected.git.stagedCount,
        unstagedCount: inspected.git.unstagedCount,
        untrackedCount: inspected.git.untrackedCount,
        changedFiles: [...inspected.git.changedFiles],
        commands: { ...project.commands },
        allowedPaths: [...project.allowedPaths],
        forbiddenPaths: [...project.forbiddenPaths],
        hardLimits: { ...project.hardLimits, protectedPaths: [...project.hardLimits.protectedPaths] },
        repositoryIdentity: project.repositoryIdentity!,
      },
      configuration: {
        snapshotId: snapshot.id,
        snapshotHash: snapshot.snapshotHash,
        previewDigest: snapshot.resolution.previewDigest,
        independencePolicy: "independent_session" as const,
      },
      budgets: { limits, roleMaxLaunches },
      idempotency: { keyHash: params.keyHash, requestDigest: sha256(canonicalJson({ taskId: params.taskId, title: params.title })) },
      authorization: {
        offlineFixtureExecution: true as const,
        realExecution: false as const,
        registeredRepositoryModification: false as const,
        realDelivery: false as const,
      },
    };
    const bindingDigest = sha256(
      canonicalJson({ schemaVersion: "v03b1.task-binding-digest.1", binding: redactUnknown(binding) }),
    );
    return { v03b1: binding, v03b1BindingDigest: bindingDigest };
  } finally {
    stateStore.close();
    roleStore.close();
    wbStore.close();
  }
}
