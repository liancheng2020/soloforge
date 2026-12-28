import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DeliveryPolicyMode,
  DeliveryRemoteKind,
} from "../../shared/contracts/delivery.js";
import { executeProcess } from "../processExecutor.js";
import { redactText, toRelativeEvidencePath } from "../redaction.js";
import { applyDeliveredPatchToCleanWorkspace } from "../workspaceDiff.js";
import type { GitDelivererPolicyOptions, GitDelivererTestHooks } from "./types.js";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const PROTECTED_BRANCH_EXACT = new Set([
  "main",
  "master",
  "head",
  "develop",
  "dev",
  "release",
  "production",
  "prod",
  "trunk",
  "default",
]);

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function findSoloForgeRepoRoot(): string | null {
  let current = MODULE_DIR;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(current, "package.json")) && existsSync(path.join(current, ".git"))) {
      try {
        return realpathSync(current);
      } catch {
        return path.resolve(current);
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

const SOLOFORGE_REPO_ROOT = findSoloForgeRepoRoot();
let cachedSoloForgeCommonDir: string | null | undefined;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function buildSafeGitEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
  return {
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...(extra ?? {}),
  };
}

export interface SafeGitResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly exitConfirmed: boolean;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runSafeGit(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly timeoutMs?: number;
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly maxOutputBytes?: number;
    readonly allowFileProtocol?: boolean;
  },
): Promise<SafeGitResult> {
  const prefixArgs = ["-c", `core.hooksPath=${NULL_DEVICE}`];
  if (options?.allowFileProtocol) {
    prefixArgs.push("-c", "protocol.file.allow=always");
  }
  const exec = await executeProcess({
    executable: "git",
    args: [...prefixArgs, ...args],
    cwd,
    env: buildSafeGitEnv(options?.env),
    ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    timeoutMs: options?.timeoutMs ?? 15_000,
    killGraceMs: 400,
    confirmExitTimeoutMs: 1_500,
    maxOutputBytes: options?.maxOutputBytes ?? 128 * 1024,
  });
  return {
    ok: exec.summary.exitConfirmed && !exec.summary.timedOut && exec.summary.exitCode === 0,
    exitCode: exec.summary.exitCode,
    exitConfirmed: exec.summary.exitConfirmed,
    timedOut: exec.summary.timedOut,
    stdout: exec.stdout,
    stderr: exec.stderr,
  };
}

async function getSoloForgeCommonDir(): Promise<string | null> {
  if (cachedSoloForgeCommonDir !== undefined) return cachedSoloForgeCommonDir;
  if (SOLOFORGE_REPO_ROOT === null) {
    cachedSoloForgeCommonDir = null;
    return null;
  }
  const res = await runSafeGit(SOLOFORGE_REPO_ROOT, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    timeoutMs: 5_000,
  });
  if (!res.ok) {
    cachedSoloForgeCommonDir = null;
    return null;
  }
  const raw = res.stdout.trim();
  try {
    cachedSoloForgeCommonDir = raw.length > 0 ? realpathSync(raw) : null;
  } catch {
    cachedSoloForgeCommonDir = raw.length > 0 ? path.resolve(raw) : null;
  }
  return cachedSoloForgeCommonDir;
}

function isPathWithinDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function redactRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        parsed.username = "***";
        parsed.password = "";
      }
      return redactText(parsed.toString());
    } catch {
      return redactText(trimmed.replace(/(\/\/)[^@/]+@/, "$1***@"));
    }
  }
  return redactText(trimmed);
}

function isNetworkRemoteUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^(https?|ssh|git|ftps?):\/\//i.test(trimmed)) return true;
  if (/^[A-Za-z0-9._-]+@[^:/\s]+:/.test(trimmed)) return true;
  return false;
}

function resolveLocalRemotePath(repoRoot: string, rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  if (isNetworkRemoteUrl(trimmed)) return null;
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(repoRoot, trimmed);
}

export interface InspectedRemote {
  readonly remoteName: string;
  readonly rawTarget: string | null;
  readonly remoteUrlDisplay: string | null;
  readonly remoteFingerprint: string | null;
  readonly remoteKind: DeliveryRemoteKind;
  readonly remoteAllowedByPolicy: boolean;
  readonly diagnostic: string | null;
}

