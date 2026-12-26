import { V03C_ISOLATED_PROJECT_MODE } from "../shared/contracts/task.js";
export { V03C_ISOLATED_PROJECT_MODE };
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isPathAllowedByPolicy, normalizeRepoRelativePath } from "./pathPolicy.js";
import { executeProcess } from "./processExecutor.js";
import { redactText } from "./redaction.js";
import { isRecord } from "./types.js";
import type { ProjectRecord, RepositoryIdentity } from "./workbench.js";

export const ISOLATED_WORKSPACE_IGNORE_DIRS: readonly string[] = [".git", "node_modules"] as const;
export const V03C_LOCAL_TOOLCHAIN_ID = "soloforge_controlled_vite_playwright" as const;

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

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isPathWithinRoot(rootRealPath: string, candidatePath: string): boolean {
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

export function makeIsolatedId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
