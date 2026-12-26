import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  applyConstraintsToPathPolicy,
  isPathAllowedByPolicy,
  normalizeRepoRelativePath,
} from "./pathPolicy.js";
import { executeProcess } from "./processExecutor.js";
import { redactText, resolveEvidencePath, toRelativeEvidencePath } from "./redaction.js";
import { computeCandidateDigest } from "./reviewRunner.js";
import type { CandidateRecord, RequirementVersionRecord } from "./stateTypes.js";
import { isRecord, type FailureCode, type NumberedAcceptanceCriterion } from "./types.js";
import {
  deriveV02BMinimalFailureHandoff,
  validateV02BCasesAgainstPlan,
  validateV02BSealedTestPlanContent,
} from "./v02bContracts.js";
import type {
  V02BMinimalFailureHandoff,
  V02BSealedTestPlan,
  V02BTestPlanExpectedCase,
  V02BVerificationCaseResult,
  V02BVerificationReport,
} from "./v02bVerifier.js";
import type { V02CDecisionOption, V02CDecisionRecord, V02CHardCheckResult } from "./v02cTypes.js";
import type { ProjectRecord, RepositoryIdentity } from "./workbench.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest,
} from "./workspaceDiff.js";

export const V03C_ISOLATED_PROJECT_MODE = "isolated_project_practice" as const;
export const ISOLATED_WORKSPACE_IGNORE_DIRS: readonly string[] = [".git", "node_modules"] as const;
export const V03C_LOCAL_TOOLCHAIN_ID = "soloforge_controlled_vite_playwright" as const;
export type IsolatedPersistenceMode = "url_only" | "local_storage";

const SOLOFORGE_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function resolveSoloforgePackageRoot(): string {
  if (existsSync(path.join(SOLOFORGE_PACKAGE_ROOT, "package.json"))) {
    return SOLOFORGE_PACKAGE_ROOT;
  }
  const parent = path.resolve(SOLOFORGE_PACKAGE_ROOT, "..");
  if (existsSync(path.join(parent, "package.json"))) {
    return parent;
  }
  return process.cwd();
}

export interface V03CIsolatedProjectConfig {
  readonly executionMode: typeof V03C_ISOLATED_PROJECT_MODE;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectConfigVersion: number;
  readonly sourceRepoPath: string;
  readonly repositoryIdentity: RepositoryIdentity;
  readonly branch: string | null;
  readonly headSha: string;
  readonly allowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly constraints: string | null;
  readonly repositoryScriptExecutionAuthorized: false;
  readonly localVerificationToolchain: typeof V03C_LOCAL_TOOLCHAIN_ID;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPathWithinRoot(rootRealPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootRealPath, candidatePath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function parseIdentityEntry(value: unknown): RepositoryIdentity["worktreeRoot"] | null {
  if (!isRecord(value)) return null;
  const p = value["path"];
  const device = value["device"];
  const inode = value["inode"];
  const birthtimeNs = value["birthtimeNs"];
  if (
    typeof p !== "string" || p.length === 0 ||
    typeof device !== "string" || !/^\d+$/.test(device) ||
    typeof inode !== "string" || !/^\d+$/.test(inode) ||
    typeof birthtimeNs !== "string" || !/^\d+$/.test(birthtimeNs)
  ) {
    return null;
  }
  return { path: p, device, inode, birthtimeNs };
}

function parseRepositoryIdentity(value: unknown): RepositoryIdentity | null {
  if (!isRecord(value) || value["schemaVersion"] !== 1) return null;
  const worktreeRoot = parseIdentityEntry(value["worktreeRoot"]);
  const gitDir = parseIdentityEntry(value["gitDir"]);
  const commonDir = parseIdentityEntry(value["commonDir"]);
  if (worktreeRoot === null || gitDir === null || commonDir === null) return null;
  return { schemaVersion: 1, worktreeRoot, gitDir, commonDir };
}

function asNonEmptyStrings(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim().length > 0)) {
    return null;
  }
  return value as readonly string[];
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export function parseIsolatedProjectConfig(
  configSnapshot: Readonly<Record<string, unknown>>,
): V03CIsolatedProjectConfig | null {
  const raw = configSnapshot["v03cPractice"];
  if (!isRecord(raw) || raw["executionMode"] !== V03C_ISOLATED_PROJECT_MODE) {
    return null;
  }
  const projectId = raw["projectId"];
  const projectName = raw["projectName"];
  const projectConfigVersion = raw["projectConfigVersion"];
  const sourceRepoPath = raw["sourceRepoPath"];
  const headSha = raw["headSha"];
  const branch = raw["branch"];
  const allowedPaths = asNonEmptyStrings(raw["allowedPaths"]);
  const protectedPaths = asNonEmptyStrings(raw["protectedPaths"]);
  const forbiddenRaw = raw["forbiddenPaths"];
  const forbiddenPaths =
    Array.isArray(forbiddenRaw) && forbiddenRaw.every((item) => typeof item === "string")
      ? (forbiddenRaw as readonly string[])
      : null;
  const rawConstraints = raw["constraints"];
  const bindingRaw = configSnapshot["v03b1"];
  const fallbackConstraints = isRecord(bindingRaw) && typeof bindingRaw["constraints"] === "string" ? bindingRaw["constraints"] : null;
  const constraints =
    rawConstraints === undefined
      ? fallbackConstraints
      : rawConstraints === null
        ? null
        : typeof rawConstraints === "string"
          ? rawConstraints
          : undefined;
  const repositoryIdentity = parseRepositoryIdentity(raw["repositoryIdentity"]);
  if (
    typeof projectId !== "string" || projectId.trim().length === 0 ||
    typeof projectName !== "string" || projectName.trim().length === 0 ||
    typeof projectConfigVersion !== "number" || !Number.isSafeInteger(projectConfigVersion) || projectConfigVersion <= 0 ||
    typeof sourceRepoPath !== "string" || sourceRepoPath.trim().length === 0 || !path.isAbsolute(sourceRepoPath) ||
    typeof headSha !== "string" || !/^[0-9a-f]{40}$/i.test(headSha) ||
    (branch !== null && typeof branch !== "string") ||
    allowedPaths === null || allowedPaths.length === 0 ||
    protectedPaths === null ||
    forbiddenPaths === null ||
    constraints === undefined ||
    repositoryIdentity === null ||
    raw["repositoryScriptExecutionAuthorized"] !== false ||
    raw["localVerificationToolchain"] !== V03C_LOCAL_TOOLCHAIN_ID
  ) {
    return null;
  }
  return {
    executionMode: V03C_ISOLATED_PROJECT_MODE,
    projectId,
    projectName,
    projectConfigVersion,
    sourceRepoPath,
    repositoryIdentity,
    branch,
    headSha: headSha.toLowerCase(),
    allowedPaths,
    forbiddenPaths,
    protectedPaths,
    constraints,
    repositoryScriptExecutionAuthorized: false,
    localVerificationToolchain: V03C_LOCAL_TOOLCHAIN_ID,
  };
}

function statIdentityEntry(targetPath: string): RepositoryIdentity["worktreeRoot"] | null {
  try {
    const canonical = realpathSync(targetPath);
    const st = lstatSync(canonical, { bigint: true });
    return {
      path: canonical,
      device: st.dev.toString(),
      inode: st.ino.toString(),
      birthtimeNs: st.birthtimeNs.toString(),
    };
  } catch {
    return null;
  }
}

function sameEntry(a: RepositoryIdentity["worktreeRoot"], b: RepositoryIdentity["worktreeRoot"]): boolean {
  return a.path === b.path && a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs;
}

function sameIdentity(a: RepositoryIdentity, b: RepositoryIdentity): boolean {
  return sameEntry(a.worktreeRoot, b.worktreeRoot) && sameEntry(a.gitDir, b.gitDir) && sameEntry(a.commonDir, b.commonDir);
}

function comparablePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function readRegisteredProjectFromDb(dbPath: string, projectId: string): ProjectRecord | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT payload_json FROM workbench_projects WHERE id = ?").get(projectId) as
      | { readonly payload_json?: unknown }
      | undefined;
    if (row === undefined || typeof row.payload_json !== "string") return null;
    const parsed = JSON.parse(row.payload_json) as unknown;
    return isRecord(parsed) ? (parsed as unknown as ProjectRecord) : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export type IsolatedLiveCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failureCode: string; readonly reason: string };

export function verifyRegisteredProjectMatch(
  config: V03CIsolatedProjectConfig,
  registeredProject: ProjectRecord | null,
): IsolatedLiveCheckResult {
  if (registeredProject === null || registeredProject.id !== config.projectId) {
    return {
      ok: false,
      failureCode: "project_unregistered",
      reason: `隔离演练绑定的项目（${config.projectName}）已从 SoloForge 移除登记，已阻断当前资格并保留历史证据。`,
    };
  }
  if (comparablePath(registeredProject.path) !== comparablePath(config.sourceRepoPath)) {
    return {
      ok: false,
      failureCode: "repository_identity_mismatch",
      reason: "已登记项目的仓库路径与任务冻结绑定不一致，已阻断当前资格并保留历史证据。",
    };
  }
  if (
    registeredProject.repositoryIdentity === null ||
    !sameIdentity(registeredProject.repositoryIdentity, config.repositoryIdentity)
  ) {
    return {
      ok: false,
      failureCode: "repository_identity_mismatch",
      reason: "已登记项目的 Git 仓库实体身份与任务冻结绑定不一致，已阻断当前资格并保留历史证据。",
    };
  }
  if (
    registeredProject.hardLimits.allowOutboundRepoContent !== false ||
    registeredProject.hardLimits.allowDependencyInstall !== false ||
    registeredProject.hardLimits.allowRepositoryScriptExecution !== false ||
    !sameStringList(registeredProject.allowedPaths, config.allowedPaths) ||
    !sameStringList(registeredProject.forbiddenPaths, config.forbiddenPaths) ||
    !sameStringList(registeredProject.hardLimits.protectedPaths, config.protectedPaths)
  ) {
    return {
      ok: false,
      failureCode: "project_permissions_changed",
      reason: "已登记项目的允许路径、禁止路径或硬性权限边界已相对任务冻结绑定发生变化，已阻断当前资格并保留历史证据。",
    };
  }
  if (registeredProject.git.headSha === null || registeredProject.git.headSha.toLowerCase() !== config.headSha) {
    return {
      ok: false,
      failureCode: "project_head_changed",
      reason: `已登记项目档案记录的 HEAD（${registeredProject.git.headSha ?? "none"}）与冻结基线 ${config.headSha.slice(0, 12)} 不一致。`,
    };
  }
  if (registeredProject.git.branch !== config.branch) {
    return {
      ok: false,
      failureCode: "project_branch_changed",
      reason: `已登记项目档案记录的分支（${registeredProject.git.branch ?? "detached"}）与冻结分支（${config.branch ?? "detached"}）不一致。`,
    };
  }
  return { ok: true };
}

function runGitReadOnlySync(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string } {
  try {
    const out = execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env["PATH"] ?? "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return { ok: true, stdout: out.trim() };
  } catch {
    return { ok: false, stdout: "" };
  }
}