export async function inspectGitRemote(
  repoRoot: string,
  remoteName: string,
  policy: GitDelivererPolicyOptions,
): Promise<InspectedRemote> {
  const mode: DeliveryPolicyMode = policy.mode ?? "disabled";
  const timeoutMs = policy.readTimeoutMs ?? 15_000;
  if (!/^[A-Za-z0-9._-]+$/.test(remoteName)) {
    return {
      remoteName,
      rawTarget: null,
      remoteUrlDisplay: null,
      remoteFingerprint: null,
      remoteKind: "unknown",
      remoteAllowedByPolicy: false,
      diagnostic: `远端名称非法：${remoteName}`,
    };
  }
  let urlRes = await runSafeGit(repoRoot, ["remote", "get-url", "--push", remoteName], { timeoutMs });
  if (!urlRes.ok) {
    urlRes = await runSafeGit(repoRoot, ["remote", "get-url", remoteName], { timeoutMs });
  }
  if (!urlRes.ok) {
    return {
      remoteName,
      rawTarget: null,
      remoteUrlDisplay: null,
      remoteFingerprint: null,
      remoteKind: "none",
      remoteAllowedByPolicy: false,
      diagnostic: `仓库未配置名为 ${remoteName} 的 Git 远端。`,
    };
  }
  const rawUrl = urlRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (rawUrl.length === 0) {
    return {
      remoteName,
      rawTarget: null,
      remoteUrlDisplay: null,
      remoteFingerprint: null,
      remoteKind: "none",
      remoteAllowedByPolicy: false,
      diagnostic: `远端 ${remoteName} URL 为空。`,
    };
  }
  const displayUrl = redactRemoteUrl(rawUrl);
  if (isNetworkRemoteUrl(rawUrl)) {
    const fingerprint = sha256Hex(`network:${displayUrl}`);
    if (mode === "disabled") {
      return {
        remoteName,
        rawTarget: rawUrl,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        diagnostic: "当前交付策略为 disabled（仅预览），禁止向远端执行推送。",
      };
    }
    if (mode === "local_bare_test_remote") {
      return {
        remoteName,
        rawTarget: rawUrl,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        diagnostic: "当前策略仅允许推送到本地临时裸仓库（local_bare_test_remote），已拦截网络远端推送。",
      };
    }
    const allowed = (policy.allowedRemoteFingerprints ?? []).includes(fingerprint);
    return {
      remoteName,
      rawTarget: rawUrl,
      remoteUrlDisplay: displayUrl,
      remoteFingerprint: fingerprint,
      remoteKind: "network",
      remoteAllowedByPolicy: allowed,
      diagnostic: allowed ? null : "该网络远端未在明确授权的 remoteFingerprint 白名单内，禁止推送。",
    };
  }

  const localPath = resolveLocalRemotePath(repoRoot, rawUrl);
  if (localPath === null || !existsSync(localPath)) {
    return {
      remoteName,
      rawTarget: rawUrl,
      remoteUrlDisplay: displayUrl,
      remoteFingerprint: null,
      remoteKind: "unknown",
      remoteAllowedByPolicy: false,
      diagnostic: `远端本地路径不存在或无法解析：${displayUrl}`,
    };
  }
  let realLocalPath: string;
  try {
    realLocalPath = realpathSync(localPath);
  } catch {
    return {
      remoteName,
      rawTarget: rawUrl,
      remoteUrlDisplay: displayUrl,
      remoteFingerprint: null,
      remoteKind: "unknown",
      remoteAllowedByPolicy: false,
      diagnostic: `无法解析远端真实路径：${displayUrl}`,
    };
  }

  const sfCommonDir = await getSoloForgeCommonDir();
  if (
    (SOLOFORGE_REPO_ROOT !== null && isPathWithinDir(SOLOFORGE_REPO_ROOT, realLocalPath)) ||
    (sfCommonDir !== null && isPathWithinDir(sfCommonDir, realLocalPath))
  ) {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: sha256Hex(`soloforge_blocked:${realLocalPath}`),
      remoteKind: "unknown",
      remoteAllowedByPolicy: false,
      diagnostic: "严禁将 SoloForge 自身仓库作为交付推送目标。",
    };
  }

  const bareCheck = await runSafeGit(realLocalPath, ["--git-dir", realLocalPath, "rev-parse", "--is-bare-repository"], {
    timeoutMs,
  });
  const isBare = bareCheck.ok && bareCheck.stdout.trim() === "true";
  if (!isBare) {
    const insideWorkTree = await runSafeGit(realLocalPath, ["rev-parse", "--is-inside-work-tree"], { timeoutMs });
    const remoteKind: DeliveryRemoteKind = insideWorkTree.ok ? "local_non_bare" : "unknown";
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: sha256Hex(`${remoteKind}:${realLocalPath}`),
      remoteKind,
      remoteAllowedByPolicy: false,
      diagnostic:
        remoteKind === "local_non_bare"
          ? "本地远端不是裸仓库（bare repository），禁止向非裸仓库推送。"
          : "目标远端不是有效的 Git 裸仓库。",
    };
  }

  const commonRes = await runSafeGit(realLocalPath, ["--git-dir", realLocalPath, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    timeoutMs,
  });
  const commonReal = commonRes.ok && commonRes.stdout.trim().length > 0
    ? (() => { try { return realpathSync(commonRes.stdout.trim()); } catch { return path.resolve(commonRes.stdout.trim()); } })()
    : realLocalPath;
  if (sfCommonDir !== null && isPathWithinDir(sfCommonDir, commonReal)) {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: sha256Hex(`soloforge_blocked:${commonReal}`),
      remoteKind: "local_bare",
      remoteAllowedByPolicy: false,
      diagnostic: "目标裸仓库与 SoloForge 仓库共享对象库，禁止推送。",
    };
  }

  const fingerprint = sha256Hex(`local_bare:${realLocalPath}`);
  if (mode === "disabled") {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: false,
      diagnostic: "当前交付策略为 disabled（仅预览），禁止执行 Git 推送。",
    };
  }
  if (mode === "local_bare_test_remote") {
    if (policy.allowedBareRemoteRoot !== undefined) {
      let allowedRootReal: string;
      try {
        allowedRootReal = realpathSync(path.resolve(policy.allowedBareRemoteRoot));
      } catch {
        allowedRootReal = path.resolve(policy.allowedBareRemoteRoot);
      }
      if (!isPathWithinDir(allowedRootReal, realLocalPath)) {
        return {
          remoteName,
          rawTarget: realLocalPath,
          remoteUrlDisplay: redactText(realLocalPath),
          remoteFingerprint: fingerprint,
          remoteKind: "local_bare",
          remoteAllowedByPolicy: false,
          diagnostic: "本地裸仓库不在允许的临时测试目录范围内，已拦截推送。",
        };
      }
    }
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: true,
      diagnostic: null,
    };
  }

  const allowed = (policy.allowedRemoteFingerprints ?? []).includes(fingerprint);
  return {
    remoteName,
    rawTarget: realLocalPath,
    remoteUrlDisplay: redactText(realLocalPath),
    remoteFingerprint: fingerprint,
    remoteKind: "local_bare",
    remoteAllowedByPolicy: allowed,
    diagnostic: allowed ? null : "该远端未在授权的 remoteFingerprint 白名单内。",
  };
}

