import { randomBytes, randomUUID } from "node:crypto";
import { constants, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { parseExecutionProfileJson } from "./executionConfig.js";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { executeProcess } from "./processExecutor.js";
import { redactText, sanitizeThrownError } from "./redaction.js";
import { RoleConfigService } from "./roleConfigService.js";
import { RoleConfigStore } from "./roleConfigStore.js";
import type {
  DeliveryExecuteRequest,
  DeliveryPolicyMode,
  DeliveryPreviewRequest,
  DeliveryRetryPushRequest,
} from "../shared/contracts/delivery.js";
import {
  evaluateSupervisedHostAuthorization,
  supervisedBareRootDigest,
  projectGrants,
  GitDeliverer,
  GitDeliveryError,
  validateAllowedRemoteFingerprints,
  validateDeliveryCredentialRef,
  type DeliveryCredentialRef,
  type GitDelivererPolicyOptions,
  type SupervisedDeliveryHostOptions,
} from "./delivery/index.js";
import type {
  FeishuConfirmDeliveryResponse,
  FeishuTransportMode,
} from "../shared/contracts/feishuNotification.js";
import {
  assertValidFeishuTransportMode,
  CompositeNotificationAdapter,
  confirmFeishuNotificationRealDelivery,
  DecisionNotificationSenderWorker,
  FeishuConfigError,
  FeishuNotificationAdapter,
  FeishuNotificationConfigService,
  getDecisionNotificationByDecision,
  LocalMockNotificationAdapter,
  recoverInterruptedDecisionNotifications,
  revokeRemovedProjectBinding,
  validateFeishuRealDeliveryAuthorization,
  verifyFeishuBindingConsistency,
  type DecisionNotificationAdapter,
  type DecisionNotificationChannel,
  type DecisionNotificationWorkerCycleResult,
  type DecisionNotificationWorkerHooks,
  type FeishuNotificationDispatchPolicy,
  type FeishuRealDeliveryAuthorization,
  type RecoverDecisionNotificationsResult,
  type ValidatedFeishuRealDeliveryAuthorization,
} from "./notifications/index.js";
import { RoleConfigError } from "./roleConfigTypes.js";
import { SqliteStateStore } from "./stateStore.js";
import {
  projectDecisionNotificationSummary,
  WorkbenchReviewService,
} from "./workbenchReviewService.js";
import {
  WorkbenchTaskError,
  WorkbenchTaskService,
  type StartupReconciliationReport,
  type WorkbenchTaskServiceOptions,
  type WorkbenchTaskView,
} from "./workbenchTaskService.js";

export interface GitChangedEntry {
  readonly path: string;
  readonly originalPath: string | null;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly rawStatus: string;
}

export interface GitInspection {
  readonly rootPath: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly detachedHead: boolean;
  readonly emptyRepository: boolean;
  readonly dirty: boolean;
  readonly changedFileCount: number;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly changedFiles: readonly string[];
  readonly changedEntries: readonly GitChangedEntry[];
}

export interface ProjectCommands {
  readonly typecheck: string | null;
  readonly test: string | null;
  readonly build: string | null;
}

export interface ProjectEnvironment {
  readonly runtime: {
    readonly node: string | null;
    readonly packageManager: string | null;
    readonly nvmrc: string | null;
    readonly nodeVersionFile: string | null;
    readonly declaredEngines: Readonly<Record<string, string>>;
  };
  readonly techStack: readonly string[];
  readonly packageManager: "npm" | "pnpm" | "yarn" | "bun" | "ambiguous" | "unknown";
  readonly lockfiles: readonly string[];
  readonly manifestPath: string | null;
  readonly hasTsConfig: boolean;
  readonly detectedAt: string;
}

export interface ProjectHardLimits {
  readonly allowOutboundRepoContent: false;
  readonly allowDependencyInstall: false;
  readonly allowRepositoryScriptExecution: false;
  readonly protectedPaths: readonly string[];
}

export interface RepositoryIdentityEntry {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly birthtimeNs: string;
}

export interface RepositoryIdentity {
  readonly schemaVersion: 1;
  readonly worktreeRoot: RepositoryIdentityEntry;
  readonly gitDir: RepositoryIdentityEntry;
  readonly commonDir: RepositoryIdentityEntry;
}

export interface ProjectRecord {
  readonly id: string;
  readonly schemaVersion: 1;
  readonly configVersion: number;
  readonly name: string;
  readonly path: string;
  readonly git: GitInspection;
  readonly environment: ProjectEnvironment;
  readonly commands: ProjectCommands;
  readonly suggestedCommands: ProjectCommands;
  readonly allowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly outboundContentPolicy: "deny";
  readonly notes: string | null;
  readonly hardLimits: ProjectHardLimits;
  readonly repositoryIdentity: RepositoryIdentity | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RepositoryInspection {
  readonly path: string;
  readonly git: GitInspection;
  readonly environment: ProjectEnvironment;
  readonly suggestedCommands: ProjectCommands;
  readonly repositoryIdentity: RepositoryIdentity;
}

export interface GitCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly outputTruncated: boolean;
  readonly exitConfirmed: boolean;
}

export type GitCommandRunner = (cwd: string, args: readonly string[]) => Promise<GitCommandResult>;

export class WorkbenchError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

type Row = Record<string, SQLOutputValue>;
type KnownPackageManager = "npm" | "pnpm" | "yarn" | "bun";
const SAFE_GIT_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.pager=cat",
  "-c", "protocol.file.allow=never",
] as const;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_VERSION_FILE_BYTES = 4 * 1024;
const MAX_STATIC_FILE_BYTES = 5 * 1024 * 1024;
const MAX_GIT_OUTPUT_BYTES = 48 * 1024;
const LOCKFILE_MANAGERS: Readonly<Record<string, KnownPackageManager>> = {
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
};

function isKnownPackageManager(value: string): value is KnownPackageManager {
  return value === "npm" || value === "pnpm" || value === "yarn" || value === "bun";
}

async function runGit(cwd: string, args: readonly string[]): Promise<GitCommandResult> {
  const result = await executeProcess({
    executable: "git",
    args: ["--no-optional-locks", ...SAFE_GIT_CONFIG, ...args],
    cwd,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      LANG: "C",
    },
    timeoutMs: 3_000,
    maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
  });
  const summary = result.summary;
  return {
    ok: summary.exitConfirmed && !summary.timedOut && !summary.outputTruncated && summary.exitCode === 0,
    stdout: result.stdout,
    stderr: result.stderr,
    code: summary.exitCode,
    timedOut: summary.timedOut,
    outputTruncated: summary.outputTruncated,
    exitConfirmed: summary.exitConfirmed,
  };
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" ? code : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type BoundaryFailure = "missing" | "permission" | "outside" | "symlink" | "not_regular" | "too_large" | "changed" | "invalid";

class FileBoundaryError extends Error {
  constructor(readonly kind: BoundaryFailure) {
    super(kind);
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readContainedFile(rootDir: string, relativeName: string, maxBytes: number): Promise<Buffer> {
  if (
    relativeName.length === 0 ||
    relativeName.includes("\0") ||
    path.isAbsolute(relativeName) ||
    relativeName.split(/[\\/]/).some((part) => part === ".." || part === ".")
  ) throw new FileBoundaryError("invalid");

  let root: string;
  try { root = await realpath(rootDir); } catch (error: unknown) {
    const code = errnoCode(error);
    throw new FileBoundaryError(code === "ENOENT" || code === "ENOTDIR" ? "missing" : code === "EACCES" || code === "EPERM" ? "permission" : "invalid");
  }
  const candidate = path.resolve(root, relativeName);
  if (!isInside(root, candidate)) throw new FileBoundaryError("outside");

  let resolved: string;
  try { resolved = await realpath(candidate); } catch (error: unknown) {
    const code = errnoCode(error);
    throw new FileBoundaryError(code === "ENOENT" || code === "ENOTDIR" ? "missing" : code === "EACCES" || code === "EPERM" ? "permission" : "invalid");
  }
  if (resolved !== candidate) throw new FileBoundaryError("symlink");
  if (!isInside(root, resolved)) throw new FileBoundaryError("outside");

  let before;
  try { before = await lstat(candidate); } catch (error: unknown) {
    const code = errnoCode(error);
    throw new FileBoundaryError(code === "EACCES" || code === "EPERM" ? "permission" : "missing");
  }
  if (!before.isFile()) throw new FileBoundaryError("not_regular");
  if (before.size > maxBytes) throw new FileBoundaryError("too_large");

  let handle;
  try { handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error: unknown) {
    const code = errnoCode(error);
    if (code === "ELOOP") throw new FileBoundaryError("symlink");
    throw new FileBoundaryError(code === "EACCES" || code === "EPERM" ? "permission" : "missing");
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new FileBoundaryError("not_regular");
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new FileBoundaryError("changed");
    if (opened.size > maxBytes) throw new FileBoundaryError("too_large");

    const afterOpen = await realpath(candidate);
    if (afterOpen !== candidate) throw new FileBoundaryError("changed");
    if (!isInside(root, afterOpen)) throw new FileBoundaryError("outside");

    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) throw new FileBoundaryError("too_large");
    const after = await handle.stat();
    if (!after.isFile() || after.size > maxBytes || after.size !== before.size || after.dev !== opened.dev || after.ino !== opened.ino) {
      throw new FileBoundaryError("changed");
    }
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

async function readOptionalRepoFile(rootPath: string, name: string, maxBytes: number): Promise<Buffer | null> {
  try {
    return await readContainedFile(rootPath, name, maxBytes);
  } catch (error: unknown) {
    if (error instanceof FileBoundaryError) return null;
    throw error;
  }
}

function gitInspectionFailure(reason: string): WorkbenchError {
  return new WorkbenchError(503, "git_inspection_failed", "无法完整读取 Git 仓库状态，请检查查询超时、输出限制与仓库权限。", { reason });
}

function isAbnormalGitResult(result: GitCommandResult): boolean {
  return result.timedOut || result.outputTruncated || !result.exitConfirmed;
}

function safeGitPath(raw: string): string {
  if (raw.length === 0 || raw.startsWith("/") || raw.split("/").includes("..") || raw.includes("\0")) {
    throw gitInspectionFailure("invalid_status_path");
  }
  return raw;
}

function parsePorcelainZ(raw: string): readonly GitChangedEntry[] {
  if (raw.length === 0) return [];
  const tokens = raw.split("\0");
  if (tokens.at(-1) === "") tokens.pop();
  const entries: GitChangedEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.length < 4 || token[2] !== " " || !/^[ MADRCUT?!]{2}$/.test(token.slice(0, 2))) {
      throw gitInspectionFailure("malformed_status_output");
    }
    const rawStatus = token.slice(0, 2);
    const relativePath = safeGitPath(token.slice(3));
    let originalPath: string | null = null;
    if (rawStatus.includes("R") || rawStatus.includes("C")) {
      index += 1;
      const original = tokens[index];
      if (original === undefined) throw gitInspectionFailure("truncated_rename_record");
      originalPath = safeGitPath(original);
    }
    entries.push({
      path: relativePath,
      originalPath,
      indexStatus: rawStatus[0] ?? " ",
      worktreeStatus: rawStatus[1] ?? " ",
      rawStatus,
    });
  }
  return entries;
}

function parsePackageManager(raw: unknown): { readonly raw: string; readonly name: string } | null {
  if (typeof raw !== "string" || !/^[a-z][a-z0-9-]*@[A-Za-z0-9.+_:/=-]{1,128}$/.test(raw)) return null;
  const at = raw.indexOf("@");
  return { raw, name: raw.slice(0, at) };
}

function parseRepositoryIdentityEntry(value: unknown): RepositoryIdentityEntry | null {
  if (!isRecord(value)) return null;
  const candidatePath = value["path"];
  const device = value["device"];
  const inode = value["inode"];
  const birthtimeNs = value["birthtimeNs"];
  if (
    typeof candidatePath !== "string" || candidatePath.length === 0 || candidatePath.length > 4096 || !path.isAbsolute(candidatePath) ||
    typeof device !== "string" || !/^-?[0-9]+$/.test(device) ||
    typeof inode !== "string" || !/^-?[0-9]+$/.test(inode) ||
    typeof birthtimeNs !== "string" || !/^-?[0-9]+$/.test(birthtimeNs)
  ) return null;
  return { path: candidatePath, device, inode, birthtimeNs };
}

function parseRepositoryIdentity(value: unknown): RepositoryIdentity | null {
  if (!isRecord(value) || value["schemaVersion"] !== 1) return null;
  const worktreeRoot = parseRepositoryIdentityEntry(value["worktreeRoot"]);
  const gitDir = parseRepositoryIdentityEntry(value["gitDir"]);
  const commonDir = parseRepositoryIdentityEntry(value["commonDir"]);
  if (worktreeRoot === null || gitDir === null || commonDir === null) return null;
  return { schemaVersion: 1, worktreeRoot, gitDir, commonDir };
}

function sameRepositoryIdentityEntry(left: RepositoryIdentityEntry, right: RepositoryIdentityEntry): boolean {
  return left.path === right.path && left.device === right.device && left.inode === right.inode && left.birthtimeNs === right.birthtimeNs;
}

function sameRepositoryIdentity(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
  return left.schemaVersion === right.schemaVersion &&
    sameRepositoryIdentityEntry(left.worktreeRoot, right.worktreeRoot) &&
    sameRepositoryIdentityEntry(left.gitDir, right.gitDir) &&
    sameRepositoryIdentityEntry(left.commonDir, right.commonDir);
}

async function localDirectoryIdentity(inputPath: string): Promise<RepositoryIdentityEntry> {
  let canonicalPath: string;
  try { canonicalPath = await realpath(inputPath); } catch { throw gitInspectionFailure("git_directory_unavailable"); }
  let metadata;
  try { metadata = await lstat(canonicalPath, { bigint: true }); } catch { throw gitInspectionFailure("git_directory_unavailable"); }
  if (!metadata.isDirectory()) throw gitInspectionFailure("git_directory_not_directory");
  return {
    path: canonicalPath,
    device: metadata.dev.toString(),
    inode: metadata.ino.toString(),
    birthtimeNs: metadata.birthtimeNs.toString(),
  };
}

async function resolveGitDirectoryIdentity(
  result: GitCommandResult,
  rootPath: string,
  label: "git_dir" | "common_dir",
): Promise<RepositoryIdentityEntry> {
  if (isAbnormalGitResult(result)) {
    throw gitInspectionFailure(`${label}_${result.timedOut ? "timeout" : result.outputTruncated ? "output_truncated" : "exit_unconfirmed"}`);
  }
  const rawPath = result.stdout.trim();
  if (!result.ok || rawPath.length === 0) throw gitInspectionFailure(`${label}_query_failed`);
  const absolutePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(rootPath, rawPath);
  return localDirectoryIdentity(absolutePath);
}

export async function inspectLocalRepository(
  inputPath: string,
  options: { readonly gitRunner?: GitCommandRunner } = {},
): Promise<RepositoryInspection> {
  const trimmed = inputPath.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) throw new WorkbenchError(400, "invalid_path", "请输入有效的本地仓库路径。");
  let canonicalInput: string;
  try { canonicalInput = await realpath(path.resolve(trimmed)); } catch {
    throw new WorkbenchError(400, "path_not_found", "本地路径不存在或无法访问。");
  }
  let pathStat;
  try { pathStat = await lstat(canonicalInput); } catch { throw new WorkbenchError(403, "permission_denied", "无法读取该路径。"); }
  if (!pathStat.isDirectory()) throw new WorkbenchError(400, "not_directory", "登记路径必须是目录。");