export function verifyIsolatedProjectLiveSync(
  config: V03CIsolatedProjectConfig,
  registeredProject: ProjectRecord | null,
): IsolatedLiveCheckResult {
  const regCheck = verifyRegisteredProjectMatch(config, registeredProject);
  if (!regCheck.ok) return regCheck;
  if (!existsSync(config.sourceRepoPath)) {
    return {
      ok: false,
      failureCode: "project_unavailable",
      reason: `已登记的隔离源仓库目录已不存在或不可访问：${config.sourceRepoPath}`,
    };
  }
  const topRes = runGitReadOnlySync(config.sourceRepoPath, ["rev-parse", "--show-toplevel"]);
  const gitDirRes = runGitReadOnlySync(config.sourceRepoPath, ["rev-parse", "--absolute-git-dir"]);
  const commonDirRes = runGitReadOnlySync(config.sourceRepoPath, ["rev-parse", "--git-common-dir"]);
  if (!topRes.ok || !gitDirRes.ok || !commonDirRes.ok) {
    return {
      ok: false,
      failureCode: "project_unavailable",
      reason: "无法完成已登记仓库的实时只读 Git 检查，已撤销当前交付资格并保留历史证据。",
    };
  }
  const commonResolved = path.isAbsolute(commonDirRes.stdout)
    ? commonDirRes.stdout
    : path.resolve(config.sourceRepoPath, commonDirRes.stdout);
  const worktreeEntry = statIdentityEntry(topRes.stdout);
  const gitDirEntry = statIdentityEntry(gitDirRes.stdout);
  const commonDirEntry = statIdentityEntry(commonResolved);
  if (
    worktreeEntry === null || gitDirEntry === null || commonDirEntry === null ||
    !sameEntry(worktreeEntry, config.repositoryIdentity.worktreeRoot) ||
    !sameEntry(gitDirEntry, config.repositoryIdentity.gitDir) ||
    !sameEntry(commonDirEntry, config.repositoryIdentity.commonDir)
  ) {
    return {
      ok: false,
      failureCode: "repository_identity_mismatch",
      reason: "本地仓库目录或 Git 实体身份已在磁盘上发生变化，已撤销当前资格并保留历史证据。",
    };
  }
  const headRes = runGitReadOnlySync(config.sourceRepoPath, ["rev-parse", "HEAD"]);
  if (!headRes.ok || headRes.stdout.toLowerCase() !== config.headSha) {
    return {
      ok: false,
      failureCode: "project_head_changed",
      reason: `本地仓库实时 HEAD（${headRes.stdout || "unknown"}）已偏离冻结基线 ${config.headSha}，已撤销当前资格并保留历史证据。`,
    };
  }
  const branchRes = runGitReadOnlySync(config.sourceRepoPath, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const currentBranch = branchRes.ok && branchRes.stdout.length > 0 ? branchRes.stdout : null;
  if (currentBranch !== config.branch) {
    return {
      ok: false,
      failureCode: "project_branch_changed",
      reason: `本地仓库实时分支（${currentBranch ?? "detached"}）已偏离冻结分支（${config.branch ?? "detached"}），已撤销当前资格并保留历史证据。`,
    };
  }
  const commitCheck = runGitReadOnlySync(config.sourceRepoPath, ["rev-parse", "--verify", `${config.headSha}^{commit}`]);
  if (!commitCheck.ok) {
    return {
      ok: false,
      failureCode: "project_baseline_missing",
      reason: `冻结基线提交 ${config.headSha} 在本地仓库中已不存在。`,
    };
  }
  return { ok: true };
}

async function runGitReadOnly(
  cwd: string,
  args: readonly string[],
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly exitConfirmed: boolean }> {
  const res = await executeProcess({
    executable: "git",
    args: ["-c", "core.hooksPath=/dev/null", ...args],
    cwd,
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeoutMs,
    killGraceMs: 400,
    confirmExitTimeoutMs: 1500,
    maxOutputBytes: 256 * 1024,
    ...(signal !== undefined ? { signal } : {}),
  });
  return {
    ok: res.summary.exitConfirmed && res.summary.spawnErrorCode === null && res.summary.exitCode === 0,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
    exitConfirmed: res.summary.exitConfirmed,
  };
}

export async function verifyIsolatedSourceRepository(
  config: V03CIsolatedProjectConfig,
  signal?: AbortSignal,
  registeredProject?: ProjectRecord | null,
): Promise<IsolatedLiveCheckResult> {
  if (registeredProject !== undefined) {
    const regCheck = verifyRegisteredProjectMatch(config, registeredProject);
    if (!regCheck.ok) return regCheck;
  }
  if (!existsSync(config.sourceRepoPath)) {
    return {
      ok: false,
      failureCode: "project_unavailable",
      reason: `Registered isolated source repository is missing: ${config.sourceRepoPath}`,
    };
  }
  const topRes = await runGitReadOnly(config.sourceRepoPath, ["rev-parse", "--show-toplevel"], 10_000, signal);
  const gitDirRes = await runGitReadOnly(config.sourceRepoPath, ["rev-parse", "--absolute-git-dir"], 10_000, signal);
  const commonDirRes = await runGitReadOnly(config.sourceRepoPath, ["rev-parse", "--git-common-dir"], 10_000, signal);
  if (!topRes.ok || !gitDirRes.ok || !commonDirRes.ok) {
    return {
      ok: false,
      failureCode: "project_unavailable",
      reason: "Failed read-only git inspection of the bound repository before isolated dispatch.",
    };
  }
  const commonResolved = path.isAbsolute(commonDirRes.stdout)
    ? commonDirRes.stdout
    : path.resolve(config.sourceRepoPath, commonDirRes.stdout);
  const worktreeEntry = statIdentityEntry(topRes.stdout);
  const gitDirEntry = statIdentityEntry(gitDirRes.stdout);
  const commonDirEntry = statIdentityEntry(commonResolved);
  if (
    worktreeEntry === null || gitDirEntry === null || commonDirEntry === null ||
    !sameEntry(worktreeEntry, config.repositoryIdentity.worktreeRoot) ||
    !sameEntry(gitDirEntry, config.repositoryIdentity.gitDir) ||
    !sameEntry(commonDirEntry, config.repositoryIdentity.commonDir)
  ) {
    return {
      ok: false,
      failureCode: "repository_identity_mismatch",
      reason: "Bound project path or Git repository entity identity changed since task freeze; refusing to dispatch.",
    };
  }
  const headRes = await runGitReadOnly(config.sourceRepoPath, ["rev-parse", "HEAD"], 10_000, signal);
  if (!headRes.ok || headRes.stdout.toLowerCase() !== config.headSha) {
    return {
      ok: false,
      failureCode: "project_head_changed",
      reason: `Bound repository HEAD (${headRes.stdout || "unknown"}) no longer matches frozen baseline ${config.headSha}.`,
    };
  }
  const branchRes = await runGitReadOnly(config.sourceRepoPath, ["symbolic-ref", "--short", "-q", "HEAD"], 10_000, signal);
  const currentBranch = branchRes.ok && branchRes.stdout.length > 0 ? branchRes.stdout : null;
  if (currentBranch !== config.branch) {
    return {
      ok: false,
      failureCode: "project_branch_changed",
      reason: `Bound repository branch (${currentBranch ?? "detached"}) no longer matches frozen branch (${config.branch ?? "detached"}).`,
    };
  }
  const commitCheck = await runGitReadOnly(config.sourceRepoPath, ["rev-parse", "--verify", `${config.headSha}^{commit}`], 10_000, signal);
  if (!commitCheck.ok) {
    return {
      ok: false,
      failureCode: "project_baseline_missing",
      reason: `Frozen baseline commit ${config.headSha} is not present in the bound repository.`,
    };
  }
  return { ok: true };
}

export async function safeWriteIsolatedFile(params: {
  readonly workspaceDir: string;
  readonly relPath: string;
  readonly content: string;
  readonly allowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly requiredAllowedPatterns?: readonly string[];
  readonly allowOverwrite: boolean;
  readonly createParentDirs?: boolean;
}): Promise<string> {
  const normalized = normalizeRepoRelativePath(params.relPath);
  if (normalized === null) {
    throw new Error(`Refusing to write unsafe or out-of-bounds relative path: ${params.relPath}`);
  }
  const policyCheck = isPathAllowedByPolicy(normalized, {
    allowedPaths: params.allowedPaths,
    forbiddenPaths: params.forbiddenPaths,
    protectedPaths: params.protectedPaths,
    ...(params.requiredAllowedPatterns !== undefined
      ? { requiredAllowedPatterns: params.requiredAllowedPatterns }
      : {}),
  });
  if (!policyCheck.allowed) {
    throw new Error(`Refusing to write disallowed path ${normalized}: ${policyCheck.reason}`);
  }
  const rootReal = realpathSync(params.workspaceDir);
  const segments = normalized.split("/");
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  if (fileName === undefined || fileName.length === 0 || fileName === "." || fileName === "..") {
    throw new Error(`Refusing to write invalid target filename: ${normalized}`);
  }

  let currentDir = rootReal;
  for (const segment of parentSegments) {
    const nextDir = path.join(currentDir, segment);
    if (!isPathWithinRoot(rootReal, nextDir)) {
      throw new Error(`Refusing to traverse parent path outside workspace root: ${normalized}`);
    }
    let existingStat: ReturnType<typeof lstatSync> | null = null;
    try {
      existingStat = lstatSync(nextDir);
    } catch (err: unknown) {
      const code = typeof err === "object" && err !== null ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "ENOENT") throw err;
    }
    if (existingStat !== null) {
      if (existingStat.isSymbolicLink()) {
        throw new Error(`Refusing to write through symlink parent directory: ${path.relative(rootReal, nextDir)}`);
      }
      if (!existingStat.isDirectory()) {
        throw new Error(`Refusing to write through non-directory parent path: ${path.relative(rootReal, nextDir)}`);
      }
      const realNext = realpathSync(nextDir);
      if (!isPathWithinRoot(rootReal, realNext) || realNext !== nextDir) {
        throw new Error(`Parent directory realpath escapes isolated workspace: ${normalized}`);
      }
    } else {
      if (params.createParentDirs !== true) {
        throw new Error(`Parent directory does not exist for ${normalized}`);
      }
      await mkdir(nextDir);
      const createdStat = lstatSync(nextDir);
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        throw new Error(`Created parent directory failed non-symlink verification: ${normalized}`);
      }
      const realNext = realpathSync(nextDir);
      if (!isPathWithinRoot(rootReal, realNext) || realNext !== nextDir) {
        throw new Error(`Created parent directory realpath escapes isolated workspace: ${normalized}`);
      }
    }
    currentDir = nextDir;
  }

  const targetAbs = path.join(currentDir, fileName);
  if (!isPathWithinRoot(rootReal, targetAbs)) {
    throw new Error(`Target file escapes isolated workspace root: ${normalized}`);
  }
  let targetStat: ReturnType<typeof lstatSync> | null = null;
  try {
    targetStat = lstatSync(targetAbs);
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null ? (err as NodeJS.ErrnoException).code : undefined;
    if (code !== "ENOENT") throw err;
  }
  if (targetStat !== null) {
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Refusing to write to symlink target path: ${normalized}`);
    }
    if (!targetStat.isFile()) {
      throw new Error(`Refusing to write to non-file target path: ${normalized}`);
    }
    const realTarget = realpathSync(targetAbs);
    if (!isPathWithinRoot(rootReal, realTarget) || realTarget !== targetAbs) {
      throw new Error(`Target file realpath escapes isolated workspace: ${normalized}`);
    }
    if (!params.allowOverwrite) {
      throw new Error(`Refusing to overwrite existing file in isolated workspace: ${normalized}`);
    }
    await writeFile(targetAbs, params.content, "utf8");
  } else {
    await writeFile(targetAbs, params.content, { encoding: "utf8", flag: params.allowOverwrite ? "w" : "wx" });
  }
  return normalized;
}

export async function createIsolatedBaselineWorkspace(
  config: V03CIsolatedProjectConfig,
  parentDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const resolvedParent = path.resolve(parentDir);
  await mkdir(resolvedParent, { recursive: true });
  const realParent = realpathSync(resolvedParent);
  const workspaceDir = await mkdtemp(path.join(realParent, "v03c-iso-"));
  const cloneRes = await executeProcess({
    executable: "git",
    args: [
      "-c", "core.hooksPath=/dev/null",
      "clone", "--no-hardlinks", "--no-checkout",
      "--", config.sourceRepoPath, workspaceDir,
    ],
    cwd: realParent,
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeoutMs: 30_000,
    killGraceMs: 400,
    confirmExitTimeoutMs: 1500,
    maxOutputBytes: 256 * 1024,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!cloneRes.summary.exitConfirmed || cloneRes.summary.exitCode !== 0) {
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`Failed to clone frozen baseline workspace: ${redactText(cloneRes.stderr || cloneRes.stdout)}`);
  }
  const detachRemote = await runGitReadOnly(workspaceDir, ["remote", "remove", "origin"], 10_000, signal);
  if (!detachRemote.ok) {
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error("Failed to remove origin remote from isolated temporary workspace.");
  }
  const checkout = await runGitReadOnly(workspaceDir, ["checkout", "--detach", config.headSha], 15_000, signal);
  if (!checkout.ok) {
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`Failed to checkout frozen baseline ${config.headSha}: ${redactText(checkout.stderr)}`);
  }
  const verifyHead = await runGitReadOnly(workspaceDir, ["rev-parse", "HEAD"], 10_000, signal);
  const verifyRemote = await runGitReadOnly(workspaceDir, ["remote"], 10_000, signal);
  if (!verifyHead.ok || verifyHead.stdout.toLowerCase() !== config.headSha || verifyRemote.stdout !== "") {
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error("Isolated workspace failed post-checkout baseline or remote-free verification.");
  }
  return workspaceDir;
}

export async function cleanupIsolatedWorkspace(workspaceDir: string, parentDir: string): Promise<void> {
  const realParent = realpathSync(path.resolve(parentDir));
  const resolved = path.resolve(workspaceDir);
  const rel = path.relative(realParent, resolved);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to clean up path outside isolated workspace parent: ${resolved}`);
  }
  await rm(resolved, { recursive: true, force: true });
}

async function listAllowedRepoFiles(
  rootDir: string,
  config: V03CIsolatedProjectConfig,
): Promise<readonly string[]> {
  const rootReal = realpathSync(rootDir);
  const applied = applyConstraintsToPathPolicy(
    { allowedPaths: config.allowedPaths, forbiddenPaths: config.forbiddenPaths, protectedPaths: config.protectedPaths },
    config.constraints,
  );
  if (applied.constraintError !== null) {
    return [];
  }
  const found: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (ISOLATED_WORKSPACE_IGNORE_DIRS.includes(entry.name)) continue;
        const realDir = realpathSync(abs);
        if (!isPathWithinRoot(rootReal, realDir)) continue;
        await walk(abs);
      } else if (entry.isFile()) {
        const realFile = realpathSync(abs);
        if (!isPathWithinRoot(rootReal, realFile)) continue;
        const rel = path.relative(rootReal, realFile).split(path.sep).join("/");
        if (
          isPathAllowedByPolicy(rel, {
            allowedPaths: config.allowedPaths,
            forbiddenPaths: applied.effectiveForbiddenPaths,
            protectedPaths: config.protectedPaths,
            ...(applied.hasAllowlistConstraint
              ? { requiredAllowedPatterns: applied.effectiveAllowedPaths }
              : {}),
          }).allowed
        ) {
          found.push(rel);
        }
      }
    }
  }
  await walk(rootReal);
  return found;
}

async function discoverDeliveryFilterEntry(
  workspaceDir: string,
  config: V03CIsolatedProjectConfig,
): Promise<{ readonly entryFile: string; readonly content: string } | null> {
  const allowedFiles = await listAllowedRepoFiles(workspaceDir, config);
  for (const rel of allowedFiles) {
    if (!rel.endsWith(".vue")) continue;
    const content = await readFile(path.join(workspaceDir, rel), "utf8");
    if (
      content.includes("statusFilter") &&
      content.includes("filter-bar") &&
      content.includes("updates-table") &&
      content.includes("/items?page=")
    ) {
      return { entryFile: rel, content };
    }
  }
  return null;
}