export interface InspectedRepository {
  readonly repoRealPath: string;
  readonly currentBranch: string | null;
  readonly currentHeadSha: string | null;
  readonly baselineSha: string | null;
  readonly baselineResolved: boolean;
  readonly workingTreeDirty: boolean | null;
}

export async function inspectRepositoryBaseline(
  repoRoot: string,
  baselineRef: string,
  timeoutMs = 15_000,
): Promise<InspectedRepository> {
  const repoRealPath = realpathSync(path.resolve(repoRoot));
  const [headRes, branchRes, baselineRes, statusRes] = await Promise.all([
    runSafeGit(repoRealPath, ["rev-parse", "--verify", "HEAD^{commit}"], { timeoutMs }),
    runSafeGit(repoRealPath, ["symbolic-ref", "--short", "-q", "HEAD"], { timeoutMs }),
    runSafeGit(repoRealPath, ["rev-parse", "--verify", `${baselineRef}^{commit}`], { timeoutMs }),
    runSafeGit(repoRealPath, ["status", "--porcelain=v1", "-z"], { timeoutMs }),
  ]);
  const headOut = headRes.ok ? headRes.stdout.trim() : "";
  const baselineOut = baselineRes.ok ? baselineRes.stdout.trim() : "";
  return {
    repoRealPath,
    currentBranch: branchRes.ok && branchRes.stdout.trim().length > 0 ? branchRes.stdout.trim() : null,
    currentHeadSha: FULL_SHA_RE.test(headOut) ? headOut : null,
    baselineSha: FULL_SHA_RE.test(baselineOut) ? baselineOut : null,
    baselineResolved: FULL_SHA_RE.test(baselineOut),
    workingTreeDirty: statusRes.ok ? statusRes.stdout.length > 0 : null,
  };
}