  const gitRunner = options.gitRunner ?? runGit;
  const top = await gitRunner(canonicalInput, ["rev-parse", "--show-toplevel"]);
  if (isAbnormalGitResult(top)) {
    throw gitInspectionFailure(top.timedOut ? "timeout" : top.outputTruncated ? "output_truncated" : "exit_unconfirmed");
  }
  if (!top.ok || top.stdout.trim().length === 0) {
    throw new WorkbenchError(400, "not_git_repository", "该目录不是 Git 仓库，或其上级目录不是可识别的 Git 根目录。");
  }
  let rootPath: string;
  try { rootPath = await realpath(top.stdout.trim()); } catch {
    throw new WorkbenchError(400, "not_git_repository", "Git 根目录无法解析。");
  }
  if (path.resolve(rootPath) !== rootPath) throw new WorkbenchError(400, "git_root_invalid", "Git 根目录不是规范化绝对路径。");

  const [branchResult, headResult, statusResult, gitDirResult, commonDirResult] = await Promise.all([
    gitRunner(rootPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    gitRunner(rootPath, ["rev-parse", "--verify", "HEAD"]),
    gitRunner(rootPath, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]),
    gitRunner(rootPath, ["rev-parse", "--absolute-git-dir"]),
    gitRunner(rootPath, ["rev-parse", "--git-common-dir"]),
  ]);
  for (const [name, result] of [
    ["branch", branchResult], ["head", headResult], ["status", statusResult], ["git_dir", gitDirResult], ["common_dir", commonDirResult],
  ] as const) {
    if (isAbnormalGitResult(result)) {
      throw gitInspectionFailure(`${name}_${result.timedOut ? "timeout" : result.outputTruncated ? "output_truncated" : "exit_unconfirmed"}`);
    }
  }

  let branch: string | null = null;
  let branchQuerySucceeded = false;
  if (branchResult.ok) {
    const value = branchResult.stdout.trim();
    if (value.length === 0) throw gitInspectionFailure("empty_branch_ref");
    branch = value;
    branchQuerySucceeded = true;
  } else if (branchResult.code !== 1 || branchResult.stdout.trim().length > 0 || branchResult.stderr.trim().length > 0) {
    throw gitInspectionFailure(`branch_query_failed_${branchResult.code === null ? "unknown" : String(branchResult.code)}`);
  }

  const headValue = headResult.stdout.trim();
  let headSha: string | null = null;
  let emptyRepository = false;
  if (headResult.ok) {
    if (!/^[0-9a-f]{40,64}$/i.test(headValue)) throw gitInspectionFailure("invalid_head_sha");
    headSha = headValue;
  } else {
    const stderr = headResult.stderr.trim();
    const isUnborn = branchQuerySucceeded && (headResult.code === 1 || headResult.code === 128) &&
      /Needed a single revision|ambiguous argument 'HEAD'|unknown revision|Not a valid object name/i.test(stderr);
    if (!isUnborn) throw gitInspectionFailure("head_query_failed");
    emptyRepository = true;
  }
  if (!statusResult.ok) throw gitInspectionFailure("status_query_failed");
  const [worktreeRoot, gitDir, commonDir] = await Promise.all([
    localDirectoryIdentity(rootPath),
    resolveGitDirectoryIdentity(gitDirResult, rootPath, "git_dir"),
    resolveGitDirectoryIdentity(commonDirResult, rootPath, "common_dir"),
  ]);
  const repositoryIdentity: RepositoryIdentity = { schemaVersion: 1, worktreeRoot, gitDir, commonDir };

  const changedEntries = parsePorcelainZ(statusResult.stdout);
  const stagedCount = changedEntries.filter((entry) => entry.indexStatus !== " " && entry.indexStatus !== "?" && entry.indexStatus !== "!").length;
  const unstagedCount = changedEntries.filter((entry) => entry.worktreeStatus !== " " && entry.worktreeStatus !== "?" && entry.worktreeStatus !== "!").length;
  const untrackedCount = changedEntries.filter((entry) => entry.rawStatus === "??").length;
  const git: GitInspection = {
    rootPath,
    branch,
    headSha,
    detachedHead: !emptyRepository && !branchQuerySucceeded,
    emptyRepository,
    dirty: changedEntries.length > 0,
    changedFileCount: changedEntries.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
    changedFiles: changedEntries.slice(0, 200).map((entry) => entry.path),
    changedEntries: changedEntries.slice(0, 200),
  };

  let entries;
  try { entries = await readdir(rootPath, { withFileTypes: true }); } catch {
    throw new WorkbenchError(403, "permission_denied", "无法列出仓库根目录。");
  }
  const regularRootFiles = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));

  let pkg: Record<string, unknown> | null = null;
  const packageBytes = await readOptionalRepoFile(rootPath, "package.json", MAX_MANIFEST_BYTES);
  if (packageBytes !== null) {
    try {
      const parsed: unknown = JSON.parse(packageBytes.toString("utf8"));
      if (isRecord(parsed)) pkg = parsed;
    } catch { pkg = null; }
  }
  const decodedPackageManager = parsePackageManager(pkg?.["packageManager"]);
  const lockfiles = Object.keys(LOCKFILE_MANAGERS).filter((name) => regularRootFiles.has(name));
  const lockManagers = [...new Set(lockfiles.map((name) => LOCKFILE_MANAGERS[name]).filter((value): value is KnownPackageManager => value !== undefined))];
  const declaredManagerName = decodedPackageManager?.name ?? null;
  let packageManager: ProjectEnvironment["packageManager"];
  if (
    (declaredManagerName !== null && !isKnownPackageManager(declaredManagerName)) ||
    lockManagers.length > 1 ||
    (declaredManagerName !== null && isKnownPackageManager(declaredManagerName) && lockManagers.length === 1 && lockManagers[0] !== declaredManagerName)
  ) {
    packageManager = "ambiguous";
  } else if (declaredManagerName !== null && isKnownPackageManager(declaredManagerName)) {
    packageManager = declaredManagerName;
  } else if (lockManagers.length === 1) {
    packageManager = lockManagers[0] ?? "unknown";
  } else {
    packageManager = "unknown";
  }

  const readVersionFile = async (name: string): Promise<string | null> => {
    const bytes = await readOptionalRepoFile(rootPath, name, MAX_VERSION_FILE_BYTES);
    if (bytes === null) return null;
    const value = bytes.toString("utf8").trim();
    return value.length > 0 && value.length <= 512 && !value.includes("\0") ? value : null;
  };
  const [nvmrc, nodeVersionFile] = await Promise.all([readVersionFile(".nvmrc"), readVersionFile(".node-version")]);
  const enginesRaw = pkg !== null && isRecord(pkg["engines"]) ? pkg["engines"] : {};
  const declaredEngines: Record<string, string> = {};
  for (const [key, value] of Object.entries(enginesRaw)) {
    if (typeof value === "string" && /^[A-Za-z0-9 ._^~<>=|*-]{1,80}$/.test(value)) declaredEngines[key] = value;
  }
  const declaredNode = declaredEngines["node"];
  const runtimeNode = declaredNode ?? nvmrc ?? nodeVersionFile;
  const dependencies = pkg !== null && isRecord(pkg["dependencies"]) ? Object.keys(pkg["dependencies"]) : [];
  const devDependencies = pkg !== null && isRecord(pkg["devDependencies"]) ? Object.keys(pkg["devDependencies"]) : [];
  const hasTsConfig = regularRootFiles.has("tsconfig.json");
  const hasPyproject =
    regularRootFiles.has("pyproject.toml") &&
    (await readOptionalRepoFile(rootPath, "pyproject.toml", MAX_MANIFEST_BYTES)) !== null;
  const techStack =
    pkg !== null
      ? dependencies.concat(devDependencies).includes("typescript") || hasTsConfig
        ? hasPyproject
          ? ["nodejs", "typescript", "python"]
          : ["nodejs", "typescript"]
        : hasPyproject
          ? ["nodejs", "python"]
          : ["nodejs"]
      : hasTsConfig
        ? hasPyproject
          ? ["typescript", "python"]
          : ["typescript"]
        : hasPyproject
          ? ["python"]
          : ["unknown"];
  const manifestPath = pkg !== null ? "package.json" : hasPyproject ? "pyproject.toml" : null;
  const scripts = pkg !== null && isRecord(pkg["scripts"]) ? pkg["scripts"] : {};
  const runner = packageManager === "ambiguous" || packageManager === "unknown" ? null : packageManager;
  const commandFor = (key: "typecheck" | "test" | "build"): string | null => {
    const script = scripts[key];
    if (runner === null || typeof script !== "string" || script.trim().length === 0 || script.length > 256 || /[\r\n\0]/.test(script)) return null;
    return `${runner} run ${key}`;
  };
  return {
    path: rootPath,
    git,
    environment: {
      runtime: {
        node: runtimeNode,
        packageManager: decodedPackageManager?.raw ?? null,
        nvmrc,
        nodeVersionFile,
        declaredEngines,
      },
      techStack,
      packageManager,
      lockfiles,
      manifestPath,
      hasTsConfig,
      detectedAt: new Date().toISOString(),
    },
    suggestedCommands: { typecheck: commandFor("typecheck"), test: commandFor("test"), build: commandFor("build") },
    repositoryIdentity,
  };
}

export class WorkbenchStore {
  private readonly db: DatabaseSync;

  private readonly approvedProjects = new Map<string, { version: number; grants: ReturnType<typeof projectGrants> }>();