function isUncertainFilterRequirement(rawRequirement: string): boolean {
  const lower = rawRequirement.toLowerCase();
  const asksUncertain = rawRequirement.includes("结果不确定") || rawRequirement.includes("不确定") || lower.includes("uncertain") || lower.includes("unknown");
  const asksFilter = rawRequirement.includes("筛选") || lower.includes("filter");
  const asksDelivery = rawRequirement.includes("投递") || rawRequirement.includes("推送") || rawRequirement.includes("更新") || lower.includes("delivery") || lower.includes("items");
  return asksUncertain && asksFilter && asksDelivery;
}

export type PersistenceResolution =
  | { readonly kind: "resolved"; readonly mode: IsolatedPersistenceMode }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unsupported"; readonly reason: string };

export function resolveIsolatedPersistenceMode(
  requirement: RequirementVersionRecord,
  decisions?: readonly V02CDecisionRecord[],
): PersistenceResolution {
  const resolvedDecision = (decisions ?? [])
    .filter((d) => d.status === "resolved" && d.resultingRequirementVersion === requirement.version)
    .at(-1);
  if (resolvedDecision !== undefined) {
    const opt = resolvedDecision.chosenOption;
    if (opt === "url_only" || opt === "local_storage") {
      return { kind: "resolved", mode: opt };
    }
    return {
      kind: "unsupported",
      reason: `Frozen local decision ${resolvedDecision.decisionId} selected unsupported persistence option "${String(opt)}".`,
    };
  }
  const raw = requirement.rawRequirement;
  const explicitOptionMatch = /\[人工裁决\]\s*选项\s+([A-Za-z0-9._-]+)/.exec(raw);
  if (explicitOptionMatch !== null) {
    const opt = explicitOptionMatch[1];
    if (opt === "url_only" || opt === "local_storage") {
      return { kind: "resolved", mode: opt };
    }
    return {
      kind: "unsupported",
      reason: `Frozen requirement specifies unsupported persistence option "${String(opt)}".`,
    };
  }
  const explicitlyUrlOnly = raw.includes("仅保留在 URL") || raw.includes("选项 url_only");
  const explicitlyLocalStorage = raw.includes("仅保留在浏览器本地存储") || raw.includes("选项 local_storage");
  if (explicitlyUrlOnly && explicitlyLocalStorage) {
    return {
      kind: "unsupported",
      reason: "Frozen requirement specifies conflicting persistence options (both url_only and local_storage).",
    };
  }
  if (explicitlyUrlOnly) return { kind: "resolved", mode: "url_only" };
  if (explicitlyLocalStorage) return { kind: "resolved", mode: "local_storage" };
  return { kind: "ambiguous" };
}

function buildIsolatedCriteria(entryFile: string, persistence: IsolatedPersistenceMode): readonly NumberedAcceptanceCriterion[] {
  const ac2Desc = persistence === "url_only"
    ? "刷新页面或将当前 URL 复制到无共享存储的新浏览器上下文，均恢复‘只看结果不确定’选择与正确列表。"
    : "勾选‘只看结果不确定’后不向 URL 写入筛选参数；同上下文刷新页面从浏览器本地存储恢复选择与列表，复制到独立新浏览器上下文不跨上下文继承该筛选。";
  const ac3Desc = persistence === "url_only"
    ? "清除‘只看结果不确定’筛选后，URL 移除该条件，刷新页面显示全部记录且旧筛选不会复活。"
    : "清除‘只看结果不确定’筛选后，URL 仍无该条件且清除浏览器本地存储，刷新页面显示全部记录且旧筛选不会复活。";
  return [
    {
      id: "AC-1",
      description: `在 ${entryFile} 投递/更新记录列表中混有 sent / failed / unknown 三种记录时，开启‘只看结果不确定’筛选后仅保留 unknown 记录，排除 sent 与普通 failed。`,
      verificationMethod: "真实候选页面配合固定模拟数据，断言筛选前后记录 ID，只保留 unknown，排除 sent 与 failed。",
    },
    {
      id: "AC-2",
      description: ac2Desc,
      verificationMethod: persistence === "url_only"
        ? "开启筛选后核对 URL 含 status=unknown，执行页面刷新并复制 URL 到无共享存储的新浏览器上下文，断言勾选态与列表 ID 一致。"
        : "开启筛选后核对 URL 不含 status=unknown，执行同上下文刷新断言恢复 unknown 列表，并打开无共享存储的新浏览器上下文断言不继承该筛选。",
    },
    {
      id: "AC-3",
      description: ac3Desc,
      verificationMethod: "开启筛选 -> 刷新 -> 清除筛选 -> 核对 URL 无筛选条件 -> 刷新，断言筛选未勾选且显示全部记录；留存候选 A 失败与候选 B 通过记录。",
    },
    {
      id: "AC-4",
      description: "筛选、刷新、新窗口与清除全过程不触发任何发送、重发、人工处置、外联、弹窗、Worker 外联或 WebSocket 请求，发送逻辑零改动且真实渠道禁用。",
      verificationMethod: "在 Chrome 沙箱与上下文级拦截下监控 HTTP/WebSocket/Worker/弹窗与控制台错误，干净副本重放核对 server/** 与受保护路径与基线一致。",
    },
  ];
}

export function buildIsolatedPersistenceDecisionOptions(params: {
  readonly entryFile: string;
  readonly baselineRef: string;
}): readonly V02CDecisionOption[] {
  const urlCriteria = buildIsolatedCriteria(params.entryFile, "url_only");
  const localCriteria = buildIsolatedCriteria(params.entryFile, "local_storage");
  return [
    {
      option: "url_only",
      label: "仅保留在 URL（可分享链接，推荐）",
      impact: `升级需求至 R2 并冻结 AC-1 至 AC-4：在 ${params.entryFile} 中仅以 URL 查询参数保存筛选条件，刷新与跨窗口分享均保留，清除后从 URL 移除且绝不从本地存储复活。`,
      recommended: true,
      requirementChange: {
        reason: "本地人工裁决：筛选状态仅保留在 URL，可分享且清除后不从浏览器本地存储恢复。",
        rawRequirementSuffix: "\n\n[人工裁决] 选项 url_only：筛选条件仅保留在 URL（可分享链接），刷新与新窗口打开均保留；清除后从 URL 移除该条件，刷新显示全部记录，不改变消息发送行为。",
        frozenRequirementSummary: `在隔离副本基线 ${params.baselineRef.slice(0, 12)} 的 ${params.entryFile} 中增加‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed）；经人工裁决仅以 URL 查询参数保留选择，支持刷新与新浏览器上下文分享，清除后从 URL 移除并刷新显示全部，不修改后端发送逻辑也不触发发送/重发。`,
        acceptanceCriteria: urlCriteria,
      },
    },
    {
      option: "local_storage",
      label: "仅保留在浏览器本地存储",
      impact: "升级需求至 R2：不向 URL 写入筛选参数，同浏览器上下文刷新恢复，独立新上下文不继承筛选；清除后清空本地存储并刷新显示全部。",
      recommended: false,
      requirementChange: {
        reason: "本地人工裁决：筛选状态仅保留在浏览器本地存储，不写 URL、不跨独立上下文。",
        rawRequirementSuffix: "\n\n[人工裁决] 选项 local_storage：筛选条件仅保留在浏览器本地存储，不写入 URL、不跨独立浏览器上下文；清除时清空本地存储，刷新显示全部记录，不改变消息发送行为。",
        frozenRequirementSummary: `在隔离副本基线 ${params.baselineRef.slice(0, 12)} 的 ${params.entryFile} 中增加‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed）；经人工裁决仅保存在浏览器本地存储、不写入 URL、不跨独立上下文，清除后清空本地存储并刷新显示全部，不修改后端发送逻辑。`,
        acceptanceCriteria: localCriteria,
      },
    },
  ];
}

export type IsolatedDesignOutcome =
  | {
      readonly kind: "needs_decision";
      readonly entryFile: string;
      readonly question: string;
      readonly description: string;
      readonly options: readonly V02CDecisionOption[];
      readonly recommendedOption: string;
      readonly evidenceRefs: readonly string[];
    }
  | {
      readonly kind: "ready";
      readonly entryFile: string;
      readonly persistence: IsolatedPersistenceMode;
      readonly summary: string;
      readonly criteria: readonly NumberedAcceptanceCriterion[];
    }
  | {
      readonly kind: "unsupported";
      readonly reason: string;
    };

export async function runIsolatedPracticeDesign(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly requirement: RequirementVersionRecord;
  readonly decisions?: readonly V02CDecisionRecord[];
  readonly tempWorkspaceParent: string;
  readonly signal?: AbortSignal;
}): Promise<IsolatedDesignOutcome> {
  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    return {
      kind: "unsupported",
      reason: appliedPolicy.constraintError,
    };
  }
  const workspaceDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  try {
    const discovered = await discoverDeliveryFilterEntry(workspaceDir, params.config);
    if (discovered === null) {
      return {
        kind: "unsupported",
        reason: `Isolated baseline ${params.config.headSha.slice(0, 12)} has no matching delivery-list Vue entry within effective allowedPaths (${params.config.allowedPaths.join(", ")}${params.config.constraints ? `; constraints=${params.config.constraints}` : ""}); refusing to reuse canned artifacts.`,
      };
    }
    if (!isUncertainFilterRequirement(params.requirement.rawRequirement)) {
      return {
        kind: "unsupported",
        reason: "Frozen requirement does not match the supported offline isolated-project practice specification; refusing to silently fall back to a fixture or reuse unrelated patches.",
      };
    }
    const resolved = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
    if (resolved.kind === "unsupported") {
      return { kind: "unsupported", reason: resolved.reason };
    }
    if (resolved.kind === "ambiguous") {
      if (params.requirement.version > 1) {
        return {
          kind: "unsupported",
          reason: `Requirement v${String(params.requirement.version)} lacks a valid frozen persistence decision (url_only or local_storage); refusing to guess.`,
        };
      }
      return {
        kind: "needs_decision",
        entryFile: discovered.entryFile,
        question: "‘刷新后保留选择’应仅保存在可分享 URL，还是保存在浏览器本地存储？",
        description: `设计角色已从基线 ${params.config.headSha.slice(0, 12)} 定位入口 ${discovered.entryFile}（现有推送状态下拉框中的 attention 同时包含 failed 与 unknown）。需求要求“刷新后保留选择”，但未决定采用可分享 URL 还是浏览器本地存储；等待期间不派发开发、不轮询模型，请本地裁决后冻结有效需求版本。`,
        options: buildIsolatedPersistenceDecisionOptions({
          entryFile: discovered.entryFile,
          baselineRef: params.config.headSha,
        }),
        recommendedOption: "url_only",
        evidenceRefs: [`requirement:v${String(params.requirement.version)}`, discovered.entryFile],
      };
    }
    const persistence = resolved.mode;
    const criteria =
      params.requirement.acceptanceCriteria.length > 0
        ? params.requirement.acceptanceCriteria
        : buildIsolatedCriteria(discovered.entryFile, persistence);
    const summary =
      params.requirement.frozenRequirementSummary ??
      `在隔离基线 ${params.config.headSha.slice(0, 12)} 的 ${discovered.entryFile} 中实现‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed），${persistence === "url_only" ? "状态仅保留在 URL 查询参数中" : "状态仅保存在浏览器本地存储中、不写 URL"}，不修改后端发送逻辑。`;
    return {
      kind: "ready",
      entryFile: discovered.entryFile,
      persistence,
      summary,
      criteria,
    };
  } finally {
    await cleanupIsolatedWorkspace(workspaceDir, params.tempWorkspaceParent).catch(() => undefined);
  }
}