export function buildDefaultDeliveryBranch(taskId: string, title: string): string {
  const cleanTaskId = taskId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "task";
  const asciiSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const shortDesc = asciiSlug.length >= 2 ? asciiSlug : `change-${sha256Hex(title || taskId).slice(0, 8)}`;
  return `soloforge/${cleanTaskId}-${shortDesc}`.slice(0, 80).replace(/[-./]+$/, "");
}

export interface BranchValidationResult {
  readonly valid: boolean;
  readonly normalizedBranch: string;
  readonly targetRef: string;
  readonly error: string | null;
}

export function validateTargetBranch(rawBranch: string): BranchValidationResult {
  const branch = rawBranch.trim();
  const targetRef = `refs/heads/${branch}`;
  if (branch.length === 0) {
    return { valid: false, normalizedBranch: branch, targetRef, error: "目标分支不能为空。" };
  }
  if (branch.length > 120) {
    return { valid: false, normalizedBranch: branch, targetRef, error: "目标分支名过长（最多 120 字符）。" };
  }
  if (branch !== rawBranch) {
    return { valid: false, normalizedBranch: branch, targetRef, error: "目标分支名不能包含首尾空白字符。" };
  }
  if (
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith("refs/") ||
    branch.startsWith("origin/") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.includes("\\") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    return { valid: false, normalizedBranch: branch, targetRef, error: "目标分支名格式不符合安全 Git 引用规范。" };
  }
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(branch)) {
    return {
      valid: false,
      normalizedBranch: branch,
      targetRef,
      error: "目标分支名仅允许字母、数字、点、下划线、连字符和斜杠，且不得包含空格或特殊控制字符。",
    };
  }
  const segments = branch.split("/");
  if (segments.some((seg) => seg.length === 0 || seg.startsWith(".") || seg.endsWith(".lock"))) {
    return { valid: false, normalizedBranch: branch, targetRef, error: "目标分支分段名称非法。" };
  }
  const lower = branch.toLowerCase();
  if (
    PROTECTED_BRANCH_EXACT.has(lower) ||
    PROTECTED_BRANCH_EXACT.has(segments[0]!.toLowerCase())
  ) {
    return {
      valid: false,
      normalizedBranch: branch,
      targetRef,
      error: `禁止直接推送到受保护分支或主分支（${branch}），请使用新交付分支（例如 soloforge/...）。`,
    };
  }
  return { valid: true, normalizedBranch: branch, targetRef, error: null };
}

export interface CommitMessageValidationResult {
  readonly valid: boolean;
  readonly normalizedMessage: string;
  readonly sha256: string;
  readonly error: string | null;
}