  constructor(readonly dbPath: string, private readonly host?: SupervisedDeliveryHostOptions) {
    dbPath = dbPath === ":memory:" ? dbPath : path.resolve(dbPath);
    if (dbPath !== ":memory:") mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS workbench_projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, canonical_path TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL, config_version INTEGER NOT NULL, payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS workbench_meta (key TEXT PRIMARY KEY, value TEXT);`);
    // Only the trusted host may grant project capabilities. Pin them to the
    // registered version before HTTP starts. Never persist them in payload_json.
    if (host?.enabled) {
      for (const id of host.allowedProjectIds) {
        const project = this.get(id);
        if (project) this.approvedProjects.set(id, { version: project.configVersion, grants: projectGrants(host, id) });
      }
    }
  }

  supervisedHardLimits(project: ProjectRecord) {
    const approved = this.approvedProjects.get(project.id);
    const live = projectGrants(this.host, project.id);
    const current = approved?.version === project.configVersion;
    return {
      ...project.hardLimits,
      allowRepositoryScriptExecution: current && approved.grants.allowRepositoryScriptExecution && live.allowRepositoryScriptExecution,
      allowOutboundRepoContent: current && approved.grants.allowOutboundRepoContent && live.allowOutboundRepoContent,
    };
  }

  close(): void { this.db.close(); }

  private parse(row: Row): ProjectRecord {
    const parsed: unknown = JSON.parse(String(row["payload_json"]));
    if (!isRecord(parsed) || !isRecord(parsed["git"])) throw new Error("Corrupted workbench project payload");
    const record = parsed as unknown as ProjectRecord;
    const repositoryIdentity = parseRepositoryIdentity(Reflect.get(parsed, "repositoryIdentity"));
    const normalizedRecord: ProjectRecord = { ...record, repositoryIdentity };
    const existingEntries: unknown = Reflect.get(record.git, "changedEntries");
    if (Array.isArray(existingEntries)) return normalizedRecord;
    const changedFiles = Array.isArray(record.git.changedFiles) ? record.git.changedFiles : [];
    const legacyEntries: GitChangedEntry[] = changedFiles.map((file) => ({
      path: file,
      originalPath: null,
      indexStatus: "?",
      worktreeStatus: "?",
      rawStatus: "??",
    }));
    return { ...normalizedRecord, git: { ...record.git, changedEntries: legacyEntries } };
  }

  private withTransaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      try { this.db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  private setCurrentRaw(id: string | null): void {
    this.db.prepare("INSERT INTO workbench_meta(key,value) VALUES('current_project_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(id);
  }

  private getCurrentIdRaw(): string | null {
    const row = this.db.prepare("SELECT value FROM workbench_meta WHERE key='current_project_id'").get() as Row | undefined;
    return row === undefined || row["value"] === null ? null : String(row["value"]);
  }

  list(): readonly ProjectRecord[] {
    return (this.db.prepare("SELECT * FROM workbench_projects ORDER BY updated_at DESC, id DESC").all() as Row[]).map((row) => this.parse(row));
  }

  get(id: string): ProjectRecord | null {
    const row = this.db.prepare("SELECT * FROM workbench_projects WHERE id=?").get(id) as Row | undefined;
    return row === undefined ? null : this.parse(row);
  }

  getCurrentId(): string | null { return this.getCurrentIdRaw(); }
  setCurrent(id: string | null): void { this.setCurrentRaw(id); }

  insert(record: ProjectRecord): ProjectRecord {
    try {
      return this.withTransaction(() => {
        this.db.prepare("INSERT INTO workbench_projects(id,name,canonical_path,schema_version,config_version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
          .run(record.id, record.name, record.path, record.schemaVersion, record.configVersion, JSON.stringify(record), record.createdAt, record.updatedAt);
        this.setCurrentRaw(record.id);
        return record;
      });
    } catch (error: unknown) {
      if (String(Reflect.get(Object(error), "message")).includes("UNIQUE")) {
        throw new WorkbenchError(409, "duplicate_project_path", "该仓库路径已经登记，不能通过相对路径、符号链接或尾部分隔符重复添加。");
      }
      throw error;
    }
  }

  mutate(id: string, build: (current: ProjectRecord) => ProjectRecord): ProjectRecord {
    return this.withTransaction(() => {
      const current = this.get(id);
      if (current === null) throw new WorkbenchError(404, "project_not_found", "项目档案不存在。");
      const next = build(current);
      if (next.id !== id || !Number.isSafeInteger(next.configVersion) || next.configVersion <= current.configVersion) {
        throw new WorkbenchError(409, "config_version_conflict", "项目配置版本冲突，请重新读取后重试。", { currentConfigVersion: current.configVersion });
      }
      const changes = Number(this.db.prepare("UPDATE workbench_projects SET name=?,config_version=?,payload_json=?,updated_at=? WHERE id=? AND config_version=?")
        .run(next.name, next.configVersion, JSON.stringify(next), next.updatedAt, id, current.configVersion).changes);
      if (changes !== 1) {
        throw new WorkbenchError(409, "config_version_conflict", "项目配置版本冲突，请重新读取后重试。", { currentConfigVersion: current.configVersion });
      }
      return next;
    });
  }

  update(record: ProjectRecord, expectedConfigVersion?: number): ProjectRecord {
    return this.mutate(record.id, (current) => {
      if (expectedConfigVersion !== undefined && current.configVersion !== expectedConfigVersion) {
        throw new WorkbenchError(409, "config_version_conflict", "项目配置已被其他操作更新，请重新读取后再保存。", { expectedConfigVersion, currentConfigVersion: current.configVersion });
      }
      return record;
    });
  }

  delete(id: string, expectedConfigVersion?: number): boolean {
    return this.withTransaction(() => {
      const row = this.db.prepare("SELECT config_version FROM workbench_projects WHERE id=?").get(id) as Row | undefined;
      if (row === undefined) throw new WorkbenchError(404, "project_not_found", "项目档案不存在。");
      const currentVersion = Number(row["config_version"]);
      if (expectedConfigVersion !== undefined && currentVersion !== expectedConfigVersion) {
        throw new WorkbenchError(409, "config_version_conflict", "项目配置已被其他操作更新，请重新读取后再移除。", { expectedConfigVersion, currentConfigVersion: currentVersion });
      }
      const changes = Number(this.db.prepare("DELETE FROM workbench_projects WHERE id=? AND config_version=?").run(id, currentVersion).changes);
      if (changes !== 1) throw new WorkbenchError(409, "config_version_conflict", "项目配置版本冲突，请重新读取后重试。", { currentConfigVersion: currentVersion });
      revokeRemovedProjectBinding(this.db, id);
      if (this.getCurrentIdRaw() === id) {
        const next = this.db.prepare("SELECT id FROM workbench_projects ORDER BY updated_at DESC, id DESC LIMIT 1").get() as Row | undefined;
        this.setCurrentRaw(next === undefined ? null : String(next["id"]));
      }
      return true;
    });
  }
}

const HARD_LIMITS: ProjectHardLimits = {
  allowOutboundRepoContent: false,
  allowDependencyInstall: false,
  allowRepositoryScriptExecution: false,
  protectedPaths: [".git/**", ".env", ".env.*", "**/*.pem", "**/id_rsa"],
};
const EMPTY_COMMANDS: ProjectCommands = { typecheck: null, test: null, build: null };

function cleanString(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new WorkbenchError(400, "validation_error", `${field} 必须是非空字符串且不超过 ${String(max)} 个字符。`);
  }
  return value.trim();
}

function cleanPathList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 100) throw new WorkbenchError(400, "validation_error", `${field} 必须是字符串数组。`);
  const out: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" || item.length === 0 || item.length > 240 ||
      item !== item.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(item)
    ) {
      throw new WorkbenchError(400, "validation_error", `${field} 含非法路径。`);
    }
    const normalized = item.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) {
      throw new WorkbenchError(400, "validation_error", `${field} 含非法路径。`);
    }
    out.push(normalized);
  }
  return [...new Set(out)];
}

function cleanNullableCommand(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value === "string" && value.length <= 256 && !/[\r\n\0]/.test(value)) return value.trim() || null;
  throw new WorkbenchError(400, "validation_error", `commands.${field} 无效。`);
}

function cleanCommands(value: unknown): ProjectCommands {
  if (value === undefined) return EMPTY_COMMANDS;
  if (!isRecord(value)) throw new WorkbenchError(400, "validation_error", "commands 结构无效。");
  for (const key of Object.keys(value)) {
    if (key !== "typecheck" && key !== "test" && key !== "build") throw new WorkbenchError(400, "validation_error", "commands 含未知字段。");
  }
  return {
    typecheck: value["typecheck"] === undefined ? null : cleanNullableCommand(value["typecheck"], "typecheck"),
    test: value["test"] === undefined ? null : cleanNullableCommand(value["test"], "test"),
    build: value["build"] === undefined ? null : cleanNullableCommand(value["build"], "build"),
  };
}

function cleanCommandsPatch(value: unknown): Partial<ProjectCommands> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new WorkbenchError(400, "validation_error", "commands 结构无效。");
  for (const key of Object.keys(value)) {
    if (key !== "typecheck" && key !== "test" && key !== "build") throw new WorkbenchError(400, "validation_error", "commands 含未知字段。");
  }
  const typecheck = Object.hasOwn(value, "typecheck") ? cleanNullableCommand(value["typecheck"], "typecheck") : undefined;
  const test = Object.hasOwn(value, "test") ? cleanNullableCommand(value["test"], "test") : undefined;
  const build = Object.hasOwn(value, "build") ? cleanNullableCommand(value["build"], "build") : undefined;
  return {
    ...(typecheck !== undefined ? { typecheck } : {}),
    ...(test !== undefined ? { test } : {}),
    ...(build !== undefined ? { build } : {}),
  };
}

function cleanNotes(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 1000) throw new WorkbenchError(400, "validation_error", "notes 无效。");
  return value;
}

export function parseExpectedConfigVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new WorkbenchError(400, "validation_error", "expectedConfigVersion 必须是正整数。");
  }
  return value;
}

interface ProjectServiceOptions {
  readonly inspect?: (inputPath: string) => Promise<RepositoryInspection>;
  readonly now?: () => Date;
}

export class ProjectService {
  private readonly inspectRepository: (inputPath: string) => Promise<RepositoryInspection>;
  private readonly now: () => Date;

  constructor(private readonly store: WorkbenchStore, options: ProjectServiceOptions = {}) {
    this.inspectRepository = options.inspect ?? inspectLocalRepository;
    this.now = options.now ?? (() => new Date());
  }

  list(): readonly ProjectRecord[] { return this.store.list(); }

  get(id: string): ProjectRecord {
    const found = this.store.get(id);
    if (found === null) throw new WorkbenchError(404, "project_not_found", "项目档案不存在。");
    return found;
  }

  async inspect(inputPath: string): Promise<RepositoryInspection> { return this.inspectRepository(inputPath); }

  async create(raw: Record<string, unknown>): Promise<ProjectRecord> {
    const requestedPath = cleanString(raw["path"], "path", 4096);
    const expectedPath = raw["expectedPath"] === undefined ? undefined : cleanString(raw["expectedPath"], "expectedPath", 4096);
    const expectedGitRoot = raw["expectedGitRoot"] === undefined ? undefined : cleanString(raw["expectedGitRoot"], "expectedGitRoot", 4096);
    let expectedRepositoryIdentity: RepositoryIdentity | undefined;
    if (raw["expectedRepositoryIdentity"] !== undefined) {
      const parsedIdentity = parseRepositoryIdentity(raw["expectedRepositoryIdentity"]);
      if (parsedIdentity === null) throw new WorkbenchError(400, "validation_error", "expectedRepositoryIdentity 无效。");
      expectedRepositoryIdentity = parsedIdentity;
    }
    const inspected = await this.inspectRepository(requestedPath);
    if (
      (expectedPath !== undefined && inspected.path !== expectedPath) ||
      (expectedGitRoot !== undefined && inspected.git.rootPath !== expectedGitRoot) ||
      (expectedPath !== undefined && expectedGitRoot !== undefined && expectedPath !== expectedGitRoot) ||
      (expectedRepositoryIdentity !== undefined && !sameRepositoryIdentity(inspected.repositoryIdentity, expectedRepositoryIdentity))
    ) {
      throw new WorkbenchError(409, "inspection_stale", "仓库检查结果已失效，请确认当前路径后重新执行只读检查。");
    }
    let name: string;
    if (raw["name"] === undefined || (typeof raw["name"] === "string" && raw["name"].trim().length === 0)) {
      name = path.basename(inspected.path);
    } else {
      name = cleanString(raw["name"], "name", 120);
    }
    const now = this.now().toISOString();
    const allowedPaths = raw["allowedPaths"] === undefined ? [] : cleanPathList(raw["allowedPaths"], "allowedPaths");
    const forbiddenPaths = raw["forbiddenPaths"] === undefined ? [] : cleanPathList(raw["forbiddenPaths"], "forbiddenPaths");
    const commands = cleanCommands(raw["commands"]);
    const notes = raw["notes"] === undefined ? null : cleanNotes(raw["notes"]);
    const record: ProjectRecord = {
      id: `prj-${randomUUID()}`,
      schemaVersion: 1,
      configVersion: 1,
      name,
      path: inspected.path,
      git: inspected.git,
      environment: inspected.environment,
      commands,
      suggestedCommands: inspected.suggestedCommands,
      allowedPaths,
      forbiddenPaths,
      outboundContentPolicy: "deny",
      notes,
      hardLimits: HARD_LIMITS,
      repositoryIdentity: inspected.repositoryIdentity,
      createdAt: now,
      updatedAt: now,
    };
    return this.store.insert(record);
  }

  async refresh(id: string): Promise<ProjectRecord> {
    const initial = this.get(id);
    const initialIdentity = initial.repositoryIdentity;
    if (initialIdentity === null) {
      throw new WorkbenchError(
        409,
        "repository_identity_unverified",
        "该历史档案缺少本地仓库实体身份，无法自动刷新或继承原授权；请移除登记后重新只读检查并登记。",
      );
    }
    if (initial.git.rootPath !== initial.path) {
      throw new WorkbenchError(409, "repository_identity_mismatch", "登记档案的路径与 Git 根目录不一致，已保留原档案且未刷新。");
    }
    let inspected: RepositoryInspection;
    try {
      inspected = await this.inspectRepository(initial.path);
    } catch (error: unknown) {
      if (error instanceof WorkbenchError) {
        if (error.code === "path_not_found" || error.code === "not_directory") {
          throw new WorkbenchError(409, "project_moved_or_missing", "项目路径已移动、删除或不可访问；登记信息保留，未修改真实仓库。");
        }
        if (error.code === "not_git_repository" || error.code === "git_root_invalid") {
          throw new WorkbenchError(409, "repository_identity_mismatch", "原登记路径已不再指向同一 Git 仓库，已保留原档案且未刷新。");
        }
      }
      throw error;
    }
    if (
      inspected.path !== initial.path ||
      inspected.git.rootPath !== inspected.path ||
      inspected.git.rootPath !== initial.git.rootPath ||
      !sameRepositoryIdentity(inspected.repositoryIdentity, initialIdentity)
    ) {
      throw new WorkbenchError(409, "repository_identity_mismatch", "项目路径或 Git 根目录已漂移，已保留原档案且未写入其他仓库的检测结果。");
    }
    try {
      return this.store.mutate(id, (current) => {
        if (
          current.repositoryIdentity === null ||
          current.path !== initial.path ||
          current.git.rootPath !== initial.git.rootPath ||
          !sameRepositoryIdentity(current.repositoryIdentity, inspected.repositoryIdentity) ||
          !sameRepositoryIdentity(current.repositoryIdentity, initialIdentity)
        ) {
          throw new WorkbenchError(409, "repository_identity_mismatch", "项目身份在刷新期间发生变化，已保留原档案且未刷新。");
        }
        return {
          ...current,
          git: inspected.git,
          environment: inspected.environment,
          suggestedCommands: inspected.suggestedCommands,
          configVersion: current.configVersion + 1,
          updatedAt: this.now().toISOString(),
        };
      });
    } catch (error: unknown) {
      if (error instanceof WorkbenchError && error.code === "project_not_found") {
        throw new WorkbenchError(409, "project_removed_during_refresh", "项目在只读检查期间已被移除，未恢复登记或更新其他项目。");
      }
      throw error;
    }
  }

  update(id: string, raw: Record<string, unknown>): ProjectRecord {
    const expectedConfigVersion = parseExpectedConfigVersion(raw["expectedConfigVersion"]);
    const name = raw["name"] === undefined ? undefined : cleanString(raw["name"], "name", 120);
    const commandsPatch = cleanCommandsPatch(raw["commands"]);
    const allowedPaths = raw["allowedPaths"] === undefined ? undefined : cleanPathList(raw["allowedPaths"], "allowedPaths");
    const forbiddenPaths = raw["forbiddenPaths"] === undefined ? undefined : cleanPathList(raw["forbiddenPaths"], "forbiddenPaths");
    if (raw["outboundContentPolicy"] !== undefined && raw["outboundContentPolicy"] !== "deny") {
      throw new WorkbenchError(403, "hard_limit_override_forbidden", "项目硬性外发限制必须保持拒绝。");
    }
    const notes = raw["notes"] === undefined ? undefined : cleanNotes(raw["notes"]);
    return this.store.mutate(id, (current) => {
      if (expectedConfigVersion !== undefined && current.configVersion !== expectedConfigVersion) {
        throw new WorkbenchError(409, "config_version_conflict", "项目配置已被其他操作更新，请重新读取后再保存。", {
          expectedConfigVersion,
          currentConfigVersion: current.configVersion,
        });
      }
      return {
        ...current,
        name: name ?? current.name,
        commands: { ...current.commands, ...commandsPatch },
        allowedPaths: allowedPaths ?? current.allowedPaths,
        forbiddenPaths: forbiddenPaths ?? current.forbiddenPaths,
        outboundContentPolicy: "deny",
        notes: notes === undefined ? current.notes : notes,
        hardLimits: HARD_LIMITS,
        configVersion: current.configVersion + 1,
        updatedAt: this.now().toISOString(),
      };
    });
  }

  remove(id: string, expectedConfigVersion?: number): void {
    this.store.delete(id, parseExpectedConfigVersion(expectedConfigVersion));
  }

  select(id: string): ProjectRecord {
    const project = this.get(id);
    this.store.setCurrent(id);
    return project;
  }

  current(): ProjectRecord | null {
    const id = this.store.getCurrentId();
    return id === null ? null : this.store.get(id);
  }
}

export interface WorkbenchFeishuNotificationOptions {
  readonly transportMode?: FeishuTransportMode;
  readonly apiBaseUrl?: string;
  /** Explicit opt-in required to authorize real external Feishu delivery (default: false). */
  readonly authorizeRealDelivery?: boolean;
  /** Scoped real-delivery authorization required when transportMode === "authorized_real". */
  readonly realDeliveryAuthorization?: FeishuRealDeliveryAuthorization | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface WorkbenchNotificationOptions {
  /**
   * Local mock notification adapter for offline background scheduling.
   * Real outbound / Feishu adapters require explicit authorizeRealDelivery opt-in.
   */
  readonly adapter?: DecisionNotificationAdapter;
  readonly feishu?: WorkbenchFeishuNotificationOptions;
  readonly workerId?: string;
  readonly channels?: readonly DecisionNotificationChannel[];
  readonly leaseDurationMs?: number;
  readonly sendTimeoutMs?: number;
  /** Base retry delay for definitively retryable failures (default: 5_000 ms). */
  readonly retryDelayMs?: number;
  /** Exponential backoff factor per attempt (default: 2). */
  readonly retryBackoffFactor?: number;
  /** Upper bound for retry backoff delay (default: 60_000 ms). */
  readonly maxRetryDelayMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxBatchSize?: number;
  /** Graceful drain budget for in-flight notification sends during close() (default: 3_000 ms). */
  readonly stopTimeoutMs?: number;
  /** Post-abort drain budget so an aborted attempt commits needs_inspection before SQLite closes (default: 1_000 ms). */
  readonly abortDrainTimeoutMs?: number;
  /** Trusted clock evaluated for startup recovery, scheduling, and writebacks. */
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
  readonly onRecovery?: (result: RecoverDecisionNotificationsResult) => void;
  readonly onCycleComplete?: (result: DecisionNotificationWorkerCycleResult) => void;
  readonly hooks?: DecisionNotificationWorkerHooks;
  /** Optional hook run after HTTP bind & notification recovery, right before starting the worker (for startup failure tests). */
  readonly beforeWorkerStart?: () => void;
}

export interface WorkbenchNotificationHandle {
  readonly workerId: string;
  readonly channels: readonly DecisionNotificationChannel[];
  readonly adapter: DecisionNotificationAdapter;
  readonly worker: DecisionNotificationSenderWorker;
  readonly startupRecovery: RecoverDecisionNotificationsResult;
  readonly isRunning: boolean;
  readonly hasPendingTimer: boolean;
  readonly isIdleWaiting: boolean;
  wake(): void;
}

export interface ServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly dbPath?: string;
  readonly evidenceBaseDir?: string;
  readonly webDistDir?: string;
  readonly quiet?: boolean;
  /** Optional controllable clock (defaults to Date.now) for deterministic deadline/budget tests. */
  readonly now?: () => number;
  readonly taskTestHooks?: WorkbenchTaskServiceOptions["testHooks"];
  readonly notifications?: WorkbenchNotificationOptions;
  /** Independent Git deliverer policy (default: disabled / preview-only). */
  readonly delivery?: GitDelivererPolicyOptions;
  /** Trusted host authorization for supervised_delivery tasks (default: OFF). */
  readonly supervisedDelivery?: SupervisedDeliveryHostOptions;
}

export interface WorkbenchServerHandle {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly store: WorkbenchStore;
  readonly tasks: WorkbenchTaskService;
  readonly delivery: GitDeliverer;
  readonly feishuConfig: FeishuNotificationConfigService;
  readonly startupReconciliation: StartupReconciliationReport;
  readonly notificationStartupRecovery: RecoverDecisionNotificationsResult;
  readonly notifications: WorkbenchNotificationHandle;
  close(): Promise<void>;
}

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string | string[]> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...headers,
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new WorkbenchError(415, "unsupported_media_type", "写请求必须使用 application/json。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 256 * 1024) throw new WorkbenchError(413, "payload_too_large", "请求体超过 256KB 限制。");
    chunks.push(buffer);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
    throw new WorkbenchError(400, "invalid_json", "请求体不是有效 JSON。");
  }
  if (!isRecord(parsed)) throw new WorkbenchError(400, "validation_error", "请求体必须是 JSON 对象。");
  return parsed;
}

function assertAllowedBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new WorkbenchError(400, "validation_error", `请求体包含未允许字段：${key}`);
    }
  }
}

function parseDeliveryPreviewBody(body: Record<string, unknown>): DeliveryPreviewRequest {
  assertAllowedBodyKeys(body, new Set(["remoteName", "targetBranch", "commitMessage"]));
  const result: DeliveryPreviewRequest = {};
  if (body["remoteName"] !== undefined) {
    if (typeof body["remoteName"] !== "string") throw new WorkbenchError(400, "validation_error", "remoteName 必须是字符串。");
    result.remoteName = body["remoteName"];
  }
  if (body["targetBranch"] !== undefined) {
    if (typeof body["targetBranch"] !== "string") throw new WorkbenchError(400, "validation_error", "targetBranch 必须是字符串。");
    result.targetBranch = body["targetBranch"];
  }
  if (body["commitMessage"] !== undefined) {
    if (typeof body["commitMessage"] !== "string") throw new WorkbenchError(400, "validation_error", "commitMessage 必须是字符串。");
    result.commitMessage = body["commitMessage"];
  }
  return result;
}

function requireStringField(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (typeof val !== "string" || val.length === 0) {
    throw new WorkbenchError(400, "validation_error", `缺少必填字符串字段：${key}`);
  }
  return val;
}

function parseDeliveryExecuteBody(body: Record<string, unknown>): DeliveryExecuteRequest {
  assertAllowedBodyKeys(
    body,
    new Set([
      "humanConfirmed",
      "expectedSnapshotDigest",
      "expectedRequirementVersion",
      "expectedCandidateId",
      "expectedCandidateDigest",
      "expectedCandidateTreeSha",
      "expectedEvidenceFingerprint",
      "expectedBaselineSha",
      "expectedRemoteName",
      "expectedRemoteFingerprint",
      "targetBranch",
      "commitMessage",
    ]),
  );
  if (body["humanConfirmed"] !== true) {
    throw new WorkbenchError(400, "human_confirmation_required", "必须由用户勾选确认（humanConfirmed: true）后才能执行提交与推送。");
  }
  const reqVer = body["expectedRequirementVersion"];
  if (typeof reqVer !== "number" || !Number.isSafeInteger(reqVer) || reqVer <= 0) {
    throw new WorkbenchError(400, "validation_error", "expectedRequirementVersion 必须是正整数。");
  }
  return {
    humanConfirmed: true,
    expectedSnapshotDigest: requireStringField(body, "expectedSnapshotDigest"),
    expectedRequirementVersion: reqVer,
    expectedCandidateId: requireStringField(body, "expectedCandidateId"),
    expectedCandidateDigest: requireStringField(body, "expectedCandidateDigest"),
    expectedCandidateTreeSha: requireStringField(body, "expectedCandidateTreeSha"),
    expectedEvidenceFingerprint: requireStringField(body, "expectedEvidenceFingerprint"),
    expectedBaselineSha: requireStringField(body, "expectedBaselineSha"),
    expectedRemoteName: requireStringField(body, "expectedRemoteName"),
    expectedRemoteFingerprint: requireStringField(body, "expectedRemoteFingerprint"),
    targetBranch: requireStringField(body, "targetBranch"),
    commitMessage: requireStringField(body, "commitMessage"),
  };
}

function parseDeliveryRetryPushBody(body: Record<string, unknown>): DeliveryRetryPushRequest {
  assertAllowedBodyKeys(
    body,
    new Set([
      "humanConfirmed",
      "deliveryId",
      "expectedCommitSha",
      "expectedRemoteFingerprint",
      "expectedTargetBranch",
      "expectedRetryToken",
    ]),
  );
  if (body["humanConfirmed"] !== true) {
    throw new WorkbenchError(400, "human_confirmation_required", "重推同一提交必须由用户明确确认（humanConfirmed: true）。");
  }
  return {
    humanConfirmed: true,
    deliveryId: requireStringField(body, "deliveryId"),
    expectedCommitSha: requireStringField(body, "expectedCommitSha"),
    expectedRemoteFingerprint: requireStringField(body, "expectedRemoteFingerprint"),
    expectedTargetBranch: requireStringField(body, "expectedTargetBranch"),
    expectedRetryToken: requireStringField(body, "expectedRetryToken"),
  };
}

function boundaryToWorkbenchError(error: unknown): WorkbenchError {
  if (error instanceof WorkbenchError) return error;
  if (error instanceof FileBoundaryError) {
    if (error.kind === "missing") return new WorkbenchError(404, "static_not_found", "静态资源不存在。");
    if (error.kind === "too_large") return new WorkbenchError(413, "static_file_too_large", "静态资源超过 5MB 限制。");
    if (error.kind === "permission") return new WorkbenchError(403, "static_permission_denied", "无法读取静态资源。");
    return new WorkbenchError(403, "static_path_forbidden", "静态资源不在允许的构建目录内，或其文件类型无效。");
  }
  throw error;
}

async function resolveStaticAsset(webDistDir: string, requested: string): Promise<{ readonly rel: string; readonly bytes: Buffer }> {
  const rel = requested === "" ? "index.html" : requested;
  try {
    return { rel, bytes: await readContainedFile(webDistDir, rel, MAX_STATIC_FILE_BYTES) };
  } catch (error: unknown) {
    if (error instanceof FileBoundaryError && error.kind === "missing" && rel !== "index.html" && path.posix.extname(rel).length === 0) {
      try {
        return { rel: "index.html", bytes: await readContainedFile(webDistDir, "index.html", MAX_STATIC_FILE_BYTES) };
      } catch (fallbackError: unknown) {
        throw boundaryToWorkbenchError(fallbackError);
      }
    }
    throw boundaryToWorkbenchError(error);
  }
}

function parseVersionQuery(url: URL): number | undefined {
  const value = url.searchParams.get("expectedConfigVersion");
  if (value === null) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) throw new WorkbenchError(400, "validation_error", "expectedConfigVersion 必须是正整数。");
  return parseExpectedConfigVersion(Number(value));
}

function parseOptionalPositiveIntQuery(url: URL, name: string): number | null {
  const value = url.searchParams.get(name);
  if (value === null || value.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(value)) throw new WorkbenchTaskError(400, "validation_error", `${name} 必须是正整数。`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new WorkbenchTaskError(400, "validation_error", `${name} 必须是正整数。`);
  return parsed;
}

function rejectDisallowedQueryParams(url: URL, allowed: ReadonlySet<string>): void {
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new WorkbenchTaskError(400, "validation_error", `不支持的查询参数：${key}；不能传入任意本地文件路径。`);
    }
  }
}

const DEFAULT_WORKBENCH_NOTIFICATION_RETRY_DELAY_MS = 5_000;
const DEFAULT_WORKBENCH_NOTIFICATION_RETRY_BACKOFF_FACTOR = 2;
const DEFAULT_WORKBENCH_NOTIFICATION_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_WORKBENCH_NOTIFICATION_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_WORKBENCH_NOTIFICATION_ABORT_DRAIN_TIMEOUT_MS = 1_000;

function closeSafely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort cleanup during error unwind or idempotent shutdown.
  }
}

function parseNonNegativeTimeoutMs(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new WorkbenchError(400, "invalid_notification_config", `通知配置 ${label} 必须为非负有限数字。`);
  }
  return Math.floor(value);
}

async function closeHttpServerGracefully(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      server.closeAllConnections();
      finish();
    }, 500);
    forceTimer.unref();
    server.close(() => finish());
    server.closeIdleConnections();
  });
}

export async function startWorkbenchServer(options: ServerOptions = {}): Promise<WorkbenchServerHandle> {
  const host = options.host ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new WorkbenchError(400, "non_loopback_host", "工作台只允许监听回环地址。");
  }
  const requestedPort = options.port ?? 4317;
  const notificationOptions = options.notifications;
  const notificationStopTimeoutMs = parseNonNegativeTimeoutMs(
    notificationOptions?.stopTimeoutMs,
    DEFAULT_WORKBENCH_NOTIFICATION_STOP_TIMEOUT_MS,
    "stopTimeoutMs",
  );
  const notificationAbortDrainTimeoutMs = parseNonNegativeTimeoutMs(
    notificationOptions?.abortDrainTimeoutMs,
    DEFAULT_WORKBENCH_NOTIFICATION_ABORT_DRAIN_TIMEOUT_MS,
    "abortDrainTimeoutMs",
  );
  const feishuOptions = notificationOptions?.feishu;
  let feishuTransportMode: FeishuTransportMode = "disabled";
  if (feishuOptions?.transportMode !== undefined) {
    try {
      feishuTransportMode = assertValidFeishuTransportMode(feishuOptions.transportMode);
    } catch (error: unknown) {
      if (error instanceof FeishuConfigError) {
        throw new WorkbenchError(400, "invalid_notification_config", error.message);
      }
      throw error;
    }
  }
  if (feishuOptions?.authorizeRealDelivery === true && feishuTransportMode !== "authorized_real") {
    throw new WorkbenchError(
      400,
      "invalid_notification_config",
      "仅当 transportMode 为 authorized_real 时才可启用 authorizeRealDelivery。",
    );
  }
  if (feishuTransportMode === "authorized_real" && feishuOptions?.authorizeRealDelivery !== true) {
    throw new WorkbenchError(
      400,
      "notification_mock_adapter_required",
      "真实飞书发送默认关闭，开启 authorized_real 模式必须显式授权 authorizeRealDelivery。",
    );
  }
  let validatedRealDeliveryAuth: ValidatedFeishuRealDeliveryAuthorization | null = null;
  if (feishuTransportMode === "authorized_real") {
    if (
      feishuOptions?.realDeliveryAuthorization === undefined ||
      feishuOptions.realDeliveryAuthorization === null
    ) {
      throw new WorkbenchError(
        400,
        "real_delivery_authorization_required",
        "authorized_real 模式必须提供绑定项目、目标群、指定接收人与绑定版本的显式授权范围。",
      );
    }
    try {
      validatedRealDeliveryAuth = validateFeishuRealDeliveryAuthorization(
        feishuOptions.realDeliveryAuthorization,
      );
    } catch (error: unknown) {
      if (error instanceof FeishuConfigError) {
        throw new WorkbenchError(400, error.code, error.message);
      }
      throw error;
    }
  }
  const feishuRealSendAuthorized =
    feishuTransportMode === "authorized_real" &&
    feishuOptions?.authorizeRealDelivery === true &&
    validatedRealDeliveryAuth !== null;
  const feishuDispatchPolicy: FeishuNotificationDispatchPolicy = Object.freeze({
    transportMode: feishuTransportMode,
    realDeliveryAuthorization: validatedRealDeliveryAuth,
  });
  const injectedAdapter = notificationOptions?.adapter;
  if (injectedAdapter && !feishuRealSendAuthorized && (
    injectedAdapter.deliverySource !== "mock" ||
    injectedAdapter.supportedChannels.some(channel => injectedAdapter.resolveDeliverySource?.(channel) === "real")
  )) {
    throw new WorkbenchError(
      400,
      "notification_mock_adapter_required",
      "当前仅允许接入本地模拟通知适配器（deliverySource 必须为 mock）。",
    );
  }

  const stopNotifications = async (worker: DecisionNotificationSenderWorker): Promise<void> => {
    const result = await worker.stop({ timeoutMs: notificationStopTimeoutMs });
    if (!result.stopped && !(await worker.waitForDrain(notificationAbortDrainTimeoutMs))) {
      throw new WorkbenchError(503, "notification_drain_timeout", "通知发送未完成停止与写回。");
    }
  };

  const dbPath = path.resolve(options.dbPath ?? path.join(process.cwd(), ".soloforge", "workbench.sqlite"));
  let storeToClose: WorkbenchStore | null = null;
  let roleConfigStoreToClose: RoleConfigStore | null = null;
  let stateStoreToClose: SqliteStateStore | null = null;
  let taskServiceToClose: WorkbenchTaskService | null = null;
  let notificationWorkerToClose: DecisionNotificationSenderWorker | null = null;
  let serverToClose: http.Server | null = null;
  let listening = false;
  let closing = false;

  try {
    const store = new WorkbenchStore(dbPath, options.supervisedDelivery);
    storeToClose = store;
    const service = new ProjectService(store);
    const roleConfigStore = new RoleConfigStore(dbPath);
    roleConfigStoreToClose = roleConfigStore;
    const roleConfigService = new RoleConfigService(roleConfigStore, {
      getProject: (id) => {
        const project = store.get(id);
        return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
      },
      listProjects: () => store.list().map((project) => ({ id: project.id, name: project.name })),
    });
    const stateStore = new SqliteStateStore({ dbPath });
    stateStoreToClose = stateStore;
    const feishuConfigService = new FeishuNotificationConfigService({
      store: stateStore,
      projectExists: (id) => store.get(id) !== null,
      transportMode: feishuTransportMode,
      realSendAuthorized: feishuRealSendAuthorized,
      realDeliveryAuthorization: validatedRealDeliveryAuth,
      ...(feishuOptions?.env !== undefined ? { env: feishuOptions.env } : {}),
      ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
    });
    const notificationAdapter: DecisionNotificationAdapter =
      notificationOptions?.adapter ??
      (feishuTransportMode === "disabled"
        ? new LocalMockNotificationAdapter({ recordHistory: false })
        : new CompositeNotificationAdapter({
            adapterId: "workbench_notification_router",
            routes: {
              local_outbox: new LocalMockNotificationAdapter({ recordHistory: false }),
              feishu: new FeishuNotificationAdapter({
                transportMode: feishuTransportMode,
                authorizeRealDelivery: feishuRealSendAuthorized,
                realDeliveryAuthorization: validatedRealDeliveryAuth,
                ...(feishuOptions?.apiBaseUrl !== undefined ? { apiBaseUrl: feishuOptions.apiBaseUrl } : {}),
                ...(feishuOptions?.env !== undefined ? { env: feishuOptions.env } : {}),
                ...(feishuOptions?.requestTimeoutMs !== undefined
                  ? { requestTimeoutMs: feishuOptions.requestTimeoutMs }
                  : {}),
                ...(feishuOptions?.maxResponseBytes !== undefined
                  ? { maxResponseBytes: feishuOptions.maxResponseBytes }
                  : {}),
                verifyBinding: (snapshot) =>
                  verifyFeishuBindingConsistency(stateStore, {
                    expectedProjectId: snapshot.projectId,
                    snapshot,
                  }),
              }),
            },
          }));
    const resolvedEvidenceBaseDir = path.resolve(options.evidenceBaseDir ?? path.join(path.dirname(dbPath), "tasks"));
    const taskService = new WorkbenchTaskService({
      store,
      roleConfigService,
      stateStore,
      stateDbPath: dbPath,
      evidenceBaseDir: resolvedEvidenceBaseDir,
      inspectProject: (projectPath) => service.inspect(projectPath),
      feishuDispatchPolicy,
      ...(options.supervisedDelivery !== undefined ? { supervisedDelivery: options.supervisedDelivery } : {}),
      ...(options.delivery !== undefined ? { deliveryPolicy: options.delivery } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.taskTestHooks !== undefined ? { testHooks: options.taskTestHooks } : {}),
    });
    taskServiceToClose = taskService;
    const handleNotificationError = (error: unknown): void => {
      if (notificationOptions?.onError !== undefined) {
        notificationOptions.onError(error);
        return;
      }
      if (!options.quiet) {
        const safe = sanitizeThrownError(error);
        process.stderr.write(`[workbench:notifications] ${redactText(safe.message)}\n`);
      }
    };
    const notificationWorker = new DecisionNotificationSenderWorker({
      store: stateStore,
      adapter: notificationAdapter,
      retryDelayMs: notificationOptions?.retryDelayMs ?? DEFAULT_WORKBENCH_NOTIFICATION_RETRY_DELAY_MS,
      retryBackoffFactor:
        notificationOptions?.retryBackoffFactor ?? DEFAULT_WORKBENCH_NOTIFICATION_RETRY_BACKOFF_FACTOR,
      maxRetryDelayMs:
        notificationOptions?.maxRetryDelayMs ?? DEFAULT_WORKBENCH_NOTIFICATION_MAX_RETRY_DELAY_MS,
      recoverBeforeClaim: true,
      feishuDispatchPolicy,
      onError: handleNotificationError,
      ...(notificationOptions?.workerId !== undefined ? { workerId: notificationOptions.workerId } : {}),
      ...(notificationOptions?.channels !== undefined ? { channels: notificationOptions.channels } : {}),
      ...(notificationOptions?.leaseDurationMs !== undefined
        ? { leaseDurationMs: notificationOptions.leaseDurationMs }
        : {}),
      ...(notificationOptions?.sendTimeoutMs !== undefined
        ? { sendTimeoutMs: notificationOptions.sendTimeoutMs }
        : {}),
      ...(notificationOptions?.pollIntervalMs !== undefined
        ? { pollIntervalMs: notificationOptions.pollIntervalMs }
        : {}),
      ...(notificationOptions?.maxBatchSize !== undefined ? { maxBatchSize: notificationOptions.maxBatchSize } : {}),
      ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
      ...(notificationOptions?.onRecovery !== undefined ? { onRecovery: notificationOptions.onRecovery } : {}),
      ...(notificationOptions?.onCycleComplete !== undefined
        ? { onCycleComplete: notificationOptions.onCycleComplete }
        : {}),
      ...(notificationOptions?.hooks !== undefined ? { hooks: notificationOptions.hooks } : {}),
    });
    notificationWorkerToClose = notificationWorker;
    const reviewService = new WorkbenchReviewService({ stateStore, taskService });
    const delivererPolicy: GitDelivererPolicyOptions | undefined =
      options.delivery !== undefined || options.supervisedDelivery !== undefined
        ? {
            mode: options.delivery?.mode ?? "disabled",
            ...options.delivery,
            ...(options.supervisedDelivery !== undefined ? { hostAuthorization: options.supervisedDelivery } : {}),
          }
        : undefined;
    const deliverer = new GitDeliverer({
      stateStore,
      evidenceBaseDir: resolvedEvidenceBaseDir,
      getProject: (projectId) => {
        const proj = store.get(projectId);
        return proj === null ? null : { id: proj.id, name: proj.name, rootPath: proj.git.rootPath, configVersion: proj.configVersion };
      },
      getReviewBundle: (taskId) => reviewService.getReview(taskId),
      ...(delivererPolicy !== undefined ? { policy: delivererPolicy } : {}),
    });
    const webDistDir = path.resolve(options.webDistDir ?? path.join(process.cwd(), "web", "dist"));
    const sessionToken = randomBytes(32).toString("base64url");
    const cookieName = "soloforge_session";
    let actualPort = requestedPort;
    const startedAt = Date.now();
    const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const rawHost = req.headers.host ?? "";
        const allowedHostPattern = new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${String(actualPort)}$`);
        if (!allowedHostPattern.test(rawHost)) throw new WorkbenchError(403, "invalid_host", "拒绝非本机 Host 请求。");
        const url = new URL(req.url ?? "/", `http://${rawHost}`);
        const method = req.method ?? "GET";
        if (url.pathname === "/api/health" && method === "GET") {
          sendJson(res, 200, { status: "ok", service: "soloforge-workbench", version: "0.1.0", uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000), loopbackOnly: true });
          return;
        }
        if (url.pathname === "/api/session/bootstrap" && method === "GET") {
          sendJson(res, 200, { status: "ready", loopbackOnly: true }, { "Set-Cookie": `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
          return;
        }
        if (url.pathname.startsWith("/api/")) {
          if (method !== "GET" && method !== "HEAD") {
            const origin = req.headers.origin;
            if (origin !== `http://${rawHost}` || (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin")) {
              throw new WorkbenchError(403, "invalid_origin", "写请求来源校验失败。");
            }
          }
          const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((item) => item.trim().split("=", 2)).filter((pair) => pair.length === 2));
          if (cookies[cookieName] !== sessionToken) throw new WorkbenchError(401, "session_required", "缺少有效的本机工作台会话，请刷新页面。");
          if (url.pathname === "/api/session" && method === "GET") {
            sendJson(res, 200, { status: "authenticated", loopbackOnly: true });
            return;
          }
          if (url.pathname === "/api/workbench/capabilities" && method === "GET") {
            sendJson(res, 200, { capabilities: taskService.getCapabilities() });
            return;
          }
          if (url.pathname === "/api/projects" && method === "GET") {
            sendJson(res, 200, { projects: service.list(), currentProjectId: store.getCurrentId() });
            return;
          }
          if (url.pathname === "/api/projects" && method === "POST") {
            const body = await readJsonBody(req);
            const project = await service.create(body);
            sendJson(res, 201, { project, currentProjectId: store.getCurrentId() });
            return;
          }
          if (url.pathname === "/api/projects/inspect" && method === "POST") {
            const body = await readJsonBody(req);
            const inspected = await service.inspect(cleanString(body["path"], "path", 4096));
            sendJson(res, 200, { inspection: inspected });
            return;
          }
          if (url.pathname === "/api/projects/current" && method === "GET") {
            sendJson(res, 200, { project: service.current() });
            return;
          }
          if (url.pathname === "/api/configuration" && method === "GET") {
            sendJson(res, 200, roleConfigService.bundle());
            return;
          }
          if (url.pathname === "/api/configuration/connections" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 201, { connection: roleConfigService.createConnection(body) });
            return;
          }
          const connectionMatch = /^\/api\/configuration\/connections\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
          if (connectionMatch !== null) {
            const id = connectionMatch[1]!;
            if (method === "GET") { sendJson(res, 200, { connection: roleConfigService.getConnection(id) }); return; }
            if (method === "PATCH") {
              const body = await readJsonBody(req);
              sendJson(res, 200, roleConfigService.updateConnection(id, body));
              return;
            }
            if (method === "DELETE") {
              roleConfigService.deleteConnection(id, parseVersionQuery(url));
              sendJson(res, 200, { removed: true });
              return;
            }
          }
          if (url.pathname === "/api/configuration/templates" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 201, { template: roleConfigService.createTemplate(body) });
            return;
          }
          const templateRoleMatch = /^\/api\/configuration\/templates\/([a-zA-Z0-9-]+)\/roles\/([a-z]+)$/.exec(url.pathname);
          if (templateRoleMatch !== null && method === "PATCH") {
            const body = await readJsonBody(req);
            sendJson(res, 200, { template: roleConfigService.updateTemplateRole(templateRoleMatch[1]!, templateRoleMatch[2]!, body) });
            return;
          }
          const templateMatch = /^\/api\/configuration\/templates\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
          if (templateMatch !== null) {
            const id = templateMatch[1]!;
            if (method === "GET") { sendJson(res, 200, { template: roleConfigService.getTemplate(id) }); return; }
            if (method === "PATCH") {
              const body = await readJsonBody(req);
              sendJson(res, 200, { template: roleConfigService.updateTemplate(id, body) });
              return;
            }
            if (method === "DELETE") {
              roleConfigService.deleteTemplate(id, parseVersionQuery(url));
              sendJson(res, 200, { removed: true });
              return;
            }
          }
          if (url.pathname === "/api/configuration/resolve" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 200, { resolution: roleConfigService.resolve(body) });
            return;
          }
          if (url.pathname === "/api/configuration/snapshots" && method === "GET") {
            sendJson(res, 200, roleConfigService.listSnapshotsDetailed());
            return;
          }
          if (url.pathname === "/api/configuration/snapshots" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 201, { snapshot: roleConfigService.freezeSnapshot(body) });
            return;
          }
          if (url.pathname === "/api/tasks/preview" && method === "POST") {
            const body = await readJsonBody(req);
            sendJson(res, 200, { preview: await taskService.preview(body) });
            return;
          }
          if (url.pathname === "/api/tasks" && method === "GET") {
            const idempotencyKey = url.searchParams.get("idempotencyKey");
            rejectDisallowedQueryParams(url, new Set(idempotencyKey === null ? ["limit", "cursor"] : ["idempotencyKey"]));
            for (const key of url.searchParams.keys()) {
              if (url.searchParams.getAll(key).length !== 1) throw new WorkbenchTaskError(400, "validation_error", "不允许重复参数。");
            }
            if (idempotencyKey !== null) {
              const task = taskService.findByIdempotencyKey(idempotencyKey);
              if (task === null) throw new WorkbenchTaskError(404, "task_not_found", "未找到该幂等键对应的任务。");
              sendJson(res, 200, { task });
              return;
            }
            const limit = url.searchParams.get("limit");
            if (limit !== null && !/^[1-9][0-9]?$/.test(limit)) throw new WorkbenchTaskError(400, "validation_error", "无效的分页大小。");
            sendJson(res, 200, taskService.listPage(limit === null ? undefined : Number(limit), url.searchParams.get("cursor") ?? undefined));
            return;
          }
          if (url.pathname === "/api/tasks" && method === "POST") {
            const header = req.headers["idempotency-key"];
            if (typeof header !== "string") {
              throw new WorkbenchTaskError(400, "idempotency_key_required", "创建任务必须提供 Idempotency-Key 请求头。");
            }
            const body = await readJsonBody(req);
            const result = await taskService.create(body, header);
            sendJson(res, result.created ? 201 : 200, result);
            return;
          }
          const taskReviewMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/review$/.exec(url.pathname);
          if (taskReviewMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "任务审阅接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set());
            sendJson(res, 200, { review: reviewService.getReview(taskReviewMatch[1]!) });
            return;
          }
          const taskCandidateDiffMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/candidates\/([A-Za-z0-9._-]+)\/diff$/.exec(url.pathname);
          if (taskCandidateDiffMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "候选代码差异接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set(["file", "requirementVersion"]));
            const file = url.searchParams.get("file");
            const requirementVersion = parseOptionalPositiveIntQuery(url, "requirementVersion");
            sendJson(res, 200, {
              diff: reviewService.getCandidateDiff(taskCandidateDiffMatch[1]!, taskCandidateDiffMatch[2]!, { file, requirementVersion }),
            });
            return;
          }
          const taskEvidenceMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/evidences\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
          if (taskEvidenceMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "任务证据接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set(["candidateId", "requirementVersion", "verificationPlanVersion"]));
            const candidateId = url.searchParams.get("candidateId");
            const requirementVersion = parseOptionalPositiveIntQuery(url, "requirementVersion");
            const verificationPlanVersion = url.searchParams.get("verificationPlanVersion");
            sendJson(res, 200, {
              evidence: reviewService.getEvidence(taskEvidenceMatch[1]!, taskEvidenceMatch[2]!, {
                candidateId,
                requirementVersion,
                verificationPlanVersion,
              }),
            });
            return;
          }
          const taskRecoveryMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/recovery$/.exec(url.pathname);
          if (taskRecoveryMatch !== null) {
            if (method !== "GET") throw new WorkbenchError(405, "method_not_allowed", "任务恢复检查接口只支持只读 GET。");
            rejectDisallowedQueryParams(url, new Set());
            sendJson(res, 200, taskService.inspectRecovery(taskRecoveryMatch[1]!));
            return;
          }
          const taskDecisionConfirmDeliveryMatch =
            /^\/api\/tasks\/([A-Za-z0-9._-]+)\/decisions\/([A-Za-z0-9._-]+)\/notification\/confirm-delivery$/.exec(
              url.pathname,
            );
          if (taskDecisionConfirmDeliveryMatch !== null) {
            if (method !== "POST") {
              throw new WorkbenchError(405, "method_not_allowed", "飞书送达确认接口只支持 POST。");
            }
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const allowedKeys = new Set(["expectedReceiptDigest", "verifiedBy", "note"]);
            for (const key of Object.keys(body)) {
              if (!allowedKeys.has(key)) {
                throw new WorkbenchError(
                  400,
                  "validation_error",
                  `确认飞书送达不支持字段 ${key}；该接口仅登记送达确认，禁止远程审批或修改本地裁决。`,
                );
              }
            }
            const expectedReceiptDigest = body["expectedReceiptDigest"];
            const verifiedBy = body["verifiedBy"];
            const rawNote = body["note"];
            if (typeof expectedReceiptDigest !== "string" || expectedReceiptDigest.trim().length === 0) {
              throw new WorkbenchError(400, "validation_error", "expectedReceiptDigest 必须为非空字符串。");
            }
            if (typeof verifiedBy !== "string" || verifiedBy.trim().length === 0) {
              throw new WorkbenchError(400, "validation_error", "verifiedBy 必须为非空字符串。");
            }
            if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") {
              throw new WorkbenchError(400, "validation_error", "note 必须为字符串或 null。");
            }
            const taskId = taskDecisionConfirmDeliveryMatch[1]!;
            const decisionId = taskDecisionConfirmDeliveryMatch[2]!;
            const taskRecord = stateStore.getTask(taskId);
            if (taskRecord === null) {
              throw new WorkbenchTaskError(404, "task_not_found", "未找到对应任务。");
            }
            const decisionRecord = stateStore.getV02CDecision(decisionId);
            if (decisionRecord === null || decisionRecord.taskId !== taskId) {
              throw new WorkbenchTaskError(404, "decision_not_found", "未找到该任务下对应的人工裁决。");
            }
            const notifRecord = getDecisionNotificationByDecision(stateStore, decisionId);
            if (notifRecord === null) {
              throw new FeishuConfigError(404, "notification_not_found", "未找到该裁决关联的飞书通知记录。");
            }
            const confirmResult = confirmFeishuNotificationRealDelivery(stateStore, {
              notificationId: notifRecord.notificationId,
              taskId,
              decisionId,
              expectedReceiptDigest: expectedReceiptDigest.trim(),
              verifiedBy: verifiedBy.trim(),
              ...(typeof rawNote === "string" ? { note: rawNote } : {}),
              ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
            });
            const refreshedDecision = stateStore.getV02CDecision(decisionId) ?? decisionRecord;
            const summary = projectDecisionNotificationSummary(stateStore, taskId, refreshedDecision);
            const responsePayload: FeishuConfirmDeliveryResponse<WorkbenchTaskView> = {
              task: taskService.get(taskId),
              confirmed: true,
              idempotent: confirmResult.idempotent,
              taskId,
              decisionId,
              notificationId: confirmResult.notification.notificationId,
              decisionStatus: refreshedDecision.status,
              remoteApprovalAllowed: false,
              auditEventSeq: confirmResult.auditEventSeq,
              notification: summary,
              note: "已登记飞书消息真实送达人工确认；本地人工裁决状态未变更，外部通知不具备远程审批能力。",
            };
            sendJson(res, 200, responsePayload);
            return;
          }
          const taskDecisionMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/decisions\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
          if (taskDecisionMatch !== null) {
            if (method !== "POST") throw new WorkbenchError(405, "method_not_allowed", "人工裁决提交接口只支持 POST。");
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const decision = await taskService.decide(taskDecisionMatch[1]!, taskDecisionMatch[2]!, body);
            sendJson(res, 200, { decision, task: decision.task });
            return;
          }
          const taskCancelMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/cancel$/.exec(url.pathname);
          if (taskCancelMatch !== null) {
            if (method !== "POST") throw new WorkbenchError(405, "method_not_allowed", "任务取消接口只支持 POST。");
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const cancellation = await taskService.cancel(taskCancelMatch[1]!, body);
            sendJson(res, 200, { cancellation, task: cancellation.task });
            return;
          }
          const taskResumeMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/resume$/.exec(url.pathname);
          if (taskResumeMatch !== null) {
            if (method !== "POST") throw new WorkbenchError(405, "method_not_allowed", "任务安全恢复接口只支持 POST。");
            rejectDisallowedQueryParams(url, new Set());
            const body = await readJsonBody(req);
            const recovery = await taskService.resume(taskResumeMatch[1]!, body);
            sendJson(res, 200, { recovery, task: recovery.task });
            return;
          }
          const taskDeliveryMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)\/delivery(?:\/(preview|execute|reconcile|retry-push))?$/.exec(url.pathname);
          if (taskDeliveryMatch !== null) {
            const deliveryTaskId = taskDeliveryMatch[1]!;
            const action = taskDeliveryMatch[2];
            rejectDisallowedQueryParams(url, new Set());
            if (action === undefined && method === "GET") {
              const delivery = await deliverer.preview(deliveryTaskId);
              sendJson(res, 200, { delivery });
              return;
            }
            if (action === "preview" && method === "POST") {
              const body = await readJsonBody(req);
              const delivery = await deliverer.preview(deliveryTaskId, parseDeliveryPreviewBody(body));
              sendJson(res, 200, { delivery });
              return;
            }
            if (action === "execute" && method === "POST") {
              const body = await readJsonBody(req);
              const rawIdem = req.headers["idempotency-key"];
              const idempotencyKey = Array.isArray(rawIdem) ? rawIdem[0] : rawIdem;
              const result = await deliverer.execute(deliveryTaskId, idempotencyKey, parseDeliveryExecuteBody(body));
              sendJson(res, 200, result);
              return;
            }
            if (action === "reconcile" && method === "POST") {
              const body = await readJsonBody(req);
              assertAllowedBodyKeys(body, new Set());
              const result = await deliverer.reconcile(deliveryTaskId);
              sendJson(res, 200, result);
              return;
            }
            if (action === "retry-push" && method === "POST") {
              const body = await readJsonBody(req);
              const rawIdem = req.headers["idempotency-key"];
              const idempotencyKey = Array.isArray(rawIdem) ? rawIdem[0] : rawIdem;
              const result = await deliverer.retryPush(deliveryTaskId, idempotencyKey, parseDeliveryRetryPushBody(body));
              sendJson(res, 200, result);
              return;
            }
            throw new WorkbenchError(405, "method_not_allowed", "任务交付接口不支持当前 HTTP 方法。");
          }
          const taskMatch = /^\/api\/tasks\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
          if (taskMatch !== null && method === "GET") {
            sendJson(res, 200, { task: taskService.get(taskMatch[1]!) });
            return;
          }
          const snapshotMatch = /^\/api\/configuration\/snapshots\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
          if (snapshotMatch !== null && method === "GET") {
            sendJson(res, 200, { snapshot: roleConfigService.getSnapshot(snapshotMatch[1]!) });
            return;
          }
          const projectFeishuMatch = /^\/api\/projects\/([a-zA-Z0-9-]+)\/feishu-notification(?:\/(preflight|revoke))?$/.exec(url.pathname);
          if (projectFeishuMatch !== null) {
            const projectId = projectFeishuMatch[1]!;
            const action = projectFeishuMatch[2];
            rejectDisallowedQueryParams(url, new Set());
            if (action === undefined && method === "GET") {
              sendJson(res, 200, feishuConfigService.getProjectConfig(projectId));
              return;
            }
            if (action === undefined && (method === "PUT" || method === "PATCH")) {
              const body = await readJsonBody(req);
              sendJson(res, 200, feishuConfigService.saveProjectConfig(projectId, body));
              return;
            }
            if (action === "preflight" && method === "POST") {
              const body = await readJsonBody(req);
              sendJson(res, 200, feishuConfigService.preflightProject(projectId, body));
              return;
            }
            if (action === "revoke" && method === "POST") {
              const body = await readJsonBody(req);
              sendJson(res, 200, feishuConfigService.revokeProjectConfig(projectId, body));
              return;
            }
            throw new WorkbenchError(405, "method_not_allowed", "飞书通知配置接口不支持当前 HTTP 方法。");
          }
          const projectRoleConfigMatch = /^\/api\/projects\/([a-zA-Z0-9-]+)\/role-config$/.exec(url.pathname);
          if (projectRoleConfigMatch !== null) {
            const projectId = projectRoleConfigMatch[1]!;
            if (method === "GET") { sendJson(res, 200, { binding: roleConfigService.getProjectBinding(projectId) }); return; }
            if (method === "PUT" || method === "PATCH") {
              const body = await readJsonBody(req);
              sendJson(res, 200, { binding: roleConfigService.saveProjectBinding(projectId, body) });
              return;
            }
          }
          const match = /^\/api\/projects\/([a-zA-Z0-9-]+)(?:\/(select|refresh))?$/.exec(url.pathname);
          if (match !== null) {
            const id = match[1]!;
            const action = match[2];
            if (method === "GET" && action === undefined) { sendJson(res, 200, { project: service.get(id) }); return; }
            if (method === "PATCH" && action === undefined) {
              const body = await readJsonBody(req);
              sendJson(res, 200, { project: service.update(id, body) });
              return;
            }
            if (method === "DELETE" && action === undefined) {
              const expectedConfigVersion = parseVersionQuery(url);
              service.remove(id, expectedConfigVersion);
              sendJson(res, 200, { removed: true, currentProjectId: store.getCurrentId() });
              return;
            }
            if (method === "POST" && action === "select") {
              const project = service.select(id);
              sendJson(res, 200, { project, currentProjectId: id });
              return;
            }
            if (method === "POST" && action === "refresh") {
              const project = await service.refresh(id);
              sendJson(res, 200, { project });
              return;
            }
          }
          throw new WorkbenchError(404, "not_found", "API 路径不存在。");
        }
        if (method !== "GET" && method !== "HEAD") throw new WorkbenchError(405, "method_not_allowed", "静态资源只支持 GET。");
        if (url.pathname === "/favicon.ico") {
          res.writeHead(204, {
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
          return;
        }
        let decoded: string;
        try { decoded = url.pathname === "/" ? "" : decodeURIComponent(url.pathname.slice(1)); } catch {
          throw new WorkbenchError(400, "invalid_path", "非法静态资源路径。");
        }
        if (decoded.includes("..") || decoded.includes("\\") || decoded.startsWith("/") || decoded.includes("\0")) {
          throw new WorkbenchError(400, "invalid_path", "非法静态资源路径。");
        }
        const asset = await resolveStaticAsset(webDistDir, decoded);
        const headers: Record<string, string | string[]> = {
          "Content-Type": MIME[path.extname(asset.rel)] ?? "application/octet-stream",
          "Cache-Control": asset.rel === "index.html" ? "no-store" : "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        };
        if (asset.rel === "index.html" || url.pathname === "/") {
          headers["Set-Cookie"] = `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`;
        }
        res.writeHead(200, { ...headers, "Content-Length": asset.bytes.length });
        res.end(method === "HEAD" ? undefined : asset.bytes);
      } catch (error: unknown) {
        if (res.headersSent) { res.destroy(); return; }
        if (error instanceof WorkbenchError || error instanceof RoleConfigError || error instanceof WorkbenchTaskError || error instanceof FeishuConfigError) {
          sendJson(res, error.statusCode, { error: { code: error.code, message: redactText(error.message), ...(error.details !== undefined ? { details: error.details } : {}) } });
        } else if (error instanceof GitDeliveryError) {
          sendJson(res, error.status, { error: { code: error.code, message: redactText(error.message), ...(error.details !== undefined ? { details: error.details } : {}) } });
        } else {
          const safe = sanitizeThrownError(error);
          sendJson(res, 500, { error: { code: "internal_error", message: "服务暂时不可用，请检查本地配置。" } });
          if (!options.quiet) process.stderr.write(`[workbench] ${redactText(safe.message)}\n`);
        }
      }
    })();
  });
    serverToClose = server;
    await new Promise<void>((resolve, reject) => {
      const onListenError = (error: NodeJS.ErrnoException): void => {
        reject(
          error.code === "EADDRINUSE"
            ? new WorkbenchError(409, "port_in_use", `端口 ${String(requestedPort)} 已被占用，请使用 --port 指定其他端口。`)
            : error,
        );
      };
      server.once("error", onListenError);
      server.listen(requestedPort, host, () => {
        server.off("error", onListenError);
        const address = server.address();
        if (address !== null && typeof address !== "string") actualPort = address.port;
        listening = true;
        resolve();
      });
    });

    const startupReconciliation = taskService.reconcileOnStartup();
    const notificationStartupRecovery = recoverInterruptedDecisionNotifications(stateStore, {
      channels: notificationWorker.channels,
      ...(notificationOptions?.now !== undefined ? { now: notificationOptions.now } : {}),
    });
    notificationOptions?.beforeWorkerStart?.();
    notificationWorker.start();

    const displayHost = host === "::1" ? "[::1]" : host;
    const url = `http://${displayHost}:${String(actualPort)}`;
    if (!options.quiet) process.stdout.write(`SoloForge workbench listening on ${url} (loopback only)\n`);

    const notificationsHandle: WorkbenchNotificationHandle = {
      workerId: notificationWorker.workerId,
      channels: notificationWorker.channels,
      adapter: notificationAdapter,
      worker: notificationWorker,
      startupRecovery: notificationStartupRecovery,
      get isRunning(): boolean {
        return notificationWorker.isRunning;
      },
      get hasPendingTimer(): boolean {
        return notificationWorker.hasPendingTimer;
      },
      get isIdleWaiting(): boolean {
        return notificationWorker.isIdleWaiting;
      },
      wake: (): void => {
        if (!closing) {
          notificationWorker.wake();
        }
      },
    };

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise !== null) {
        return closePromise;
      }
      closing = true;
      closePromise = (async () => {
        const stopWorkerPromise = stopNotifications(notificationWorker);
        try {
          const results = await Promise.allSettled([
            stopWorkerPromise,
            closeHttpServerGracefully(server).finally(() => taskService.close()),
          ]);
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
          }
        } finally {
          closeSafely(() => stateStore.close());
          closeSafely(() => roleConfigStore.close());
          closeSafely(() => store.close());
        }
      })();
      return closePromise;
    };

    return {
      server,
      host,
      port: actualPort,
      url,
      store,
      tasks: taskService,
      delivery: deliverer,
      feishuConfig: feishuConfigService,
      startupReconciliation,
      notificationStartupRecovery,
      notifications: notificationsHandle,
      close,
    };
  } catch (error: unknown) {
    closing = true;
    if (notificationWorkerToClose !== null && (notificationWorkerToClose.isRunning || notificationWorkerToClose.hasInFlightCycle)) {
      try {
        await stopNotifications(notificationWorkerToClose);
      } catch {
        // Best-effort worker drain during startup failure cleanup.
      }
    }
    if (listening && serverToClose !== null) {
      try {
        await closeHttpServerGracefully(serverToClose);
      } catch {
        // Best-effort HTTP close during startup failure cleanup.
      }
    }
    if (taskServiceToClose !== null) {
      try {
        await taskServiceToClose.close();
      } catch {
        // Best-effort task service close during startup failure cleanup.
      }
    }
    closeSafely(() => stateStoreToClose?.close());
    closeSafely(() => roleConfigStoreToClose?.close());
    closeSafely(() => storeToClose?.close());
    throw error;
  }
}