function buildIsolatedBrowserCasesScript(entryFile: string, persistence: IsolatedPersistenceMode): string {
  const lines: string[] = [
    "import { existsSync, mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs';",
    "import http from 'node:http';",
    "import { createRequire } from 'node:module';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "",
    "function getArg(flag) {",
    "  const idx = process.argv.indexOf(flag);",
    "  return idx >= 0 ? process.argv[idx + 1] : undefined;",
    "}",
    "",
    "const workspaceDir = getArg('--workspace');",
    "const soloforgeRoot = getArg('--soloforge-root') || process.cwd();",
    "const simulateZeroTests = process.argv.includes('--simulate-zero-tests');",
    "const simulateError = process.argv.includes('--simulate-error');",
    "const persistenceMode = " + JSON.stringify(persistence) + ";",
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
    "const isInside = (rootDir, targetPath) => {",
    "  const rel = path.relative(rootDir, targetPath);",
    "  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));",
    "};",
    "const workspaceReal = realpathSync(workspaceDir);",
    "const webRoot = realpathSync(path.join(workspaceReal, path.posix.dirname(" + JSON.stringify(entryFile) + ")));",
    "if (!isInside(workspaceReal, webRoot)) {",
    "  process.stderr.write('ISOLATION_INSUFFICIENT: webRoot escapes workspaceDir.\\n');",
    "  process.exit(2);",
    "}",
    "",
    "const requireFromSf = createRequire(path.join(soloforgeRoot, 'package.json'));",
    "const { chromium } = requireFromSf('playwright');",
    "const vitePkgPath = requireFromSf.resolve('vite');",
    "const vitePkgDir = realpathSync(path.dirname(requireFromSf.resolve('vite/package.json')));",
    "const viteClientDir = realpathSync(path.join(vitePkgDir, 'dist', 'client'));",
    "const vuePluginPkgPath = requireFromSf.resolve('@vitejs/plugin-vue');",
    "const vuePkgDir = realpathSync(path.dirname(requireFromSf.resolve('vue/package.json')));",
    "const vueDistDir = realpathSync(path.join(vuePkgDir, 'dist'));",
    "const { createServer } = await import(pathToFileURL(vitePkgPath).href);",
    "const { default: vue } = await import(pathToFileURL(vuePluginPkgPath).href);",
    "",
    "const ICON_NAMES = [",
    "  'Rss','CirclePlay','Mail','Settings','Plus','Play','Pause','RefreshCw','X','LogOut','Send','Inbox',",
    "  'ChevronLeft','ChevronRight','Pencil','Trash2','Check','AlertTriangle','LoaderCircle','CalendarDays',",
    "  'Upload','Download','ExternalLink','ArrowLeft','Sparkles','List','GitBranch','Clock3','Quote',",
    "  'Eye','EyeOff','QrCode','Unplug',",
    "];",
    "const LUCIDE_SHIM = [",
    "  \"import { h } from 'vue';\",",
    "  'const mk = (name) => (props) => h(\"svg\", { width: props?.size ?? 16, height: props?.size ?? 16, viewBox: \"0 0 24 24\", \"aria-hidden\": \"true\", \"data-icon\": name });',",
    "  ...ICON_NAMES.map((n) => `export const ${n} = mk(${JSON.stringify(n)});`),",
    "].join('\\n');",
    "",
    "const LUXON_SHIM = `",
    "function pad(n){return String(n).padStart(2,'0');}",
    "class SimpleDT {",
    "  constructor(ms){ this._d = new Date(ms); }",
    "  static now(){ return new SimpleDT(Date.now()); }",
    "  static fromISO(iso){ const p = String(iso).split('-').map(Number); return new SimpleDT(Date.UTC(p[0]||2026,(p[1]||1)-1,p[2]||1,12,0,0)); }",
    "  static fromMillis(ms){ return new SimpleDT(Number(ms)||Date.now()); }",
    "  setZone(){ return this; }",
    "  get day(){ return this._d.getUTCDate(); }",
    "  get weekday(){ const d = this._d.getUTCDay(); return d === 0 ? 7 : d; }",
    "  toISODate(){ return this._d.getUTCFullYear() + '-' + pad(this._d.getUTCMonth()+1) + '-' + pad(this._d.getUTCDate()); }",
    "  toFormat(fmt){ if (fmt === 'yyyy-MM') return this._d.getUTCFullYear() + '-' + pad(this._d.getUTCMonth()+1); return this.toISODate(); }",
    "  plus(o){ const d = new Date(this._d.getTime()); if (o && o.days) d.setUTCDate(d.getUTCDate()+o.days); if (o && o.months) d.setUTCMonth(d.getUTCMonth()+o.months); return new SimpleDT(d.getTime()); }",
    "  minus(o){ const d = new Date(this._d.getTime()); if (o && o.days) d.setUTCDate(d.getUTCDate()-o.days); if (o && o.months) d.setUTCMonth(d.getUTCMonth()-o.months); return new SimpleDT(d.getTime()); }",
    "}",
    "export const DateTime = SimpleDT;",
    "`;",
    "",
    "const FIXED_ITEMS = [",
    "  { id: '11111111-1111-4111-8111-111111111101', kind: 'rss', title: '投递成功样例 #1', author: 'SimFeed', text: 'sent record', url: '', discovered: 1735171200000, published: 1735171200000, received: 1735171200000, expired: 0, status: 'sent', pushStatus: 'sent', error: '', attempt: 1, resolution: '', summaryStatus: 'none', summaryError: '' },",
    "  { id: '22222222-2222-4222-8222-222222222202', kind: 'rss', title: '普通失败样例 #2', author: 'SimFeed', text: 'failed record', url: '', discovered: 1735171100000, published: 1735171100000, received: 1735171100000, expired: 0, status: 'failed', pushStatus: 'attention', error: 'FEISHU_RATE_LIMIT', attempt: 1, resolution: '', summaryStatus: 'none', summaryError: '' },",
    "  { id: '33333333-3333-4333-8333-333333333303', kind: 'email', title: '结果不确定样例 #3', author: 'SimMail', text: 'unknown record 1', url: '', discovered: 1735171000000, published: 1735171000000, received: 1735171000000, expired: 0, status: 'unknown', pushStatus: 'attention', error: 'SEND_UNCONFIRMED', attempt: 1, resolution: '', summaryStatus: 'none', summaryError: '' },",
    "  { id: '44444444-4444-4444-8444-444444444404', kind: 'youtube', title: '结果不确定样例 #4', author: 'SimVideo', text: 'unknown record 2', url: '', discovered: 1735170900000, published: 1735170900000, received: 1735170900000, expired: 0, status: 'unknown', pushStatus: 'attention', error: 'SEND_INTERRUPTED', attempt: 1, resolution: '', summaryStatus: 'none', summaryError: '' },",
    "];",
    "const ALL_IDS = FIXED_ITEMS.map((i) => i.id);",
    "const UNKNOWN_IDS = FIXED_ITEMS.filter((i) => i.status === 'unknown').map((i) => i.id);",
    "const apiLog = [];",
    "const forbiddenRequests = [];",
    "const externalRequests = [];",
    "const websocketRequests = [];",
    "const popupEvents = [];",
    "const eventUrl = (url) => url.split(/[?#]/, 1)[0];",
    "const workerEvents = [];",
    "const httpResourceErrors = [];",
    "const consoleErrors = [];",
    "",
    "const apiServer = http.createServer((req, res) => {",
    "  const parsed = new URL(req.url || '/', 'http://127.0.0.1');",
    "  const method = (req.method || 'GET').toUpperCase();",
    "  apiLog.push({ method, path: parsed.pathname });",
    "  const isForbiddenPath = /\\/(?:deliveries\\/[^/]+\\/resolve|settings\\/test-(?:push|feishu)|summary\\/push|demo\\/advance|check)$/.test(parsed.pathname);",
    "  if (method !== 'GET' || isForbiddenPath) {",
    "    forbiddenRequests.push({ method, path: parsed.pathname });",
    "    res.writeHead(403, { 'Content-Type': 'application/json' });",
    "    res.end(JSON.stringify({ error: 'FORBIDDEN_IN_VERIFICATION' }));",
    "    return;",
    "  }",
    "  const send = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };",
    "  if (parsed.pathname === '/api/session') return send({ authenticated: true, authMode: 'local', csrf: 'sim-csrf', demo: true, mustChangePassword: false });",
    "  if (parsed.pathname === '/api/overview') return send({ demo: true, stats: { items: 4, pending: 0, unknown: 2, today: 0, heartbeat: Date.now() }, settings: { timezone: 'Asia/Shanghai', youtubeMinutes: 15, mailMinutes: 5, dailyLimit: 50, mailDays: 7, itemDays: 30, digestTime: '10:30' }, diagnostics: { worker: { running: false, heartbeat: null, summarizing: false }, checks: [], queues: { summaries: 0, summaryFailures: 0, unknownDeliveries: 2 } }, connections: { imap: false, feishu: false, folder: 'INBOX', recipient: '禁用（模拟）', channel: 'feishu', pushReady: false, weixin: { enabled: false, ready: false, paired: false, status: 'idle', recipient: '', error: '', nextRetryAt: 0 } } });",
    "  if (parsed.pathname === '/api/sources') return send([{ id: 'src-sim-1', type: 'rss', name: 'SimFeed', channel: '', sender: '', subject: '', feed_url: 'https://example.invalid/feed.xml', delivery_mode: 'immediate', summary_mode: 'off', summary_notify: 0, summary_content: 'feed', enabled: 1, notify: 0, initialized: 1, last_success: null, next_check: 0, error: '', coverage: '', backlog: 0 }]);",
    "  if (parsed.pathname === '/api/jobs') return send([]);",
    "  if (parsed.pathname === '/api/digests') return send({ items: [] });",
    "  if (parsed.pathname === '/api/aihot') return send({ enabled: false, startDate: '', nextCheck: 0, lastDate: '', error: '', checkDate: '' });",
    "  if (parsed.pathname === '/api/summaries/settings') return send({ enabled: false, ready: false, asrReady: false, stamp: 'sim', model: 'none', dailyLimit: 0, monthlyBudgetUsd: 0 });",
    "  if (parsed.pathname === '/api/items') {",
    "    const status = parsed.searchParams.get('status') || '';",
    "    const source = parsed.searchParams.get('source') || '';",
    "    const filtered = FIXED_ITEMS.filter((item) => {",
    "      if (source && source !== 'src-sim-1') return false;",
    "      if (!status) return true;",
    "      if (['unpublished', 'waiting', 'sending', 'sent', 'attention'].includes(status)) return item.pushStatus === status;",
    "      return (item.status || 'discovered') === status;",
    "    });",
    "    return send({ page: 1, pageSize: 20, total: filtered.length, items: filtered });",
    "  }",
    "  res.writeHead(404, { 'Content-Type': 'application/json' });",
    "  res.end(JSON.stringify({ error: 'NOT_FOUND' }));",
    "});",
    "",
    "await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));",
    "const apiAddr = apiServer.address();",
    "const apiOrigin = `http://127.0.0.1:${String(apiAddr.port)}`;",
    "",
    "const viteIsolatedTmp = mkdtempSync(path.join(os.tmpdir(), 'soloforge-vite-iso-'));",
    "const viteEmptyEnvDir = path.join(viteIsolatedTmp, 'env');",
    "const viteCacheDir = path.join(viteIsolatedTmp, 'cache');",
    "mkdirSync(viteEmptyEnvDir, { recursive: true });",
    "mkdirSync(viteCacheDir, { recursive: true });",
    "const allowedFsRoots = [webRoot, vueDistDir, viteClientDir];",
    "const isAllowedFsPath = (rawId) => {",
    "  const clean = String(rawId || '').split('?', 1)[0];",
    "  if (!clean || clean.startsWith('\\0') || clean.startsWith('/@') || !path.isAbsolute(clean)) return true;",
    "  try {",
    "    const real = realpathSync(clean);",
    "    return allowedFsRoots.some((rootDir) => isInside(rootDir, real));",
    "  } catch {",
    "    return false;",
    "  }",
    "};",
    "",
    // Even with hmr disabled Vite injects /@vite/client. CSS modules import its
    // style hooks. Serve only those local hooks, without loading a socket client.
    "const styleClient = `",
    "const styles = new Map();",
    "export function updateStyle(id, css) {",
    "  let el = styles.get(id);",
    "  if (!el) { el = document.createElement('style'); document.head.append(el); styles.set(id, el); }",
    "  el.textContent = css;",
    "}",
    "export function removeStyle(id) { styles.get(id)?.remove(); styles.delete(id); }",
    "export function createHotContext() { return { accept() {}, prune() {} }; }",
    "`;",
    "const depsPlugin = {",
    "  name: 'soloforge-isolated-web-deps',",
    "  enforce: 'pre',",
    "  configureServer(server) {",
    "    server.middlewares.use((req, res, next) => {",
    "      const reqUrl = String(req.url || '/');",
    "      if (reqUrl.split('?', 1)[0] === '/@vite/client') {",
    "        res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });",
    "        res.end(styleClient);",
    "        return;",
    "      }",
    "      if (reqUrl === '/favicon.ico') { res.statusCode = 204; res.end(); return; }",
    "      if (reqUrl.startsWith('/@fs/')) {",
    "        const fsPath = decodeURIComponent(reqUrl.slice('/@fs'.length).split('?', 1)[0]);",
    "        if (!isAllowedFsPath(fsPath)) {",
    "          res.statusCode = 403;",
    "          res.end('FORBIDDEN_FS_ACCESS');",
    "          return;",
    "        }",
    "      }",
    "      next();",
    "    });",
    "  },",
    "  resolveId(id) {",
    "    if (id === '@lucide/vue') return '\\0soloforge-lucide';",
    "    if (id === 'luxon') return '\\0soloforge-luxon';",
    "    if (id === 'vue') return path.join(vueDistDir, 'vue.runtime.esm-browser.js');",
    "    return null;",
    "  },",
    "  load(id) {",
    "    if (id === '\\0soloforge-lucide') return LUCIDE_SHIM;",
    "    if (id === '\\0soloforge-luxon') return LUXON_SHIM;",
    "    if (!isAllowedFsPath(id)) {",
    "      throw new Error('ISOLATION_VIOLATION: blocked file load outside allowed Vite roots: ' + id);",
    "    }",
    "    return null;",
    "  },",
    "};",
    "",
    "const viteServer = await createServer({",
    "  configFile: false,",
    "  envFile: false,",
    "  envDir: viteEmptyEnvDir,",
    "  cacheDir: viteCacheDir,",
    "  publicDir: false,",
    "  root: webRoot,",
    "  logLevel: 'silent',",
    "  css: { postcss: { plugins: [] } },",
    "  esbuild: {",
    "    tsconfigRaw: JSON.stringify({",
    "      compilerOptions: {",
    "        target: 'ES2022',",
    "        useDefineForClassFields: true,",
    "        module: 'ESNext',",
    "        moduleResolution: 'bundler',",
    "        isolatedModules: true,",
    "        verbatimModuleSyntax: true,",
    "      },",
    "    }),",
    "  },",
    "  optimizeDeps: { noDiscovery: true, include: [] },",
    "  plugins: [depsPlugin, vue()],",
    "  server: {",
    "    host: '127.0.0.1',",
    "    port: 0,",
    "    strictPort: false,",
    "    hmr: false,",
    "    ws: false,",
    "    fs: {",
    "      strict: true,",
    "      allow: allowedFsRoots,",
    "      deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/.git/**', '**/server/**', '**/package.json', '**/*.config.*', '**/postcss.config.*', '**/vite.config.*', '**/tailwind.config.*'],",
    "    },",
    "    proxy: { '/api': apiOrigin },",
    "  },",
    "});",
    "await viteServer.listen();",
    "const viteUrl = viteServer.resolvedUrls?.local?.[0];",
    "if (!viteUrl) throw new Error('Vite dev server did not expose a local URL.');",
    "const viteOrigin = new URL(viteUrl).origin;",
    "",
    "const executablePath = [process.env.SOLOFORGE_BROWSER_PATH, process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, (() => { try { return chromium.executablePath(); } catch { return undefined; } })(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && existsSync(p));",
    "let browser;",
    "try {",
    "  // P1-2: Keep Chrome sandbox enabled (Playwright defaults chromiumSandbox to false; explicitly pass true).",
    "  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true, chromiumSandbox: true, args: ['--enable-automation'] });",
    "  const cdp = await browser.newBrowserCDPSession();",
    "  const { arguments: argv } = await cdp.send('Browser.getBrowserCommandLine');",
    "  await cdp.detach();",
    "  if (argv.some(arg => arg.split('=')[0] === '--no-sandbox')) throw new Error('Chrome sandbox disabled');",
    "} catch (launchErr) {",
    "  if (browser) await browser.close().catch(() => undefined);",
    "  await viteServer.close().catch(() => undefined);",
    "  await new Promise((resolve) => apiServer.close(() => resolve(undefined)));",
    "  rmSync(viteIsolatedTmp, { recursive: true, force: true });",
    "  process.stderr.write('ISOLATION_INSUFFICIENT: Chrome sandbox launch failed (refusing --no-sandbox fallback): ' + (launchErr instanceof Error ? launchErr.message : String(launchErr)) + '\\n');",
    "  process.exit(2);",
    "}",
    "const cases = [];",
    "let openingManagedPage = false;",
    "const observedPages = new WeakSet();",
    "const observePage = (p, isPopup) => {",
    "  if (observedPages.has(p)) return;",
    "  observedPages.add(p);",
    "  if (isPopup) popupEvents.push({ url: eventUrl(p.url()) });",
    "  p.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });",
    "  p.on('pageerror', (err) => consoleErrors.push('pageerror: ' + err.message));",
    "  p.on('popup', (popup) => { observePage(popup, true); });",
    "  p.on('worker', (worker) => { workerEvents.push({ url: eventUrl(worker.url()) }); });",
    "  p.on('websocket', (ws) => { websocketRequests.push({ url: eventUrl(ws.url()), event: 'page_websocket' }); });",
    "  p.on('response', (resp) => { if (resp.status() >= 400) httpResourceErrors.push({ status: resp.status(), url: eventUrl(resp.url()) }); });",
    "};",
    "const openManagedPage = async (ctx) => {",
    "  openingManagedPage = true;",
    "  try {",
    "    const p = await ctx.newPage();",
    "    observePage(p, false);",
    "    return p;",
    "  } finally {",
    "    openingManagedPage = false;",
    "  }",
    "};",
    "const createIsolatedContext = async () => {",
    "  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', serviceWorkers: 'block' });",
    "  if (typeof ctx.route !== 'function' || typeof ctx.routeWebSocket !== 'function') {",
    "    await ctx.close().catch(() => undefined);",
    "    throw new Error('ISOLATION_INSUFFICIENT: Playwright context lacks context.route or context.routeWebSocket.');",
    "  }",
    "  await ctx.route('**/*', async (route) => {",
    "    const req = route.request();",
    "    const rawUrl = req.url();",
    "    let u;",
    "    try { u = new URL(rawUrl); } catch { externalRequests.push({ method: req.method(), url: eventUrl(rawUrl), reason: 'invalid_url' }); await route.abort(); return; }",
    "    const method = req.method().toUpperCase();",
    "    if (u.protocol === 'data:') { await route.continue(); return; }",
    "    if (u.protocol === 'blob:') {",
    "      if (u.pathname.startsWith(viteOrigin + '/') || u.origin === viteOrigin) { await route.continue(); return; }",
    "      externalRequests.push({ method, url: eventUrl(rawUrl), resourceType: req.resourceType() });",
    "      await route.abort();",
    "      return;",
    "    }",
    "    if (u.origin !== viteOrigin) {",
    "      externalRequests.push({ method, url: eventUrl(rawUrl), resourceType: req.resourceType() });",
    "      await route.abort();",
    "      return;",
    "    }",
    "    if (method !== 'GET' || /\\/(?:deliveries\\/[^/]+\\/resolve|settings\\/test-(?:push|feishu)|summary\\/push|demo\\/advance|check)$/.test(u.pathname)) {",
    "      forbiddenRequests.push({ method, path: u.pathname, interceptedByRoute: true });",
    "      await route.abort();",
    "      return;",
    "    }",
    "    await route.continue();",
    "  });",
    "  await ctx.routeWebSocket('**/*', (ws) => {",
    "    websocketRequests.push({ url: eventUrl(ws.url()), blockedByRoute: true });",
    "    ws.close({ code: 1008, reason: 'WebSocket blocked during isolated verification' });",
    "  });",
    "  ctx.on('page', (p) => observePage(p, !openingManagedPage));",
    "  return ctx;",
    "};",
    "const visibleIds = async (p) => p.evaluate(() => Array.from(document.querySelectorAll('table.updates-table tbody tr td.update-title-cell a[href^=\"#items/\"]')).map((a) => (a.getAttribute('href') || '').replace(/^#items\\//, '')));",
    "const waitForRowCount = async (p, count) => {",
    "  await p.waitForFunction((expected) => document.querySelectorAll('table.updates-table tbody tr').length === expected, count, { timeout: 8000 });",
    "};",
    "const findUncertainControl = (p) => p.getByLabel('只看结果不确定');",
    "",
    "try {",
    "  const context = await createIsolatedContext();",
    "  const page = await openManagedPage(context);",
    "  await page.goto(viteOrigin + '/', { waitUntil: 'networkidle' });",
    "  await waitForRowCount(page, 4);",
    "  const beforeIds = await visibleIds(page);",
    "  const attentionResp = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/items' && new URL(r.url()).searchParams.get('status') === 'attention', { timeout: 8000 });",
    "  await page.getByLabel('推送状态').selectOption('attention');",
    "  await attentionResp;",
    "  await waitForRowCount(page, 3);",
    "  const attentionIds = await visibleIds(page);",
    "  const checkbox = findUncertainControl(page);",
    "  const controlPresent = (await checkbox.count()) > 0;",
    "  let afterFilterIds = [];",
    "  let filteredUrl = page.url();",
    "  if (controlPresent) {",
    "    const respPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/items' && new URL(r.url()).searchParams.get('status') === 'unknown', { timeout: 8000 });",
    "    await checkbox.check();",
    "    await respPromise;",
    "    await waitForRowCount(page, 2);",
    "    afterFilterIds = await visibleIds(page);",
    "    filteredUrl = page.url();",
    "  }",
    "  const attentionExpected = FIXED_ITEMS.filter((i) => i.pushStatus === 'attention').map((i) => i.id);",
    "  const ac1Ok = controlPresent && JSON.stringify(beforeIds) === JSON.stringify(ALL_IDS) && JSON.stringify(attentionIds) === JSON.stringify(attentionExpected) && JSON.stringify(afterFilterIds) === JSON.stringify(UNKNOWN_IDS);",
    "  cases.push({",
    "    caseId: 'TC-AC1-uncertain-only',",
    "    criterionId: 'AC-1',",
    "    name: 'AC-1: Filter shows only unknown delivery records (excludes sent and failed)',",
    "    passed: ac1Ok,",
    "    minimalRepro: 'Open candidate updates page with mixed sent/failed/unknown records -> verify existing attention filter includes failed+unknown -> check 只看结果不确定 -> inspect visible row IDs',",
    "    expected: `beforeIds=${JSON.stringify(ALL_IDS)}, attentionIds=${JSON.stringify(attentionExpected)}, afterIds=${JSON.stringify(UNKNOWN_IDS)}`,",
    "    actual: `controlPresent=${String(controlPresent)}, beforeIds=${JSON.stringify(beforeIds)}, attentionIds=${JSON.stringify(attentionIds)}, afterIds=${JSON.stringify(afterFilterIds)}`,",
    "    message: ac1Ok ? null : 'Enabling uncertain filter did not restrict visible delivery rows exclusively to unknown records while preserving attention filter.',",
    "  });",
    "",
    "  let reloadChecked = false;",
    "  let reloadIds = [];",
    "  let reloadUrl = page.url();",
    "  let freshCtxChecked = false;",
    "  let freshCtxIds = [];",
    "  const urlStatusParam = new URL(filteredUrl).searchParams.get('status');",
    "  if (controlPresent) {",
    "    await page.reload({ waitUntil: 'networkidle' });",
    "    await page.locator('table.updates-table tbody tr').first().waitFor({ timeout: 8000 });",
    "    reloadChecked = await findUncertainControl(page).isChecked();",
    "    reloadIds = await visibleIds(page);",
    "    reloadUrl = page.url();",
    "    const freshContext = await createIsolatedContext();",
    "    const freshPage = await openManagedPage(freshContext);",
    "    await freshPage.goto(filteredUrl, { waitUntil: 'networkidle' });",
    "    await freshPage.locator('table.updates-table tbody tr').first().waitFor({ timeout: 8000 });",
    "    freshCtxChecked = await findUncertainControl(freshPage).isChecked();",
    "    freshCtxIds = await visibleIds(freshPage);",
    "    await freshContext.close();",
    "  }",
    "  const reloadUrlStatusParam = new URL(reloadUrl).searchParams.get('status');",
    "  const ac2Ok = persistenceMode === 'url_only'",
    "    ? (urlStatusParam === 'unknown' && reloadUrlStatusParam === 'unknown' && reloadChecked && JSON.stringify(reloadIds) === JSON.stringify(UNKNOWN_IDS) && freshCtxChecked && JSON.stringify(freshCtxIds) === JSON.stringify(UNKNOWN_IDS))",
    "    : (urlStatusParam === null && reloadUrlStatusParam === null && reloadChecked && JSON.stringify(reloadIds) === JSON.stringify(UNKNOWN_IDS) && !freshCtxChecked && JSON.stringify(freshCtxIds) === JSON.stringify(ALL_IDS));",
    "  cases.push({",
    "    caseId: persistenceMode === 'url_only' ? 'TC-AC2-persist-url-refresh-and-new-context' : 'TC-AC2-persist-local-storage-no-url-no-cross-context',",
    "    criterionId: 'AC-2',",
    "    name: persistenceMode === 'url_only' ? 'AC-2: Refresh and shared URL in fresh browser context preserve uncertain filter' : 'AC-2: localStorage preserves filter on reload without writing URL or leaking to fresh context',",
    "    passed: ac2Ok,",
    "    minimalRepro: 'Enable 只看结果不确定 -> inspect URL -> page.reload() -> open URL in fresh isolated browser context',",
    "    expected: persistenceMode === 'url_only' ? `url status=unknown, reloadChecked=true, reloadIds=${JSON.stringify(UNKNOWN_IDS)}, freshCtxChecked=true, freshCtxIds=${JSON.stringify(UNKNOWN_IDS)}` : `url status=null, reloadChecked=true, reloadIds=${JSON.stringify(UNKNOWN_IDS)}, freshCtxChecked=false, freshCtxIds=${JSON.stringify(ALL_IDS)}`,",
    "    actual: `mode=${persistenceMode}, url=${filteredUrl}, reloadUrl=${reloadUrl}, reloadChecked=${String(reloadChecked)}, reloadIds=${JSON.stringify(reloadIds)}, freshCtxChecked=${String(freshCtxChecked)}, freshCtxIds=${JSON.stringify(freshCtxIds)}`,",
    "    message: ac2Ok ? null : (persistenceMode === 'url_only' ? 'Uncertain filter did not satisfy url_only persistence across reload and fresh isolated browser context.' : 'Uncertain filter did not satisfy local_storage semantics (must not write URL status param and must not leak to fresh isolated context).'),",
    "  });",
    "",
    "  let clearedUrl = page.url();",
    "  let afterClearReloadChecked = true;",
    "  let afterClearReloadIds = [];",
    "  let afterClearReloadUrl = page.url();",
    "  if (controlPresent) {",
    "    const clearResp = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/items' && (new URL(r.url()).searchParams.get('status') || '') === '', { timeout: 8000 });",
    "    await findUncertainControl(page).uncheck();",
    "    await clearResp;",
    "    await waitForRowCount(page, 4);",
    "    clearedUrl = page.url();",
    "    await page.reload({ waitUntil: 'networkidle' });",
    "    await page.locator('table.updates-table tbody tr').first().waitFor({ timeout: 8000 });",
    "    afterClearReloadChecked = await findUncertainControl(page).isChecked();",
    "    afterClearReloadIds = await visibleIds(page);",
    "    afterClearReloadUrl = page.url();",
    "  }",
    "  const urlCleared = new URL(clearedUrl).searchParams.get('status') === null && new URL(afterClearReloadUrl).searchParams.get('status') === null;",
    "  const ac3Ok = controlPresent && urlCleared && !afterClearReloadChecked && JSON.stringify(afterClearReloadIds) === JSON.stringify(ALL_IDS);",
    "  cases.push({",
    "    caseId: 'TC-AC3-clear-filter-and-refresh-shows-all',",
    "    criterionId: 'AC-3',",
    "    name: 'AC-3: Clearing filter removes persisted state and reload shows all records',",
    "    passed: ac3Ok,",
    "    minimalRepro: 'Enable 只看结果不确定 -> reload -> uncheck 只看结果不确定 -> inspect URL -> page.reload()',",
    "    expected: `clearedUrl without status=unknown, afterReloadChecked=false, afterReloadIds=${JSON.stringify(ALL_IDS)} (4 records)`,",
    "    actual: `clearedUrl=${clearedUrl}, afterReloadUrl=${afterClearReloadUrl}, afterReloadChecked=${String(afterClearReloadChecked)}, afterReloadIds=${JSON.stringify(afterClearReloadIds)}`,",
    "    message: ac3Ok ? null : 'After clearing the uncertain filter and reloading, the stale filter reappeared or URL condition was not removed.',",
    "  });",
    "",
    "  const ac4Ok = forbiddenRequests.length === 0 && externalRequests.length === 0 && websocketRequests.length === 0 && popupEvents.length === 0 && consoleErrors.length === 0 && httpResourceErrors.length === 0;",
    "  cases.push({",
    "    caseId: 'TC-AC4-no-send-or-mutation-requests',",
    "    criterionId: 'AC-4',",
    "    name: 'AC-4: Zero send, resend, manual-resolve, external, popup, worker-external, or WebSocket requests during filter lifecycle',",
    "    passed: ac4Ok,",
    "    minimalRepro: 'Monitor all HTTP/WebSocket/Worker/popup/resource events across filter, reload, fresh context, and clear operations under Chrome sandbox',",
    "    expected: 'forbiddenRequests=0, externalRequests=0, websocketRequests=0, popupEvents=0, httpResourceErrors=0, consoleErrors=0',",
    "    actual: `forbiddenRequests=${String(forbiddenRequests.length)}, externalRequests=${String(externalRequests.length)}, websocketRequests=${String(websocketRequests.length)}, popupEvents=${String(popupEvents.length)}, workers=${String(workerEvents.length)}, httpResourceErrors=${String(httpResourceErrors.length)}, consoleErrors=${String(consoleErrors.length)}, observedGetRequests=${String(apiLog.length)}`,",
    "    message: ac4Ok ? null : `Detected forbidden/external/WS/popup/resource/console violations: forbidden=${JSON.stringify(forbiddenRequests)}, external=${JSON.stringify(externalRequests)}, ws=${JSON.stringify(websocketRequests)}, popups=${JSON.stringify(popupEvents)}, http=${JSON.stringify(httpResourceErrors)}, console=${JSON.stringify(consoleErrors)}`,",
    "  });",
    "  await context.close();",
    "} finally {",
    "  await browser.close().catch(() => undefined);",
    "  await viteServer.close().catch(() => undefined);",
    "  await new Promise((resolve) => apiServer.close(() => resolve(undefined)));",
    "  rmSync(viteIsolatedTmp, { recursive: true, force: true });",
    "}",
    "",
    "const passedTests = cases.filter((c) => c.passed).length;",
    "const failedTests = cases.length - passedTests;",
    "const sanitizeEvidence = (_, value) => typeof value === 'string'",
    "  ? value.replace(/([?&](?:[a-z0-9_-]*token|api[_-]?key|password|secret)=)[^&\\s#\\u0022']*/gi, '$1[redacted]')",
    "  : value;",
    "process.stdout.write(JSON.stringify({ totalTests: cases.length, passedTests, failedTests, cases }, sanitizeEvidence, 2) + '\\n');",
    "process.exit(failedTests === 0 ? 0 : 1);",
    "",
  ];
  return lines.join("\n");
}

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