export function validateCommitMessage(rawMessage: string): CommitMessageValidationResult {
  const normalized = rawMessage.replace(/\r\n/g, "\n").trim();
  const digest = sha256Hex(normalized);
  if (normalized.length === 0) {
    return { valid: false, normalizedMessage: normalized, sha256: digest, error: "提交信息不能为空。" };
  }
  if (normalized.includes("\0")) {
    return { valid: false, normalizedMessage: normalized, sha256: digest, error: "提交信息包含非法空字符。" };
  }
  if (normalized.length > 4000) {
    return { valid: false, normalizedMessage: normalized, sha256: digest, error: "提交信息过长（最多 4000 字符）。" };
  }
  const subject = normalized.split("\n")[0]?.trim() ?? "";
  if (subject.length < 4 || subject.length > 120) {
    return {
      valid: false,
      normalizedMessage: normalized,
      sha256: digest,
      error: "提交信息标题行长度须在 4 到 120 字符之间。",
    };
  }
  if (!/[\u4e00-\u9fff]/.test(normalized)) {
    return {
      valid: false,
      normalizedMessage: normalized,
      sha256: digest,
      error: "提交信息必须使用中文描述本次变更。",
    };
  }
  return { valid: true, normalizedMessage: normalized, sha256: digest, error: null };
}

export interface LsRemoteBranchResult {
  readonly reachable: boolean;
  readonly exists: boolean;
  readonly headSha: string | null;
  readonly error: string | null;
}

export async function lsRemoteBranchHead(
  remoteTarget: string,
  targetRef: string,
  options?: { readonly cwd?: string; readonly timeoutMs?: number; readonly allowFileProtocol?: boolean },
): Promise<LsRemoteBranchResult> {
  const cwd = options?.cwd ?? os.tmpdir();
  const res = await runSafeGit(cwd, ["ls-remote", "--heads", "--", remoteTarget, targetRef], {
    timeoutMs: options?.timeoutMs ?? 15_000,
    allowFileProtocol: options?.allowFileProtocol ?? true,
  });
  if (!res.ok) {
    return {
      reachable: false,
      exists: false,
      headSha: null,
      error: redactText(res.stderr.trim() || (res.timedOut ? "查询远端分支超时。" : "无法连接远端查询分支状态。")),
    };
  }
  const lines = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/, 2);
    if (ref === targetRef && sha !== undefined && FULL_SHA_RE.test(sha)) {
      return { reachable: true, exists: true, headSha: sha, error: null };
    }
  }
  return { reachable: true, exists: false, headSha: null, error: null };
}

export interface MaterializeCandidateTreeInput {
  readonly repoRealPath: string;
  readonly baselineSha: string;
  readonly patchText: string;
  readonly trustedAllowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly timeoutMs?: number;
}

export interface MaterializedCandidateTreeResult {
  readonly ok: boolean;
  readonly treeSha: string | null;
  readonly baselineTreeSha: string | null;
  readonly error: string | null;
  readonly tempDir?: string;
}