export type ParsedWorkbenchCliArgs =
  | { readonly help: true }
  | { readonly help: false; readonly serverOptions: ServerOptions };

/**
 * Parses `soloforge workbench` CLI arguments.
 * Feishu real external delivery is strictly disabled by default and requires
 * `--feishu-mode authorized_real --authorize-real-feishu` together with a full
 * scoped authorization tuple (project, binding, version, chat, recipient).
 */
export function parseWorkbenchCliArgs(
  argv: readonly string[],
  now: () => number = () => Date.now(),
): ParsedWorkbenchCliArgs {
  let port = 4317;
  let dbPath: string | undefined;
  let webDistDir: string | undefined;
  let feishuMode: FeishuTransportMode = "disabled";
  let feishuModeExplicit = false;
  let feishuApiBase: string | undefined;
  let authorizeRealFeishu = false;
  let authProjectId: string | undefined;
  let authBindingId: string | undefined;
  let authBindingVersion: number | undefined;
  let authChatId: string | undefined;
  let authRecipientType: string | undefined;
  let authRecipientId: string | undefined;
  let authBindingDigest: string | undefined;
  let authBy: string | undefined;
  let authAt: string | undefined;
  let deliveryMode: DeliveryPolicyMode = "disabled";
  let deliveryModeExplicit = false;
  let deliveryRemoteName: string | undefined;
  const deliveryFingerprints: string[] = [];
  let deliveryHttpsTokenEnv: string | undefined;
  let deliveryHttpsUsername: string | undefined;
  let deliverySshKeyEnv: string | undefined;
  let deliverySshKnownHosts: string | undefined;
  let authorizeSupervisedDelivery = false;
  let bareRoot: string | undefined;
  let allowRealExecution = false;
  const profilePaths = new Map<string, string>();
  const supervisedProjects: string[] = [];
  const scriptProjectIds: string[] = [];
  const outboundProjectIds: string[] = [];
  let supervisedAuthBy: string | undefined;
  let supervisedAuthAt: string | undefined;

  const readRequiredValue = (flag: string, next: string | undefined): string => {
    if (next === undefined || next.trim().length === 0 || next.startsWith("--")) {
      throw new Error(`Missing ${flag} value.`);
    }
    return next.trim();
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = argv[i + 1];
    if (token === "--help" || token === "-h") {
      return { help: true };
    }
    if (token === "--port") {
      const value = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error("Invalid --port value.");
      }
      port = value;
      i += 1;
    } else if (token === "--db") {
      dbPath = readRequiredValue("--db", next);
      i += 1;
    } else if (token === "--web-dist") {
      webDistDir = readRequiredValue("--web-dist", next);
      i += 1;
    } else if (token === "--feishu-mode") {
      const rawMode = readRequiredValue("--feishu-mode", next);
      feishuMode = assertValidFeishuTransportMode(rawMode);
      feishuModeExplicit = true;
      i += 1;
    } else if (token === "--feishu-api-base") {
      feishuApiBase = readRequiredValue("--feishu-api-base", next);
      i += 1;
    } else if (token === "--authorize-real-feishu") {
      authorizeRealFeishu = true;
    } else if (token === "--feishu-auth-project") {
      authProjectId = readRequiredValue("--feishu-auth-project", next);
      i += 1;
    } else if (token === "--feishu-auth-binding") {
      authBindingId = readRequiredValue("--feishu-auth-binding", next);
      i += 1;
    } else if (token === "--feishu-auth-version") {
      const rawVersion = readRequiredValue("--feishu-auth-version", next);
      if (!/^[1-9][0-9]*$/.test(rawVersion)) {
        throw new Error("Invalid --feishu-auth-version value (must be positive integer).");
      }
      authBindingVersion = Number.parseInt(rawVersion, 10);
      i += 1;
    } else if (token === "--feishu-auth-chat") {
      authChatId = readRequiredValue("--feishu-auth-chat", next);
      i += 1;
    } else if (token === "--feishu-auth-recipient-type") {
      authRecipientType = readRequiredValue("--feishu-auth-recipient-type", next);
      i += 1;
    } else if (token === "--feishu-auth-recipient") {
      authRecipientId = readRequiredValue("--feishu-auth-recipient", next);
      i += 1;
    } else if (token === "--feishu-auth-digest") {
      authBindingDigest = readRequiredValue("--feishu-auth-digest", next);
      i += 1;
    } else if (token === "--feishu-auth-by") {
      authBy = readRequiredValue("--feishu-auth-by", next);
      i += 1;
    } else if (token === "--feishu-auth-at") {
      authAt = readRequiredValue("--feishu-auth-at", next);
      i += 1;
    } else if (token === "--delivery-mode") {
      const rawMode = readRequiredValue("--delivery-mode", next);
      if (rawMode !== "disabled" && rawMode !== "local_bare_test_remote" && rawMode !== "authorized_remote") {
        throw new Error("Invalid --delivery-mode value (must be disabled, local_bare_test_remote, or authorized_remote).");
      }
      deliveryMode = rawMode;
      deliveryModeExplicit = true;
      i += 1;
    } else if (token === "--delivery-bare-root") {
      bareRoot = readRequiredValue(token, next);
      i += 1;
    } else if (token === "--allow-real-execution") {
      allowRealExecution = true;
    } else if (token === "--designer-config" || token === "--developer-config" ||
               token === "--tester-config" || token === "--reviewer-config") {
      if (profilePaths.has(token)) throw new Error("Duplicate " + token);
      profilePaths.set(token, readRequiredValue(token, next));
      i += 1;
    } else if (token === "--delivery-remote") {
      deliveryRemoteName = readRequiredValue("--delivery-remote", next);
      i += 1;
    } else if (token === "--delivery-remote-fingerprint") {
      deliveryFingerprints.push(readRequiredValue("--delivery-remote-fingerprint", next));
      i += 1;
    } else if (token === "--delivery-https-token-env") {
      deliveryHttpsTokenEnv = readRequiredValue("--delivery-https-token-env", next);
      i += 1;
    } else if (token === "--delivery-https-username") {
      deliveryHttpsUsername = readRequiredValue("--delivery-https-username", next);
      i += 1;
    } else if (token === "--delivery-ssh-key-env") {
      deliverySshKeyEnv = readRequiredValue("--delivery-ssh-key-env", next);
      i += 1;
    } else if (token === "--delivery-ssh-known-hosts") {
      deliverySshKnownHosts = readRequiredValue("--delivery-ssh-known-hosts", next);
      i += 1;
    } else if (token === "--authorize-supervised-delivery") {
      authorizeSupervisedDelivery = true;
    } else if (token === "--allow-project-scripts" || token === "--allow-project-outbound") {
      (token === "--allow-project-scripts" ? scriptProjectIds : outboundProjectIds).push(readRequiredValue(token, next));
      i += 1;
    } else if (token === "--supervised-project") {
      supervisedProjects.push(readRequiredValue("--supervised-project", next));
      i += 1;
    } else if (token === "--supervised-auth-by") {
      supervisedAuthBy = readRequiredValue("--supervised-auth-by", next);
      i += 1;
    } else if (token === "--supervised-auth-at") {
      supervisedAuthAt = readRequiredValue("--supervised-auth-at", next);
      i += 1;
    } else {
      throw new Error(`Unknown workbench option: ${String(token)}`);
    }
  }

  const hasAnyDeliveryScopeFlag =
    deliveryRemoteName !== undefined ||
    deliveryFingerprints.length > 0 ||
    deliveryHttpsTokenEnv !== undefined ||
    deliveryHttpsUsername !== undefined ||
    deliverySshKeyEnv !== undefined ||
    deliverySshKnownHosts !== undefined;
  const hasAnySupervisedScopeFlag =
    scriptProjectIds.length > 0 || outboundProjectIds.length > 0 || allowRealExecution || profilePaths.size > 0 || supervisedProjects.length > 0 || supervisedAuthBy !== undefined || supervisedAuthAt !== undefined;

  if (bareRoot !== undefined) {
    if (deliveryMode !== "local_bare_test_remote") throw new Error("--delivery-bare-root requires local_bare_test_remote.");
    bareRoot = realpathSync(bareRoot);
    if (!supervisedBareRootDigest(bareRoot)) {
      throw new Error("--delivery-bare-root must be a dedicated subdirectory of the system temporary directory.");
    }
  }
  let deliveryOptions: GitDelivererPolicyOptions | undefined;
  if (deliveryMode === "disabled") {
    if (hasAnyDeliveryScopeFlag) {
      throw new Error("Delivery remote/fingerprint/credential flags cannot be combined with --delivery-mode disabled.");
    }
    if (deliveryModeExplicit) {
      deliveryOptions = { mode: "disabled" };
    }
  } else {
    if (deliveryHttpsTokenEnv !== undefined && deliverySshKeyEnv !== undefined) {
      throw new Error("Cannot combine --delivery-https-token-env with --delivery-ssh-key-env.");
    }
    if (deliveryHttpsUsername !== undefined && deliveryHttpsTokenEnv === undefined) {
      throw new Error("--delivery-https-username requires --delivery-https-token-env.");
    }
    if (deliverySshKnownHosts !== undefined && deliverySshKeyEnv === undefined) {
      throw new Error("--delivery-ssh-known-hosts requires --delivery-ssh-key-env.");
    }
    let allowedRemoteFingerprints: readonly string[] | undefined;
    if (deliveryMode === "authorized_remote" || deliveryFingerprints.length > 0) {
      const fpCheck = validateAllowedRemoteFingerprints(deliveryFingerprints);
      if (!fpCheck.ok) {
        throw new Error(fpCheck.error ?? "Invalid --delivery-remote-fingerprint allowlist.");
      }
      allowedRemoteFingerprints = fpCheck.fingerprints;
    }
    let credential: DeliveryCredentialRef | undefined;
    if (deliveryHttpsTokenEnv !== undefined) {
      credential = {
        mode: "https_token_env",
        envVarName: deliveryHttpsTokenEnv,
        ...(deliveryHttpsUsername !== undefined ? { username: deliveryHttpsUsername } : {}),
      };
    } else if (deliverySshKeyEnv !== undefined) {
      credential = {
        mode: "ssh_key_env",
        envVarName: deliverySshKeyEnv,
        ...(deliverySshKnownHosts !== undefined ? { sshKnownHostsEnvVar: deliverySshKnownHosts } : {}),
      };
    }
    if (credential !== undefined) {
      const credCheck = validateDeliveryCredentialRef(credential);
      if (!credCheck.ok && credCheck.status.configured) {
        throw new Error(credCheck.status.diagnostic ?? "Invalid delivery credential configuration.");
      }
      // Reject malformed env var names or plaintext secrets even when the env var is not currently set.
      if (
        !credCheck.ok &&
        (credCheck.status.diagnostic?.includes("明文") ||
          credCheck.status.diagnostic?.includes("格式") ||
          credCheck.status.diagnostic?.includes("非法"))
      ) {
        throw new Error(credCheck.status.diagnostic);
      }
    }
    deliveryOptions = {
      mode: deliveryMode,
      ...(bareRoot !== undefined ? { allowedBareRemoteRoot: bareRoot } : {}),
      ...(deliveryRemoteName !== undefined ? { defaultRemoteName: deliveryRemoteName } : {}),
      ...(allowedRemoteFingerprints !== undefined ? { allowedRemoteFingerprints } : {}),
      ...(credential !== undefined ? { credential } : {}),
    };
  }

  let supervisedDeliveryOptions: SupervisedDeliveryHostOptions | undefined;
  if (!authorizeSupervisedDelivery) {
    if (hasAnySupervisedScopeFlag) {
      throw new Error("--supervised-* flags require --authorize-supervised-delivery.");
    }
  } else {
    if (deliveryMode === "disabled") {
      throw new Error("--authorize-supervised-delivery requires --delivery-mode local_bare_test_remote or authorized_remote.");
    }
    const candidateHostAuth: SupervisedDeliveryHostOptions = {
      enabled: true,
      allowedProjectIds: supervisedProjects, scriptProjectIds, outboundProjectIds,
      authorizedBy: supervisedAuthBy ?? "local_cli_operator",
      authorizedAt: supervisedAuthAt ?? new Date(now()).toISOString(),
    };
    const authCheck = evaluateSupervisedHostAuthorization(candidateHostAuth, null);
    if (!authCheck.authorized) {
      throw new Error(authCheck.reason ?? "Invalid --authorize-supervised-delivery scope.");
    }
    if (!allowRealExecution || profilePaths.size !== 4) {
      throw new Error("Supervised execution requires --allow-real-execution and --designer-config, --tester-config, --developer-config, --reviewer-config.");
    }
    if (supervisedProjects.some(id => !scriptProjectIds.includes(id) || !outboundProjectIds.includes(id)) ||
        [...scriptProjectIds, ...outboundProjectIds].some(id => !supervisedProjects.includes(id))) {
      throw new Error("Each supervised CLI project requires --allow-project-scripts <id> and --allow-project-outbound <id> for that project only.");
    }
    const loadRole = (role: "designer" | "tester" | "developer" | "reviewer") => {
      const name = profilePaths.get("--" + role + "-config");
      if (!name) throw new Error("Missing supervised role: " + role);
      const profile = parseExecutionProfileJson(readFileSync(name, "utf8"), name);
      if (profile.role !== role || profile.tool.kind === "mock" ||
          !profile.policy.allowRealExecution || !profile.policy.allowSendRepoContent) {
        throw new Error("Invalid or unauthorized supervised role: " + role);
      }
      return profile;
    };
    const profiles = {
      designer: loadRole("designer"), tester: loadRole("tester"),
      developer: loadRole("developer"), reviewer: loadRole("reviewer"),
    };
    supervisedDeliveryOptions = {
      ...candidateHostAuth, execution: { kind: "real_cli", external: { profiles, authorized: true } },
    };
  }

  if (deliveryMode === "local_bare_test_remote" && !bareRoot) {
    throw new Error("local_bare_test_remote requires --delivery-bare-root.");
  }
  const hasAnyAuthScopeFlag =
    authProjectId !== undefined ||
    authBindingId !== undefined ||
    authBindingVersion !== undefined ||
    authChatId !== undefined ||
    authRecipientType !== undefined ||
    authRecipientId !== undefined ||
    authBindingDigest !== undefined ||
    authBy !== undefined ||
    authAt !== undefined;

  const baseOptions: ServerOptions = {
    host: "127.0.0.1",
    port,
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(webDistDir !== undefined ? { webDistDir } : {}),
    ...(deliveryOptions !== undefined ? { delivery: deliveryOptions } : {}),
    ...(supervisedDeliveryOptions !== undefined ? { supervisedDelivery: supervisedDeliveryOptions } : {}),
  };

  if (feishuMode === "disabled") {
    if (authorizeRealFeishu || hasAnyAuthScopeFlag || feishuApiBase !== undefined) {
      throw new Error(
        "Feishu real-delivery or simulator flags cannot be combined with --feishu-mode disabled.",
      );
    }
    return {
      help: false,
      serverOptions: {
        ...baseOptions,
        ...(feishuModeExplicit ? { notifications: { feishu: { transportMode: "disabled" } } } : {}),
      },
    };
  }

  if (feishuMode === "local_simulator") {
    if (authorizeRealFeishu || hasAnyAuthScopeFlag) {
      throw new Error(
        "--authorize-real-feishu and --feishu-auth-* flags are only valid with --feishu-mode authorized_real.",
      );
    }
    if (feishuApiBase === undefined) {
      throw new Error("--feishu-mode local_simulator requires --feishu-api-base <loopback-url>.");
    }
    return {
      help: false,
      serverOptions: {
        ...baseOptions,
        notifications: {
          feishu: {
            transportMode: "local_simulator",
            apiBaseUrl: feishuApiBase,
          },
        },
      },
    };
  }

  if (!authorizeRealFeishu) {
    throw new Error(
      "Real Feishu delivery is disabled by default; pass --authorize-real-feishu together with full --feishu-auth-* scope flags.",
    );
  }
  if (
    authProjectId === undefined ||
    authBindingId === undefined ||
    authBindingVersion === undefined ||
    authChatId === undefined ||
    authRecipientType === undefined ||
    authRecipientId === undefined
  ) {
    throw new Error(
      "--feishu-mode authorized_real requires --feishu-auth-project, --feishu-auth-binding, --feishu-auth-version, --feishu-auth-chat, --feishu-auth-recipient-type, and --feishu-auth-recipient.",
    );
  }
  if (authRecipientType !== "open_id" && authRecipientType !== "user_id") {
    throw new Error("--feishu-auth-recipient-type must be open_id or user_id.");
  }
  const validatedAuth = validateFeishuRealDeliveryAuthorization({
    projectId: authProjectId,
    bindingId: authBindingId,
    bindingVersion: authBindingVersion,
    targetChatId: authChatId,
    recipientIdType: authRecipientType,
    recipientId: authRecipientId,
    ...(authBindingDigest !== undefined ? { bindingDigest: authBindingDigest } : {}),
    authorizedAt: authAt ?? new Date(now()).toISOString(),
    authorizedBy: authBy ?? "local_cli_operator",
  });

  return {
    help: false,
    serverOptions: {
      ...baseOptions,
      notifications: {
        feishu: {
          transportMode: "authorized_real",
          authorizeRealDelivery: true,
          realDeliveryAuthorization: validatedAuth,
          ...(feishuApiBase !== undefined ? { apiBaseUrl: feishuApiBase } : {}),
        },
      },
    },
  };
}