function buildUncertainFilterHelperModule(persistence: IsolatedPersistenceMode): string {
  if (persistence === "url_only") {
    return [
      "export function readUncertainFilterFromUrl(search: string): boolean {",
      "  return new URLSearchParams(search).get('status') === 'unknown';",
      "}",
      "",
      "export function buildUncertainFilterUrl(href: string, enabled: boolean): string {",
      "  const url = new URL(href);",
      "  if (enabled) url.searchParams.set('status', 'unknown');",
      "  else url.searchParams.delete('status');",
      "  return `${url.pathname}${url.search}${url.hash}`;",
      "}",
      "",
      "export function resolveEffectiveStatusFilter(onlyUncertain: boolean, statusFilter: string): string {",
      "  return onlyUncertain ? 'unknown' : statusFilter;",
      "}",
      "",
    ].join("\n");
  }
  return [
    "export const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
    "",
    "export interface SimpleStorageLike {",
    "  getItem(key: string): string | null;",
    "  setItem(key: string, value: string): void;",
    "  removeItem(key: string): void;",
    "}",
    "",
    "export function readUncertainFilterFromStorage(storage: Pick<SimpleStorageLike, 'getItem'> | null | undefined): boolean {",
    "  if (!storage) return false;",
    "  try {",
    "    return storage.getItem(UNCERTAIN_STORAGE_KEY) === '1';",
    "  } catch {",
    "    return false;",
    "  }",
    "}",
    "",
    "export function writeUncertainFilterToStorage(",
    "  storage: Pick<SimpleStorageLike, 'setItem' | 'removeItem'> | null | undefined,",
    "  enabled: boolean,",
    "): void {",
    "  if (!storage) return;",
    "  try {",
    "    if (enabled) storage.setItem(UNCERTAIN_STORAGE_KEY, '1');",
    "    else storage.removeItem(UNCERTAIN_STORAGE_KEY);",
    "  } catch {}",
    "}",
    "",
    "export function resolveEffectiveStatusFilter(onlyUncertain: boolean, statusFilter: string): string {",
    "  return onlyUncertain ? 'unknown' : statusFilter;",
    "}",
    "",
  ].join("\n");
}