async function prepareCandidateTempRepo(
  input: MaterializeCandidateTreeInput,
): Promise<MaterializedCandidateTreeResult> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "sf-dlv-work-"));
  const timeoutMs = input.timeoutMs ?? 15_000;
  try {
    const cloneRes = await runSafeGit(
      os.tmpdir(),
      ["clone", "--no-hardlinks", "--no-checkout", "--", input.repoRealPath, tempDir],
      { timeoutMs, allowFileProtocol: true },
    );
    if (!cloneRes.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha: null,
        error: `在隔离临时副本中克隆仓库失败：${redactText(cloneRes.stderr.trim() || "git clone failed")}`,
      };
    }
    const checkoutRes = await runSafeGit(tempDir, ["checkout", "--detach", "--", input.baselineSha], { timeoutMs });
    if (!checkoutRes.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha: null,
        error: `无法在隔离临时副本中检出基线 ${input.baselineSha}：${redactText(checkoutRes.stderr.trim() || "checkout failed")}`,
      };
    }
    const baseTreeRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${input.baselineSha}^{tree}`], {
      timeoutMs,
    });
    const baselineTreeSha = baseTreeRes.ok ? baseTreeRes.stdout.trim() : null;
    const replay = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: tempDir,
      patchText: input.patchText,
      trustedAllowedPaths: input.trustedAllowedPaths,
      forbiddenPaths: input.forbiddenPaths,
      protectedPaths: input.protectedPaths,
      timeoutMs,
    });
    if (!replay.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        error: `候选差异补丁无法干净重放到基线副本：${replay.reason}`,
      };
    }
    const addRes = await runSafeGit(tempDir, ["add", "-A"], { timeoutMs });
    if (!addRes.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        error: `无法暂存隔离候选树：${redactText(addRes.stderr.trim())}`,
      };
    }
    const writeTreeRes = await runSafeGit(tempDir, ["write-tree"], { timeoutMs });
    const treeSha = writeTreeRes.ok ? writeTreeRes.stdout.trim() : "";
    if (!FULL_SHA_RE.test(treeSha)) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        error: "无法计算已验证候选 Git 树 SHA。",
      };
    }
    if (baselineTreeSha !== null && treeSha === baselineTreeSha) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        error: "候选树与基线树完全一致，没有可交付的代码变更。",
      };
    }
    return { ok: true, treeSha, baselineTreeSha, error: null, tempDir };
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    return {
      ok: false,
      treeSha: null,
      baselineTreeSha: null,
      error: redactText(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function materializeCandidateTreeReadOnly(
  input: MaterializeCandidateTreeInput,
): Promise<Omit<MaterializedCandidateTreeResult, "tempDir">> {
  const result = await prepareCandidateTempRepo(input);
  if (result.tempDir !== undefined) {
    await rm(result.tempDir, { recursive: true, force: true });
  }
  return {
    ok: result.ok,
    treeSha: result.treeSha,
    baselineTreeSha: result.baselineTreeSha,
    error: result.error,
  };
}

export interface CreatedDeliveryCommit {
  readonly commitSha: string;
  readonly bundleAbsPath: string;
  readonly bundleRelPath: string;
  readonly tempDir: string;
}

export async function createCommitAndBundleFromCandidate(
  input: MaterializeCandidateTreeInput & {
    readonly expectedCandidateTreeSha: string;
    readonly commitMessage: string;
    readonly deliveryId: string;
    readonly evidenceBaseDir: string;
    readonly committerName?: string;
    readonly committerEmail?: string;
    readonly testHooks?: GitDelivererTestHooks;
  },
): Promise<CreatedDeliveryCommit> {
  const prepared = await prepareCandidateTempRepo(input);
  if (!prepared.ok || prepared.treeSha === null || prepared.tempDir === undefined) {
    throw new Error(prepared.error ?? "候选树构造失败。");
  }
  const tempDir = prepared.tempDir;
  try {
    const treeForCommit = input.testHooks?.overrideCommitTreeSha
      ? input.testHooks.overrideCommitTreeSha(prepared.treeSha)
      : prepared.treeSha;
    if (prepared.treeSha !== input.expectedCandidateTreeSha) {
      throw new Error(
        `候选树在生成提交前发生变化（期望 ${input.expectedCandidateTreeSha}，实际 ${prepared.treeSha}）。`,
      );
    }
    const authorName = input.committerName ?? "SoloForge Deliverer";
    const authorEmail = input.committerEmail ?? "soloforge-deliverer@local.invalid";
    const commitRes = await runSafeGit(
      tempDir,
      ["commit-tree", treeForCommit, "-p", input.baselineSha],
      {
        timeoutMs: input.timeoutMs ?? 15_000,
        stdin: `${input.commitMessage}\n`,
        env: {
          GIT_AUTHOR_NAME: authorName,
          GIT_AUTHOR_EMAIL: authorEmail,
          GIT_COMMITTER_NAME: authorName,
          GIT_COMMITTER_EMAIL: authorEmail,
        },
      },
    );
    const commitSha = commitRes.ok ? commitRes.stdout.trim() : "";
    if (!FULL_SHA_RE.test(commitSha)) {
      throw new Error(`生成交付提交失败：${redactText(commitRes.stderr.trim() || "git commit-tree failed")}`);
    }
    const verifyTreeRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${commitSha}^{tree}`], {
      timeoutMs: input.timeoutMs ?? 15_000,
    });
    const actualCommitTree = verifyTreeRes.ok ? verifyTreeRes.stdout.trim() : "";
    if (actualCommitTree !== input.expectedCandidateTreeSha) {
      throw new Error(
        `生成的提交树与已验证候选树不一致（期望 ${input.expectedCandidateTreeSha}，实际 ${actualCommitTree}），已中止推送。`,
      );
    }
    const verifyParentRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${commitSha}^`], {
      timeoutMs: input.timeoutMs ?? 15_000,
    });
    const actualParent = verifyParentRes.ok ? verifyParentRes.stdout.trim() : "";
    if (actualParent !== input.baselineSha) {
      throw new Error(
        `生成的提交父基线不一致（期望 ${input.baselineSha}，实际 ${actualParent}），已中止推送。`,
      );
    }
    const deliveryDir = path.join(path.resolve(input.evidenceBaseDir), "deliveries", input.deliveryId);
    await mkdir(deliveryDir, { recursive: true });
    const bundleAbsPath = path.join(deliveryDir, "commit.bundle");
    const bundleRef = `refs/soloforge-delivery/${input.deliveryId}`;
    const updateRefRes = await runSafeGit(tempDir, ["update-ref", bundleRef, commitSha], {
      timeoutMs: input.timeoutMs ?? 15_000,
    });
    if (!updateRefRes.ok) {
      throw new Error(`写入临时提交引用失败：${redactText(updateRefRes.stderr.trim())}`);
    }
    const bundleRes = await runSafeGit(
      tempDir,
      ["bundle", "create", bundleAbsPath, `${input.baselineSha}..${bundleRef}`],
      { timeoutMs: input.timeoutMs ?? 15_000 },
    );
    if (!bundleRes.ok) {
      throw new Error(`持久化提交包失败：${redactText(bundleRes.stderr.trim())}`);
    }
    const verifyBundleRes = await runSafeGit(tempDir, ["bundle", "verify", bundleAbsPath], {
      timeoutMs: input.timeoutMs ?? 15_000,
    });
    if (!verifyBundleRes.ok) {
      throw new Error(`校验提交包失败：${redactText(verifyBundleRes.stderr.trim())}`);
    }
    const bundleRelPath = toRelativeEvidencePath(input.evidenceBaseDir, bundleAbsPath);
    return { commitSha, bundleAbsPath, bundleRelPath, tempDir };
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export async function restoreTempRepoWithPersistedCommit(input: {
  readonly repoRealPath: string;
  readonly baselineSha: string;
  readonly bundleAbsPath: string;
  readonly deliveryId: string;
  readonly expectedCommitSha: string;
  readonly expectedCandidateTreeSha: string;
  readonly timeoutMs?: number;
}): Promise<string> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "sf-dlv-retry-"));
  const timeoutMs = input.timeoutMs ?? 15_000;
  try {
    const cloneRes = await runSafeGit(
      os.tmpdir(),
      ["clone", "--no-hardlinks", "--no-checkout", "--", input.repoRealPath, tempDir],
      { timeoutMs, allowFileProtocol: true },
    );
    if (!cloneRes.ok) {
      throw new Error(`重建重试临时仓库失败：${redactText(cloneRes.stderr.trim())}`);
    }
    const bundleRef = `refs/soloforge-delivery/${input.deliveryId}`;
    const fetchRes = await runSafeGit(
      tempDir,
      ["fetch", "--", input.bundleAbsPath, `${bundleRef}:${bundleRef}`],
      { timeoutMs, allowFileProtocol: true },
    );
    if (!fetchRes.ok) {
      throw new Error(`从持久化提交包恢复提交对象失败：${redactText(fetchRes.stderr.trim())}`);
    }
    const resolvedCommit = await runSafeGit(tempDir, ["rev-parse", "--verify", `${bundleRef}^{commit}`], { timeoutMs });
    const restoredSha = resolvedCommit.ok ? resolvedCommit.stdout.trim() : "";
    if (restoredSha !== input.expectedCommitSha) {
      throw new Error(
        `持久化提交包中的提交 SHA 与记录不一致（期望 ${input.expectedCommitSha}，实际 ${restoredSha}）。`,
      );
    }
    const treeRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${restoredSha}^{tree}`], { timeoutMs });
    if (!treeRes.ok || treeRes.stdout.trim() !== input.expectedCandidateTreeSha) {
      throw new Error("持久化提交包的树 SHA 校验失败，禁止重推。");
    }
    const parentRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${restoredSha}^`], { timeoutMs });
    if (!parentRes.ok || parentRes.stdout.trim() !== input.baselineSha) {
      throw new Error("持久化提交包的父基线校验失败，禁止重推。");
    }
    return tempDir;
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export type ConditionalPushResult =
  | { readonly outcome: "pushed"; readonly remoteHeadSha: string }
  | { readonly outcome: "branch_conflict"; readonly remoteHeadSha: string; readonly reason: string }
  | { readonly outcome: "unknown"; readonly remoteHeadSha: string | null; readonly remoteReachable: boolean; readonly reason: string };

export async function pushCommitConditionalCreate(input: {
  readonly tempRepoDir: string;
  readonly remoteTarget: string;
  readonly commitSha: string;
  readonly targetRef: string;
  readonly readTimeoutMs?: number;
  readonly pushTimeoutMs?: number;
}): Promise<ConditionalPushResult> {
  const preCheck = await lsRemoteBranchHead(input.remoteTarget, input.targetRef, {
    cwd: input.tempRepoDir,
    timeoutMs: input.readTimeoutMs ?? 15_000,
    allowFileProtocol: true,
  });
  if (!preCheck.reachable) {
    return {
      outcome: "unknown",
      remoteHeadSha: null,
      remoteReachable: false,
      reason: `推送前查询远端分支失败：${preCheck.error ?? "remote unreachable"}`,
    };
  }
  if (preCheck.exists && preCheck.headSha !== null) {
    if (preCheck.headSha === input.commitSha) {
      return { outcome: "pushed", remoteHeadSha: preCheck.headSha };
    }
    return {
      outcome: "branch_conflict",
      remoteHeadSha: preCheck.headSha,
      reason: `远端已存在同名分支 ${input.targetRef}（当前 SHA ${preCheck.headSha.slice(0, 12)}），禁止覆盖或强推。`,
    };
  }
  // Conditional create only: --force-with-lease=<ref>: requires remote ref to be absent.
  // Never pass --force / -f / +refspec so existing branches can never be overwritten.
  const pushRes = await runSafeGit(
    input.tempRepoDir,
    [
      "push",
      "--atomic",
      "--no-follow-tags",
      `--force-with-lease=${input.targetRef}:`,
      "--",
      input.remoteTarget,
      `${input.commitSha}:${input.targetRef}`,
    ],
    {
      timeoutMs: input.pushTimeoutMs ?? 30_000,
      allowFileProtocol: true,
    },
  );

  const postCheck = await lsRemoteBranchHead(input.remoteTarget, input.targetRef, {
    cwd: input.tempRepoDir,
    timeoutMs: input.readTimeoutMs ?? 15_000,
    allowFileProtocol: true,
  });
  if (postCheck.reachable && postCheck.exists && postCheck.headSha === input.commitSha) {
    return { outcome: "pushed", remoteHeadSha: postCheck.headSha };
  }
  if (postCheck.reachable && postCheck.exists && postCheck.headSha !== null && postCheck.headSha !== input.commitSha) {
    return {
      outcome: "branch_conflict",
      remoteHeadSha: postCheck.headSha,
      reason: `远端分支 ${input.targetRef} 已被其他提交占用（${postCheck.headSha.slice(0, 12)}），已拒绝覆盖。`,
    };
  }
  const stderrSummary = redactText(pushRes.stderr.trim() || (pushRes.timedOut ? "git push 超时" : "git push 失败"));
  return {
    outcome: "unknown",
    remoteHeadSha: postCheck.headSha,
    remoteReachable: postCheck.reachable,
    reason: pushRes.ok
      ? `推送命令返回成功但远端分支状态未确认：${postCheck.error ?? "目标分支未出现在 ls-remote 结果中"}`
      : `推送未能确认完成：${stderrSummary}`,
  };
}