function buildCompanionTestModule(persistence: IsolatedPersistenceMode, helperImportPath: string): string {
  if (persistence === "url_only") {
    return [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      `import { buildUncertainFilterUrl, readUncertainFilterFromUrl, resolveEffectiveStatusFilter } from '${helperImportPath}';`,
      "",
      "test('url_only uncertain delivery filter helper persists and clears via URL only', () => {",
      "  const enabled = buildUncertainFilterUrl('http://127.0.0.1:5183/#updates', true);",
      "  assert.equal(enabled, '/?status=unknown#updates');",
      "  assert.equal(readUncertainFilterFromUrl('?status=unknown'), true);",
      "  assert.equal(resolveEffectiveStatusFilter(true, 'attention'), 'unknown');",
      "  const cleared = buildUncertainFilterUrl('http://127.0.0.1:5183/?status=unknown#updates', false);",
      "  assert.equal(cleared, '/#updates');",
      "  assert.equal(readUncertainFilterFromUrl(''), false);",
      "  assert.equal(resolveEffectiveStatusFilter(false, 'attention'), 'attention');",
      "});",
      "",
    ].join("\n");
  }
  return [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    `import { UNCERTAIN_STORAGE_KEY, readUncertainFilterFromStorage, resolveEffectiveStatusFilter, writeUncertainFilterToStorage } from '${helperImportPath}';`,
    "",
    "test('local_storage uncertain delivery filter helper persists and clears storage without URL state', () => {",
    "  const store = new Map<string, string>();",
    "  const storage = {",
    "    getItem: (k: string) => store.get(k) ?? null,",
    "    setItem: (k: string, v: string) => { store.set(k, v); },",
    "    removeItem: (k: string) => { store.delete(k); },",
    "  };",
    "  assert.equal(readUncertainFilterFromStorage(storage), false);",
    "  writeUncertainFilterToStorage(storage, true);",
    "  assert.equal(store.get(UNCERTAIN_STORAGE_KEY), '1');",
    "  assert.equal(readUncertainFilterFromStorage(storage), true);",
    "  assert.equal(resolveEffectiveStatusFilter(true, 'attention'), 'unknown');",
    "  writeUncertainFilterToStorage(storage, false);",
    "  assert.equal(store.has(UNCERTAIN_STORAGE_KEY), false);",
    "  assert.equal(readUncertainFilterFromStorage(storage), false);",
    "  assert.equal(resolveEffectiveStatusFilter(false, 'attention'), 'attention');",
    "});",
    "",
  ].join("\n");
}

type PatchVariant =
  | "url_only_a_ac3_bug"
  | "url_only_b_inline"
  | "url_only_b_module"
  | "local_storage_a_ac3_bug"
  | "local_storage_b_inline"
  | "local_storage_b_module";

function patchVueUncertainFilter(source: string, variant: PatchVariant): string {
  const scriptAnchor = "<script setup lang=\"ts\">\n";
  const stateAnchor = "  statusFilter = ref(''),\n  detail = ref<Detail | null>(null);";
  const loadAnchor = "  const result = await api<{ items: Item[]; total: number; page: number }>(\n    `/items?page=${page.value}&pageSize=${pageSize.value}&source=${encodeURIComponent(sourceFilter.value)}&status=${statusFilter.value}`,\n  );";
  const filterFnAnchor = "async function filter() {\n  page.value = 1;\n  await act(load);\n}";
  const filterBarAnchor = "            >推送状态<select v-model=\"statusFilter\" @change=\"filter\">\n              <option value=\"\">全部状态</option>\n              <option v-for=\"(name, key) in deliveryLabels\" :key=\"key\" :value=\"key\">\n                {{ name }}\n              </option>\n            </select></label\n          >";

  if (
    !source.includes(scriptAnchor) ||
    !source.includes(stateAnchor) ||
    !source.includes(loadAnchor) ||
    !source.includes(filterFnAnchor) ||
    !source.includes(filterBarAnchor)
  ) {
    throw new Error("Target UI entry no longer matches expected baseline structure; refusing to synthesize patch.");
  }

  let updated = source;
  if (variant === "url_only_b_module") {
    updated = updated.replace(
      scriptAnchor,
      `${scriptAnchor}import { buildUncertainFilterUrl, readUncertainFilterFromUrl, resolveEffectiveStatusFilter } from './uncertain-filter';\n`,
    );
  } else if (variant === "local_storage_b_module") {
    updated = updated.replace(
      scriptAnchor,
      `${scriptAnchor}import { readUncertainFilterFromStorage, resolveEffectiveStatusFilter, writeUncertainFilterToStorage } from './uncertain-filter';\n`,
    );
  }

  let stateReplacement: string;
  let filterFnReplacement: string;

  if (variant === "url_only_a_ac3_bug") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
      "function readUncertainFilterFromUrl(): boolean {",
      "  return new URLSearchParams(location.search).get('status') === 'unknown';",
      "}",
      "function syncUncertainFilterToUrl(enabled: boolean) {",
      "  const url = new URL(location.href);",
      "  if (enabled) url.searchParams.set('status', 'unknown');",
      "  else url.searchParams.delete('status');",
      "  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);",
      "}",
      "function readInitialUncertainFilter(): boolean {",
      "  if (readUncertainFilterFromUrl()) return true;",
      "  try {",
      "    if (localStorage.getItem(UNCERTAIN_STORAGE_KEY) === '1') {",
      "      syncUncertainFilterToUrl(true);",
      "      return true;",
      "    }",
      "  } catch {}",
      "  return false;",
      "}",
      "const onlyUncertain = ref(readInitialUncertainFilter());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    syncUncertainFilterToUrl(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "    try { localStorage.setItem(UNCERTAIN_STORAGE_KEY, '1'); } catch {}",
      "  }",
      "  syncUncertainFilterToUrl(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "url_only_b_inline") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "function readUncertainFilterFromUrl(): boolean {",
      "  return new URLSearchParams(location.search).get('status') === 'unknown';",
      "}",
      "function syncUncertainFilterToUrl(enabled: boolean) {",
      "  const url = new URL(location.href);",
      "  if (enabled) url.searchParams.set('status', 'unknown');",
      "  else url.searchParams.delete('status');",
      "  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);",
      "}",
      "const onlyUncertain = ref(readUncertainFilterFromUrl());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    syncUncertainFilterToUrl(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  syncUncertainFilterToUrl(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "url_only_b_module") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "function syncUncertainFilterToUrl(enabled: boolean) {",
      "  history.replaceState(null, '', buildUncertainFilterUrl(location.href, enabled));",
      "}",
      "const onlyUncertain = ref(readUncertainFilterFromUrl(location.search));",
      "const effectiveStatusFilter = computed(() => resolveEffectiveStatusFilter(onlyUncertain.value, statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    syncUncertainFilterToUrl(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  syncUncertainFilterToUrl(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "local_storage_a_ac3_bug") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
      "function readInitialUncertainFilter(): boolean {",
      "  try { return localStorage.getItem(UNCERTAIN_STORAGE_KEY) === '1'; } catch { return false; }",
      "}",
      "const onlyUncertain = ref(readInitialUncertainFilter());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "    try { localStorage.setItem(UNCERTAIN_STORAGE_KEY, '1'); } catch {}",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "local_storage_b_inline") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
      "function readInitialUncertainFilter(): boolean {",
      "  try { return localStorage.getItem(UNCERTAIN_STORAGE_KEY) === '1'; } catch { return false; }",
      "}",
      "function persistUncertainFilter(enabled: boolean) {",
      "  try {",
      "    if (enabled) localStorage.setItem(UNCERTAIN_STORAGE_KEY, '1');",
      "    else localStorage.removeItem(UNCERTAIN_STORAGE_KEY);",
      "  } catch {}",
      "}",
      "const onlyUncertain = ref(readInitialUncertainFilter());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    persistUncertainFilter(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  persistUncertainFilter(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const onlyUncertain = ref(readUncertainFilterFromStorage(typeof localStorage !== 'undefined' ? localStorage : null));",
      "const effectiveStatusFilter = computed(() => resolveEffectiveStatusFilter(onlyUncertain.value, statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    writeUncertainFilterToStorage(typeof localStorage !== 'undefined' ? localStorage : null, false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  writeUncertainFilterToStorage(typeof localStorage !== 'undefined' ? localStorage : null, onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  }

  const loadReplacement = [
    "  const result = await api<{ items: Item[]; total: number; page: number }>(",
    "    `/items?page=${page.value}&pageSize=${pageSize.value}&source=${encodeURIComponent(sourceFilter.value)}&status=${encodeURIComponent(effectiveStatusFilter.value)}`,",
    "  );",
  ].join("\n");

  const filterBarReplacement = [
    filterBarAnchor,
    "          <label class=\"check filter-uncertain\"",
    "            ><input",
    "              v-model=\"onlyUncertain\"",
    "              type=\"checkbox\"",
    "              :disabled=\"busy\"",
    "              @change=\"toggleUncertainFilter\"",
    "            />只看结果不确定</label",
    "          >",
  ].join("\n");

  return updated
    .replace(stateAnchor, stateReplacement)
    .replace(loadAnchor, loadReplacement)
    .replace(filterFnAnchor, filterFnReplacement)
    .replace(filterBarAnchor, filterBarReplacement);
}

export async function runIsolatedPracticeDevelop(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly requirement: RequirementVersionRecord;
  readonly decisions?: readonly V02CDecisionRecord[];
  readonly round: number;
  readonly devRunId: string;
  readonly handoff: V02BMinimalFailureHandoff | null;
  readonly tempWorkspaceParent: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<{
  readonly diffText: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly candidateDigest: string;
  readonly changedFiles: readonly string[];
  readonly unauthorizedPaths: readonly string[];
  readonly symlinkViolations: readonly string[];
  readonly replayError?: { readonly reason: string; readonly exitConfirmed: boolean; readonly cancelled: boolean };
}> {
  const resolvedPersistence = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
  if (resolvedPersistence.kind !== "resolved") {
    throw new Error(
      resolvedPersistence.kind === "unsupported"
        ? resolvedPersistence.reason
        : "Cannot develop isolated candidate without a frozen persistence decision (url_only or local_storage).",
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
  const requiredAllowedPatterns = appliedPolicy.hasAllowlistConstraint
    ? appliedPolicy.effectiveAllowedPaths
    : undefined;

  const workspaceDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  try {
    const beforeSnapshot = await captureWorkspaceSnapshot(workspaceDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const discovered = await discoverDeliveryFilterEntry(workspaceDir, params.config);
    if (discovered === null) {
      throw new Error(`No editable delivery-list UI entry found within effective allowedPaths for baseline ${params.config.headSha}.`);
    }
    const shouldFixAc3 = params.round > 1 || params.handoff?.failedCriteria.includes("AC-3") === true;
    const entryDir = path.posix.dirname(discovered.entryFile);
    const helperRelPath = entryDir === "." ? "uncertain-filter.ts" : `${entryDir}/uncertain-filter.ts`;
    const companionTestRelPath = "test/uncertain-filter.test.ts";
    const checkEffective = (relPath: string): boolean =>
      isPathAllowedByPolicy(relPath, {
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
      }).allowed;

    const helperAllowed = checkEffective(helperRelPath);
    const testAllowed = checkEffective(companionTestRelPath);
    const useModularHelperAndTest = shouldFixAc3 && helperAllowed && testAllowed;

    let variant: PatchVariant;
    if (persistence === "url_only") {
      variant = !shouldFixAc3
        ? "url_only_a_ac3_bug"
        : useModularHelperAndTest
          ? "url_only_b_module"
          : "url_only_b_inline";
    } else {
      variant = !shouldFixAc3
        ? "local_storage_a_ac3_bug"
        : useModularHelperAndTest
          ? "local_storage_b_module"
          : "local_storage_b_inline";
    }

    if (useModularHelperAndTest) {
      await safeWriteIsolatedFile({
        workspaceDir,
        relPath: helperRelPath,
        content: buildUncertainFilterHelperModule(persistence),
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
        allowOverwrite: false,
        createParentDirs: true,
      });
    }

    const patched = patchVueUncertainFilter(discovered.content, variant);
    await safeWriteIsolatedFile({
      workspaceDir,
      relPath: discovered.entryFile,
      content: patched,
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.config.protectedPaths,
      ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
      allowOverwrite: true,
      createParentDirs: false,
    });

    if (useModularHelperAndTest) {
      // NodeNext resolves the emitted .js specifier to the corresponding TypeScript source.
      const helperImportFromTest = path.posix.relative("test", helperRelPath).replace(/\.ts$/, ".js");
      await safeWriteIsolatedFile({
        workspaceDir,
        relPath: companionTestRelPath,
        content: buildCompanionTestModule(persistence, helperImportFromTest),
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
        allowOverwrite: false,
        createParentDirs: true,
      });
    }

    const afterSnapshot = await captureWorkspaceSnapshot(workspaceDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const computed = computeWorkspaceDiff(
      beforeSnapshot,
      afterSnapshot,
      appliedPolicy.effectiveAllowedPaths,
      undefined,
      { forbiddenPaths: appliedPolicy.effectiveForbiddenPaths, protectedPaths: params.config.protectedPaths },
    );
    const diffText = computed.diffText;
    const diffSha256 = sha256(diffText);
    const replayDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
    try {
      const replay = await applyDeliveredPatchToCleanWorkspace({
        cleanRootDir: replayDir,
        patchText: diffText,
        afterSnapshot,
        trustedAllowedPaths: appliedPolicy.effectiveAllowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      if (!replay.ok) {
        return {
          diffText,
          diffSha256,
          snapshotSha256: "",
          candidateDigest: "",
          changedFiles: computed.summary.changedFiles,
          unauthorizedPaths: computed.summary.unauthorizedPaths,
          symlinkViolations: computed.summary.symlinkViolations,
          replayError: { reason: replay.reason, exitConfirmed: replay.exitConfirmed, cancelled: replay.cancelled },
        };
      }
      const replayedSnap = await captureWorkspaceSnapshot(replayDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
      const snapshotSha256 = computeWorkspaceSnapshotDigest(replayedSnap);
      const candidateDigest = computeCandidateDigest({
        developerRunId: params.devRunId,
        allowedPaths: params.config.allowedPaths,
        diffText,
        workspaceSnapshot: replayedSnap,
        ...(params.requirement.frozenRequirementSummary !== null
          ? { requirementSummary: params.requirement.frozenRequirementSummary }
          : {}),
        acceptanceCriteria: params.requirement.acceptanceCriteria,
      });
      return {
        diffText,
        diffSha256,
        snapshotSha256,
        candidateDigest,
        changedFiles: computed.summary.changedFiles,
        unauthorizedPaths: computed.summary.unauthorizedPaths,
        symlinkViolations: computed.summary.symlinkViolations,
      };
    } finally {
      await cleanupIsolatedWorkspace(replayDir, params.tempWorkspaceParent).catch(() => undefined);
    }
  } finally {
    await cleanupIsolatedWorkspace(workspaceDir, params.tempWorkspaceParent).catch(() => undefined);
  }
}

export interface IsolatedReviewAuditResult {
  readonly approved: boolean;
  readonly disposition: "approve" | "implementation_defect";
  readonly findings: readonly string[];
  readonly criteriaResults: readonly {
    readonly id: string;
    readonly status: "pass" | "fail" | "insufficient_evidence";
    readonly evidence: string;
  }[];
  readonly summary: string;
}

function extractDiffHeaderPaths(diffText: string): readonly string[] {
  const found: string[] = [];
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match !== null) {
      if (match[1] !== undefined && !found.includes(match[1])) found.push(match[1]);
      if (match[2] !== undefined && !found.includes(match[2])) found.push(match[2]);
    }
  }
  return found;
}

export function reviewIsolatedPracticeCandidate(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly requirement: RequirementVersionRecord;
  readonly decisions: readonly V02CDecisionRecord[];
  readonly candidate: CandidateRecord;
  readonly diffText: string;
  readonly verificationReport: V02BVerificationReport;
  readonly verificationPlanVersion: string;
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly reviewerSessionId: string;
  readonly independencePolicy: string;
}): IsolatedReviewAuditResult {
  const findings: string[] = [];
  const constraintFindings: string[] = [];
  const decisionFindings: string[] = [];

  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    constraintFindings.push(`Invalid task constraints: ${appliedPolicy.constraintError}`);
  }
  const requiredAllowedPatterns = appliedPolicy.hasAllowlistConstraint
    ? appliedPolicy.effectiveAllowedPaths
    : undefined;

  const allTouchedFiles = [...new Set([...params.candidate.changedFiles, ...extractDiffHeaderPaths(params.diffText)])];
  if (allTouchedFiles.length === 0) {
    constraintFindings.push("Candidate diff contains no modified files.");
  }
  for (const relPath of allTouchedFiles) {
    const check = isPathAllowedByPolicy(relPath, {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.config.protectedPaths,
      ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
    });
    if (!check.allowed) {
      constraintFindings.push(`Disallowed file change (${relPath}): ${check.reason}`);
    }
  }

  const failedHardChecks = params.hardChecks.filter((item) => !item.passed);
  for (const hc of failedHardChecks) {
    constraintFindings.push(`Hard check ${hc.id} failed: ${hc.reason}`);
  }

  const persistenceRes = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
  const addedLines = params.diffText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");

  if (persistenceRes.kind !== "resolved") {
    decisionFindings.push(
      persistenceRes.kind === "unsupported"
        ? persistenceRes.reason
        : "Frozen requirement lacks a resolved persistence decision (url_only or local_storage).",
    );
  } else if (persistenceRes.mode === "url_only") {
    const usesUrlSync =
      addedLines.includes("searchParams.set('status', 'unknown')") ||
      addedLines.includes('searchParams.set("status", "unknown")');
    const clearsUrlSync =
      addedLines.includes("searchParams.delete('status')") ||
      addedLines.includes('searchParams.delete("status")');
    const usesLocalStoragePersist =
      /\blocalStorage\s*\.\s*(?:setItem|getItem)\b/.test(addedLines) ||
      /\bwriteUncertainFilterToStorage\b|\breadUncertainFilterFromStorage\b/.test(addedLines);
    if (!usesUrlSync || !clearsUrlSync) {
      decisionFindings.push("Frozen decision url_only requires URL query persistence and URL deletion on clear, which is missing from candidate diff.");
    }
    if (usesLocalStoragePersist) {
      decisionFindings.push("Frozen decision url_only forbids localStorage persistence/resurrection found in candidate diff.");
    }
  } else {
    const writesUrlStatus =
      addedLines.includes("searchParams.set('status', 'unknown')") ||
      addedLines.includes('searchParams.set("status", "unknown")') ||
      /\bhistory\s*\.\s*(?:replaceState|pushState)\b/.test(addedLines);
    const usesLocalStorage =
      /\b(?:localStorage|storage)\s*\.\s*setItem\b/.test(addedLines) &&
      /\b(?:localStorage|storage)\s*\.\s*removeItem\b/.test(addedLines);
    if (writesUrlStatus) {
      decisionFindings.push("Frozen decision local_storage forbids writing filter status to URL or history state.");
    }
    if (!usesLocalStorage) {
      decisionFindings.push("Frozen decision local_storage requires setting and removing browser localStorage on toggle/clear.");
    }
  }

  if (!params.verificationReport.passed || !params.verificationReport.cleanReplayVerified || !params.verificationReport.protectedPathsUntouched) {
    findings.push("Programmatic verification report did not pass clean-copy replay and protection checks.");
  }
  findings.push(...constraintFindings, ...decisionFindings);

  const verCases = new Map(params.verificationReport.cases.map((item) => [item.criterionId, item]));
  const criteriaResults = params.requirement.acceptanceCriteria.map((ac) => {
    const id = ac.id.trim();
    const vc = verCases.get(id);
    if (decisionFindings.length > 0 && (id === "AC-2" || id === "AC-3")) {
      return {
        id,
        status: "fail" as const,
        evidence: `Reviewer diff audit rejected ${id} despite test output: ${decisionFindings.join(" ; ")}`,
      };
    }
    if (constraintFindings.length > 0 && id === "AC-4") {
      return {
        id,
        status: "fail" as const,
        evidence: `Reviewer constraint/scope audit rejected ${id} despite test output: ${constraintFindings.join(" ; ")}`,
      };
    }
    if (vc === undefined || !params.verificationReport.passed || !vc.passed) {
      return {
        id,
        status: "insufficient_evidence" as const,
        evidence: `No passing programmatic evidence for ${id}.`,
      };
    }
    return {
      id,
      status: "pass" as const,
      evidence: `Reviewer audited diff ${params.candidate.diffPath}, frozen decision, constraints, and programmatic case ${vc.caseId} under plan ${params.verificationPlanVersion}: ${vc.actual}`,
    };
  });

  const approved = findings.length === 0 && criteriaResults.every((item) => item.status === "pass");
  return {
    approved,
    disposition: approved ? "approve" : "implementation_defect",
    findings,
    criteriaResults,
    summary: approved
      ? `Fresh-session Reviewer (${params.reviewerSessionId}) verified diff, constraints, frozen decision (${persistenceRes.kind === "resolved" ? persistenceRes.mode : "unknown"}), hard checks, and programmatic evidence for candidate ${params.candidate.candidateId} under plan ${params.verificationPlanVersion} (${params.independencePolicy}).`
      : `Fresh-session Reviewer (${params.reviewerSessionId}) rejected candidate ${params.candidate.candidateId} (green tests cannot override violations): ${findings.join(" ; ")}`,
  };
}

export async function runIsolatedPracticeVerification(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly verifyId: string;
  readonly taskId: string;
  readonly candidate: CandidateRecord;
  readonly evidenceBaseDir: string;
  readonly testPlanRelPath: string;
  readonly expectedPlanSha256: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly expectedPlanVersion: string;
  readonly expectedRequirementDigest: string;
  readonly expectedCriteriaIds: readonly string[];
  readonly tempWorkspaceParent: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onUnconfirmedExit?: (reason: string) => void;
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

  const writeAndReturn = async (input: {
    readonly status: V02BVerificationReport["status"];
    readonly passed: boolean;
    readonly failureCode: FailureCode | null;
    readonly cleanReplayVerified: boolean;
    readonly protectedPathsUntouched: boolean;
    readonly cases: readonly V02BVerificationCaseResult[];
    readonly totalTests: number;
    readonly passedTests: number;
    readonly failedTests: number;
    readonly minimalFailureHandoff: V02BMinimalFailureHandoff | null;
    readonly exitConfirmed: boolean;
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly summary: string;
    readonly sanitizedError: string | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly casesSha256: string;
  }) => {
    const finishedAtMs = Date.now();
    const report: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: true,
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
      verificationPlanVersion: params.expectedPlanVersion,
      testPlanPath: params.testPlanRelPath,
      testPlanSha256: params.expectedPlanSha256,
      casesSha256: input.casesSha256,
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(1, finishedAtMs - startedAtMs),
      status: input.status,
      passed: input.passed,
      failureCode: input.failureCode,
      cleanReplayVerified: input.cleanReplayVerified,
      protectedPathsUntouched: input.protectedPathsUntouched,
      totalTests: input.totalTests,
      passedTests: input.passedTests,
      failedTests: input.failedTests,
      cases: input.cases,
      minimalFailureHandoff: input.minimalFailureHandoff,
      exitConfirmed: input.exitConfirmed,
      exitCode: input.exitCode,
      signal: input.signal,
      summary: redactText(input.summary),
      sanitizedError: input.sanitizedError === null ? null : redactText(input.sanitizedError),
      evidence: {
        reportPath: reportRelPath,
        stdoutPath: stdoutRelPath,
        stderrPath: stderrRelPath,
      },
    };
    await writeFile(path.join(verifyDirAbs, "verifier.stdout.log"), redactText(input.stdout), "utf8");
    await writeFile(path.join(verifyDirAbs, "verifier.stderr.log"), redactText(input.stderr), "utf8");
    const jsonText = `${JSON.stringify(report, null, 2)}\n`;
    await writeFile(path.join(verifyDirAbs, "report.json"), jsonText, "utf8");
    return { report, reportRelPath, reportSha256: sha256(jsonText) };
  };

  const planAbs = resolveEvidencePath(params.evidenceBaseDir, params.testPlanRelPath);
  const planRaw = await readFile(planAbs, "utf8");
  if (sha256(planRaw) !== params.expectedPlanSha256) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: "Sealed test plan SHA-256 mismatch before isolated browser verification.",
      sanitizedError: "test plan digest mismatch",
      stdout: "",
      stderr: "",
      casesSha256: "0".repeat(64),
    });
  }
  const parsedPlan = JSON.parse(planRaw) as Readonly<Record<string, unknown>>;
  const planValidation = validateV02BSealedTestPlanContent(parsedPlan, {
    taskId: params.taskId,
    requirementVersion: params.candidate.requirementVersion,
    requirementDigest: params.expectedRequirementDigest,
    baselineRef: params.config.headSha,
    expectedPlanVersion: params.expectedPlanVersion,
    expectedCriteriaIds: params.expectedCriteriaIds,
    expectedAllowedPaths: params.config.allowedPaths,
    expectedProtectedPaths: params.config.protectedPaths,
  });
  if (!planValidation.ok || planValidation.plan === undefined) {
    const reason = planValidation.ok ? "Sealed test plan missing." : planValidation.reason;
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "verifier_error",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: reason,
      sanitizedError: reason,
      stdout: "",
      stderr: "",
      casesSha256: "0".repeat(64),
    });
  }
  const plan = planValidation.plan;
  const casesAbs = resolveEvidencePath(params.evidenceBaseDir, plan.casesScriptPath);
  const casesRaw = await readFile(casesAbs, "utf8");
  if (sha256(casesRaw) !== plan.casesSha256) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: "Independent browser cases script SHA-256 mismatch.",
      sanitizedError: "independent cases digest mismatch",
      stdout: "",
      stderr: "",
      casesSha256: plan.casesSha256,
    });
  }
  const diffAbs = resolveEvidencePath(params.evidenceBaseDir, params.candidate.diffPath);
  const diffText = await readFile(diffAbs, "utf8");
  if (sha256(diffText) !== params.candidate.diffSha256) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: "Candidate diff SHA-256 mismatch before clean-copy replay.",
      sanitizedError: "candidate diff digest mismatch",
      stdout: "",
      stderr: "",
      casesSha256: plan.casesSha256,
    });
  }

  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    return writeAndReturn({
      status: "blocked",
      passed: false,
      failureCode: "verifier_error",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: null,
      signal: null,
      summary: `Invalid task constraints before clean-copy verification: ${appliedPolicy.constraintError}`,
      sanitizedError: appliedPolicy.constraintError,
      stdout: "",
      stderr: appliedPolicy.constraintError,
      casesSha256: plan.casesSha256,
    });
  }
  const requiredAllowedPatterns = appliedPolicy.hasAllowlistConstraint
    ? appliedPolicy.effectiveAllowedPaths
    : undefined;

  const replayDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  try {
    const baselineSnapshot = await captureWorkspaceSnapshot(replayDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const replay = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: replayDir,
      patchText: diffText,
      trustedAllowedPaths: appliedPolicy.effectiveAllowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.config.protectedPaths,
      ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS,
      timeoutMs: Math.min(params.timeoutMs, 15_000),
      signal: params.signal,
    });
    if (!replay.ok) {
      if (!replay.exitConfirmed) {
        params.onUnconfirmedExit?.(replay.reason);
      }
      return writeAndReturn({
        status: replay.cancelled ? "cancelled" : "failed",
        passed: false,
        failureCode: replay.cancelled ? "cancelled" : "clean_replay_failed",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: replay.exitConfirmed,
        exitCode: null,
        signal: null,
        summary: `Clean-copy git apply failed: ${replay.reason}`,
        sanitizedError: replay.reason,
        stdout: "",
        stderr: replay.reason,
        casesSha256: plan.casesSha256,
      });
    }
    const replayedSnapshot = await captureWorkspaceSnapshot(replayDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const actualSnapshotSha = computeWorkspaceSnapshotDigest(replayedSnapshot);
    const snapshotMatches = actualSnapshotSha === params.candidate.snapshotSha256;
    let protectedPathsUntouched = true;
    for (const [relPath, baseContent] of baselineSnapshot.files.entries()) {
      const allowed = isPathAllowedByPolicy(relPath, {
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
      }).allowed;
      if (!allowed) {
        if (replayedSnapshot.files.get(relPath) !== baseContent) {
          protectedPathsUntouched = false;
          break;
        }
      }
    }
    if (protectedPathsUntouched) {
      for (const relPath of replayedSnapshot.files.keys()) {
        const allowed = isPathAllowedByPolicy(relPath, {
          allowedPaths: params.config.allowedPaths,
          forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
          protectedPaths: params.config.protectedPaths,
          ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
        }).allowed;
        if (!allowed && !baselineSnapshot.files.has(relPath)) {
          protectedPathsUntouched = false;
          break;
        }
      }
    }
    if (!snapshotMatches || !protectedPathsUntouched) {
      const reason = !snapshotMatches
        ? `Clean-copy replayed snapshot (${actualSnapshotSha.slice(0, 12)}) does not match candidate snapshotSha256 (${params.candidate.snapshotSha256.slice(0, 12)}).`
        : "Clean-copy replay modified a file outside effective allowedPaths / task constraints or inside protected/server paths.";
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: !snapshotMatches ? "clean_replay_failed" : "out_of_bounds_modification",
        cleanReplayVerified: snapshotMatches,
        protectedPathsUntouched,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        summary: reason,
        sanitizedError: reason,
        stdout: "",
        stderr: reason,
        casesSha256: plan.casesSha256,
      });
    }

    const sfRoot = resolveSoloforgePackageRoot();
    const playwrightEnv: Record<string, string> = {};
    for (const envKey of ["PLAYWRIGHT_BROWSERS_PATH", "SOLOFORGE_BROWSER_PATH", "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"] as const) {
      const val = process.env[envKey];
      if (typeof val === "string" && val.length > 0) {
        playwrightEnv[envKey] = val;
      }
    }
    const execRes = await executeProcess({
      executable: process.execPath,
      args: [casesAbs, "--workspace", replayDir, "--soloforge-root", sfRoot],
      cwd: sfRoot,
      ...(Object.keys(playwrightEnv).length > 0 ? { env: playwrightEnv } : {}),
      timeoutMs: Math.min(Math.max(1_000, params.timeoutMs), 120_000),
      killGraceMs: 500,
      confirmExitTimeoutMs: 2000,
      maxOutputBytes: 512 * 1024,
      signal: params.signal,
    });
    if (!execRes.summary.exitConfirmed) {
      const reason = "Isolated browser verification process exit could not be confirmed.";
      params.onUnconfirmedExit?.(reason);
      return writeAndReturn({
        status: "blocked",
        passed: false,
        failureCode: "exit_unconfirmed",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: false,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (execRes.summary.cancelled || params.signal.aborted) {
      return writeAndReturn({
        status: "cancelled",
        passed: false,
        failureCode: "cancelled",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: "Isolated browser verification was cancelled with confirmed exit.",
        sanitizedError: "cancelled",
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (execRes.summary.timedOut) {
      return writeAndReturn({
        status: "timed_out",
        passed: false,
        failureCode: "timed_out",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: "Isolated browser verification timed out with confirmed exit.",
        sanitizedError: "timed_out",
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (execRes.stderr.includes("ISOLATION_INSUFFICIENT")) {
      const reason = `Isolated browser verification blocked due to insufficient runtime isolation: ${execRes.stderr.trim()}`;
      return writeAndReturn({
        status: "blocked",
        passed: false,
        failureCode: "permission_denied",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    let parsedOut: unknown;
    try {
      parsedOut = JSON.parse(execRes.stdout.trim());
    } catch {
      const reason = `Isolated browser verifier emitted malformed JSON output (exitCode=${String(execRes.summary.exitCode)}): ${execRes.stderr.trim() || execRes.stdout.trim()}`;
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: "verifier_error",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    if (!isRecord(parsedOut) || !Array.isArray(parsedOut["cases"])) {
      const reason = "Isolated browser verifier JSON lacks cases array.";
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: "verifier_error",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: [],
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: reason,
        sanitizedError: reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    const rawCases = parsedOut["cases"] as V02BVerificationCaseResult[];
    const totalTests = typeof parsedOut["totalTests"] === "number" ? parsedOut["totalTests"] : rawCases.length;
    const passedTests = typeof parsedOut["passedTests"] === "number" ? parsedOut["passedTests"] : rawCases.filter((c) => c.passed).length;
    const failedTests = typeof parsedOut["failedTests"] === "number" ? parsedOut["failedTests"] : totalTests - passedTests;
    const validated = validateV02BCasesAgainstPlan(plan, {
      totalTests,
      passedTests,
      failedTests,
      cases: rawCases,
      exitCode: execRes.summary.exitCode,
    });
    if (!validated.ok) {
      return writeAndReturn({
        status: "failed",
        passed: false,
        failureCode: totalTests === 0 ? "zero_tests" : "candidate_evidence_mismatch",
        cleanReplayVerified: true,
        protectedPathsUntouched: true,
        cases: rawCases,
        totalTests,
        passedTests,
        failedTests,
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        summary: validated.reason,
        sanitizedError: validated.reason,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        casesSha256: plan.casesSha256,
      });
    }
    const allPassed = totalTests > 0 && failedTests === 0 && execRes.summary.exitCode === 0;
    const minimalFailureHandoff = allPassed
      ? null
      : deriveV02BMinimalFailureHandoff(
          rawCases,
          params.candidate,
          plan.verificationPlanVersion,
          reportRelPath,
        );
    return writeAndReturn({
      status: allPassed ? "passed" : "failed",
      passed: allPassed,
      failureCode: allPassed ? null : "assertion_failed",
      cleanReplayVerified: true,
      protectedPathsUntouched: true,
      cases: rawCases,
      totalTests,
      passedTests,
      failedTests,
      minimalFailureHandoff,
      exitConfirmed: true,
      exitCode: execRes.summary.exitCode,
      signal: execRes.summary.signal,
      summary: allPassed
        ? `Clean-copy browser verification passed all ${String(totalTests)} independent cases (AC-1..AC-4) against frozen baseline ${params.config.headSha.slice(0, 12)}.`
        : `Clean-copy browser verification failed ${String(failedTests)}/${String(totalTests)} case(s): ${rawCases.filter((c) => !c.passed).map((c) => c.criterionId).join(", ")}.`,
      sanitizedError: allPassed ? null : rawCases.filter((c) => !c.passed).map((c) => `${c.criterionId}: ${c.message ?? c.actual}`).join(" | "),
      stdout: execRes.stdout,
      stderr: execRes.stderr,
      casesSha256: plan.casesSha256,
    });
  } finally {
    await cleanupIsolatedWorkspace(replayDir, params.tempWorkspaceParent).catch(() => undefined);
  }
}

export function deriveIsolatedCommitMessage(requirement: string): string {
  if (requirement.includes("结果不确定") && requirement.includes("投递记录")) {
    return "feat: 支持筛选结果不确定的投递记录";
  }
  return `feat: ${requirement.replace(/\s+/g, " ").trim().slice(0, 48)}`;
}

export function makeIsolatedId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
