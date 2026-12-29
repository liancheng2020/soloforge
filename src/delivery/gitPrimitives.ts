import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DeliveryCredentialStatusView,
  DeliveryPolicyMode,
  DeliveryRemoteKind,
} from "../../shared/contracts/delivery.js";
import { isPathAllowedByPolicy, normalizeRepoRelativePath } from "../workspace/pathPolicy.js";
import { executeProcess } from "../adapters/processExecutor.js";
import { redactText, toRelativeEvidencePath } from "../security/redaction.js";
import { applyDeliveredPatchToCleanWorkspace } from "../workspace/workspaceDiff.js";
import {
  classifyRemoteProtocol,
  hasPlaintextCredentialInRemoteUrl,
  validateAllowedRemoteFingerprints,
  validateCredentialForRemoteUrl,
  validateDeliveryCredentialRef,
  withGitCredentialEnv,
  type DeliveryCredentialRef,
} from "./deliveryAuth.js";
import { GitDeliveryError, type GitDelivererPolicyOptions, type GitDelivererTestHooks } from "./types.js";
import { localBareFingerprint, localReceiveEnv } from "./localBareRemote.js";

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
    readonly hardenNetworkTransfer?: boolean;
  },
): Promise<SafeGitResult> {
  const prefixArgs = ["-c", `core.hooksPath=${NULL_DEVICE}`];
  if (options?.allowFileProtocol === true) {
    prefixArgs.push("-c", "protocol.file.allow=always");
  } else if (options?.allowFileProtocol === false) {
    prefixArgs.push("-c", "protocol.file.allow=never");
  }
  if (options?.hardenNetworkTransfer) {
    prefixArgs.push("-c", "http.followRedirects=false", "-c", "credential.helper=");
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

const SAFE_SSH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SCP_SSH_URL_RE = /^([^@\s/]+)@([^:/\s]+):(.+)$/;
const SENSITIVE_QUERY_KEY_RE = /(?:token|pass|password|passwd|secret|key|auth|sig|signature|credential)/i;

function isSafeSshUsername(user: string): boolean {
  if (!SAFE_SSH_USER_RE.test(user)) return false;
  return redactText(user) === user;
}

function normalizeRemoteRepoPath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
  return cleaned;
}

function sanitizeUrlQueryForDisplay(parsed: URL): void {
  if (!parsed.search) return;
  const keys = [...parsed.searchParams.keys()];
  for (const key of keys) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) {
      parsed.searchParams.set(key, "***");
    }
  }
}

export function redactRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const scheme = parsed.protocol.toLowerCase();
      parsed.hash = "";
      sanitizeUrlQueryForDisplay(parsed);
      if (scheme === "ssh:") {
        // Preserve safe SSH user for routing visibility; ALWAYS strip password.
        const decodedUser = parsed.username ? decodeURIComponent(parsed.username) : "";
        parsed.password = "";
        if (decodedUser.length > 0 && !isSafeSshUsername(decodedUser)) {
          parsed.username = "***";
        }
      } else {
        // HTTP(S)/Git/FTP userinfo may carry PATs or passwords; strip completely from display.
        parsed.username = "";
        parsed.password = "";
      }
      return redactText(parsed.toString());
    } catch {
      return redactText(
        trimmed
          .replace(/(\/\/)[^@/?#]+@/, "$1***@")
          .replace(/([?&][^=&#]*?(?:token|pass|secret|key|auth|sig|credential)[^=&#]*=)[^&#]*/gi, "$1***"),
      );
    }
  }
  const scpMatch = SCP_SSH_URL_RE.exec(trimmed);
  if (scpMatch !== null) {
    const rawUserPart = scpMatch[1]!;
    const host = scpMatch[2]!;
    const repoPath = scpMatch[3]!;
    // Strip any accidental :password embedded in SCP userinfo.
    const colonIdx = rawUserPart.indexOf(":");
    const userOnly = colonIdx >= 0 ? rawUserPart.slice(0, colonIdx) : rawUserPart;
    const displayUser = isSafeSshUsername(userOnly) ? userOnly : "***";
    return redactText(`${displayUser}@${host}:${repoPath}`);
  }
  return redactText(trimmed);
}

export function computeNetworkRemoteIdentity(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
      const host = parsed.hostname.toLowerCase();
      const defaultPort =
        scheme === "ssh" ? "22" : scheme === "https" ? "443" : scheme === "http" ? "80" : scheme === "git" ? "9418" : "";
      const port = parsed.port || defaultPort;
      const repoPath = normalizeRemoteRepoPath(parsed.pathname);
      if (scheme === "ssh") {
        const decodedUser = parsed.username ? decodeURIComponent(parsed.username) : "";
        return `network:ssh-absolute:${decodedUser}@${host}:${port}/${repoPath}`;
      }
      // For HTTP(S)/Git/FTP remotes, exclude credentials & query tokens from canonical repo identity.
      return `network:${scheme}:${host}:${port}/${repoPath}`;
    } catch {
      const stripped = trimmed.replace(/(\/\/)[^@/?#]+@/, "$1").split(/[?#]/, 1)[0] ?? trimmed;
      return `network:raw:${stripped}`;
    }
  }
  const scpMatch = SCP_SSH_URL_RE.exec(trimmed);
  if (scpMatch !== null) {
    const rawUserPart = scpMatch[1]!;
    const colonIdx = rawUserPart.indexOf(":");
    const userOnly = colonIdx >= 0 ? rawUserPart.slice(0, colonIdx) : rawUserPart;
    const host = scpMatch[2]!.toLowerCase();
    // SCP paths without an initial slash are relative to the SSH user's home.
    // Version both forms so a formerly ambiguous allowlist entry grants neither.
    const scope = scpMatch[3]!.startsWith("/") ? "absolute" : "relative";
    const repoPath = normalizeRemoteRepoPath(scpMatch[3]!);
    return `network:ssh-${scope}:${userOnly}@${host}:22/${repoPath}`;
  }
  return `network:raw:${trimmed}`;
}

export function computeNetworkRemoteFingerprint(rawUrl: string): string {
  return sha256Hex(computeNetworkRemoteIdentity(rawUrl));
}

function isNetworkRemoteUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^(https?|ssh|git|ftps?):\/\//i.test(trimmed)) return true;
  if (SCP_SSH_URL_RE.test(trimmed)) return true;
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
  readonly plaintextCredentialDetected?: boolean;
  readonly credentialProtocolMismatch?: boolean;
  readonly credentialStatus?: DeliveryCredentialStatusView;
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
    const fingerprint = computeNetworkRemoteFingerprint(rawUrl);
    const plaintextCredentialDetected = hasPlaintextCredentialInRemoteUrl(rawUrl);
    const credCheck = validateDeliveryCredentialRef(policy.credential, policy.env);
    if (plaintextCredentialDetected) {
      return {
        remoteName,
        rawTarget: null,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        plaintextCredentialDetected: true,
        credentialStatus: credCheck.status,
        diagnostic: "远端 URL 包含明文凭据（用户名/密码/令牌或敏感查询参数），严禁使用明文凭据推送；请移除 URL 内嵌凭据并改用安全环境变量凭据引用。",
      };
    }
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
    const protoCheck = validateCredentialForRemoteUrl(policy.credential, rawUrl);
    if (!protoCheck.ok) {
      return {
        remoteName,
        rawTarget: rawUrl,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        credentialProtocolMismatch: true,
        credentialStatus: { ...credCheck.status, diagnostic: protoCheck.reason },
        diagnostic: protoCheck.reason,
      };
    }
    const fpValidation = validateAllowedRemoteFingerprints(policy.allowedRemoteFingerprints);
    if (!fpValidation.ok) {
      return {
        remoteName,
        rawTarget: rawUrl,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        credentialStatus: credCheck.status,
        diagnostic: fpValidation.error,
      };
    }
    const allowedByFp = fpValidation.fingerprints.includes(fingerprint);
    if (!allowedByFp) {
      return {
        remoteName,
        rawTarget: rawUrl,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        credentialStatus: credCheck.status,
        diagnostic: "该网络远端未在明确授权的 remoteFingerprint 白名单内，禁止推送。",
      };
    }
    if (!credCheck.ok) {
      return {
        remoteName,
        rawTarget: rawUrl,
        remoteUrlDisplay: displayUrl,
        remoteFingerprint: fingerprint,
        remoteKind: "network",
        remoteAllowedByPolicy: false,
        credentialStatus: credCheck.status,
        diagnostic: credCheck.status.diagnostic ?? "远端安全凭据校验失败，禁止推送。",
      };
    }
    return {
      remoteName,
      rawTarget: rawUrl,
      remoteUrlDisplay: displayUrl,
      remoteFingerprint: fingerprint,
      remoteKind: "network",
      remoteAllowedByPolicy: true,
      credentialStatus: credCheck.status,
      diagnostic: null,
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
  const commonReal = commonRes.ok ? commonRes.stdout.trim() : "";
  const fingerprint = commonReal ? localBareFingerprint(realLocalPath, commonReal) : null;
  if (!fingerprint) {
    return {
      remoteName, rawTarget: null, remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: null, remoteKind: "unknown", remoteAllowedByPolicy: false,
      diagnostic: "无法确认裸仓库及 Git 公共目录身份，已拒绝交付。",
    };
  }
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
    const rawAllowedRoot = typeof policy.allowedBareRemoteRoot === "string" ? policy.allowedBareRemoteRoot.trim() : "";
    if (rawAllowedRoot.length === 0) {
      return {
        remoteName,
        rawTarget: realLocalPath,
        remoteUrlDisplay: redactText(realLocalPath),
        remoteFingerprint: fingerprint,
        remoteKind: "local_bare",
        remoteAllowedByPolicy: false,
        diagnostic: "local_bare_test_remote 模式必须明确配置 allowedBareRemoteRoot（受限临时测试目录），缺少配置时拒绝推送。",
      };
    }
    let allowedRootReal: string;
    try {
      allowedRootReal = realpathSync(path.resolve(rawAllowedRoot));
      if (!statSync(allowedRootReal).isDirectory()) {
        return {
          remoteName,
          rawTarget: realLocalPath,
          remoteUrlDisplay: redactText(realLocalPath),
          remoteFingerprint: fingerprint,
          remoteKind: "local_bare",
          remoteAllowedByPolicy: false,
          diagnostic: "allowedBareRemoteRoot 不是有效目录，已拒绝向本地裸仓库推送。",
        };
      }
    } catch {
      return {
        remoteName,
        rawTarget: realLocalPath,
        remoteUrlDisplay: redactText(realLocalPath),
        remoteFingerprint: fingerprint,
        remoteKind: "local_bare",
        remoteAllowedByPolicy: false,
        diagnostic: "allowedBareRemoteRoot 不存在或无法解析真实路径，已拒绝向本地裸仓库推送。",
      };
    }
    let tmpRootReal: string;
    try {
      tmpRootReal = realpathSync(os.tmpdir());
    } catch {
      return {
        remoteName,
        rawTarget: realLocalPath,
        remoteUrlDisplay: redactText(realLocalPath),
        remoteFingerprint: fingerprint,
        remoteKind: "local_bare",
        remoteAllowedByPolicy: false,
        diagnostic: "无法解析系统临时目录真实路径，已拒绝向本地裸仓库推送。",
      };
    }
    if (
      allowedRootReal === path.parse(allowedRootReal).root ||
      !isPathWithinDir(tmpRootReal, allowedRootReal) ||
      !isPathWithinDir(allowedRootReal, realLocalPath) ||
      !isPathWithinDir(allowedRootReal, commonReal)
    ) {
      return {
        remoteName,
        rawTarget: realLocalPath,
        remoteUrlDisplay: redactText(realLocalPath),
        remoteFingerprint: fingerprint,
        remoteKind: "local_bare",
        remoteAllowedByPolicy: false,
        diagnostic: "本地裸仓库或 allowedBareRemoteRoot 不在明确允许的系统临时目录范围内，已拦截推送。",
      };
    }
    const credCheck = validateDeliveryCredentialRef(policy.credential, policy.env);
    const localProtoCheck = validateCredentialForRemoteUrl(policy.credential, rawUrl);
    if (!localProtoCheck.ok) {
      return {
        remoteName,
        rawTarget: realLocalPath,
        remoteUrlDisplay: redactText(realLocalPath),
        remoteFingerprint: fingerprint,
        remoteKind: "local_bare",
        remoteAllowedByPolicy: false,
        credentialProtocolMismatch: true,
        credentialStatus: { ...credCheck.status, diagnostic: localProtoCheck.reason },
        diagnostic: localProtoCheck.reason,
      };
    }
    if (!credCheck.ok) {
      return {
        remoteName,
        rawTarget: realLocalPath,
        remoteUrlDisplay: redactText(realLocalPath),
        remoteFingerprint: fingerprint,
        remoteKind: "local_bare",
        remoteAllowedByPolicy: false,
        credentialStatus: credCheck.status,
        diagnostic: credCheck.status.diagnostic ?? "交付安全凭据校验失败，禁止推送。",
      };
    }
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: true,
      credentialStatus: credCheck.status,
      diagnostic: null,
    };
  }

  const credCheck = validateDeliveryCredentialRef(policy.credential, policy.env);
  const localProtoCheck = validateCredentialForRemoteUrl(policy.credential, rawUrl);
  if (!localProtoCheck.ok) {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: false,
      credentialProtocolMismatch: true,
      credentialStatus: { ...credCheck.status, diagnostic: localProtoCheck.reason },
      diagnostic: localProtoCheck.reason,
    };
  }
  const fpValidation = validateAllowedRemoteFingerprints(policy.allowedRemoteFingerprints);
  if (!fpValidation.ok) {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: false,
      credentialStatus: credCheck.status,
      diagnostic: fpValidation.error,
    };
  }
  const allowed = fpValidation.fingerprints.includes(fingerprint);
  if (!allowed) {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: false,
      credentialStatus: credCheck.status,
      diagnostic: "该远端未在授权的 remoteFingerprint 白名单内。",
    };
  }
  if (!credCheck.ok) {
    return {
      remoteName,
      rawTarget: realLocalPath,
      remoteUrlDisplay: redactText(realLocalPath),
      remoteFingerprint: fingerprint,
      remoteKind: "local_bare",
      remoteAllowedByPolicy: false,
      credentialStatus: credCheck.status,
      diagnostic: credCheck.status.diagnostic ?? "远端安全凭据校验失败，禁止推送。",
    };
  }
  return {
    remoteName,
    rawTarget: realLocalPath,
    remoteUrlDisplay: redactText(realLocalPath),
    remoteFingerprint: fingerprint,
    remoteKind: "local_bare",
    remoteAllowedByPolicy: true,
    credentialStatus: credCheck.status,
    diagnostic: null,
  };
}

export function isFrozenBaselineSha(baselineRef: string): boolean {
  return FULL_SHA_RE.test(baselineRef.trim());
}

export interface InspectedRepository {
  readonly repoRealPath: string;
  readonly currentBranch: string | null;
  readonly currentHeadSha: string | null;
  readonly baselineSha: string | null;
  readonly baselineResolved: boolean;
  readonly baselineFrozen: boolean;
  readonly workingTreeDirty: boolean | null;
}

export async function inspectRepositoryBaseline(
  repoRoot: string,
  baselineRef: string,
  timeoutMs = 15_000,
): Promise<InspectedRepository> {
  const repoRealPath = realpathSync(path.resolve(repoRoot));
  const trimmedRef = baselineRef.trim();
  const baselineFrozen = isFrozenBaselineSha(trimmedRef);
  const [headRes, branchRes, baselineRes, statusRes] = await Promise.all([
    runSafeGit(repoRealPath, ["rev-parse", "--verify", "HEAD^{commit}"], { timeoutMs }),
    runSafeGit(repoRealPath, ["symbolic-ref", "--short", "-q", "HEAD"], { timeoutMs }),
    baselineFrozen
      ? runSafeGit(repoRealPath, ["rev-parse", "--verify", `${trimmedRef}^{commit}`], { timeoutMs })
      : Promise.resolve({
          ok: false,
          exitCode: 1,
          exitConfirmed: true,
          timedOut: false,
          stdout: "",
          stderr: "symbolic baselineRef is forbidden",
        }),
    runSafeGit(repoRealPath, ["status", "--porcelain=v1", "-z"], { timeoutMs }),
  ]);
  const headOut = headRes.ok ? headRes.stdout.trim() : "";
  const baselineOut = baselineRes.ok ? baselineRes.stdout.trim() : "";
  const resolvedFrozen = baselineFrozen && FULL_SHA_RE.test(baselineOut) && baselineOut === trimmedRef;
  return {
    repoRealPath,
    currentBranch: branchRes.ok && branchRes.stdout.trim().length > 0 ? branchRes.stdout.trim() : null,
    currentHeadSha: FULL_SHA_RE.test(headOut) ? headOut : null,
    baselineSha: resolvedFrozen ? baselineOut : null,
    baselineResolved: resolvedFrozen,
    baselineFrozen,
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

// ls-remote omits dangling symrefs and resolves live ones to their referents.
async function localRefBlocker(
  target: string,
  ref: string,
  timeoutMs: number,
  expectedFingerprint?: string,
): Promise<string | null> {
  if (!path.isAbsolute(target)) return null;
  const check = await runSafeGit(target, ["--git-dir", target, "symbolic-ref", "--no-recurse", "-q", ref], { timeoutMs });
  if (check.ok) return "目标分支是 Git 符号引用，禁止交付或核销。";
  if (check.exitCode !== 1 || check.timedOut || !check.exitConfirmed) return "无法核实目标是否为直接引用。";
  if (expectedFingerprint && localBareFingerprint(target) !== expectedFingerprint) return "目标裸仓库身份已变化。";
  return null;
}

export async function lsRemoteBranchHead(
  remoteTarget: string,
  targetRef: string,
  options?: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly allowFileProtocol?: boolean;
    readonly expectedFingerprint?: string;
    readonly credential?: DeliveryCredentialRef;
    readonly credentialEnv?: Readonly<Record<string, string | undefined>>;
  },
): Promise<LsRemoteBranchResult> {
  const cwd = options?.cwd ?? os.tmpdir();
  const isLocalRemote = classifyRemoteProtocol(remoteTarget) === "local";
  let res: SafeGitResult;
  let secrets: readonly string[] = [];
  try {
    res = await withGitCredentialEnv(
      options?.credential,
      options?.credentialEnv,
      async (cred) => {
        secrets = cred.secrets;
        return await runSafeGit(cwd, ["ls-remote", "--heads", "--", remoteTarget, targetRef], {
          timeoutMs: options?.timeoutMs ?? 15_000,
          allowFileProtocol: isLocalRemote ? (options?.allowFileProtocol ?? true) : false,
          hardenNetworkTransfer: true,
          ...(Object.keys(cred.env).length > 0 ? { env: cred.env } : {}),
        });
      },
      remoteTarget,
    );
  } catch (error: unknown) {
    return {
      reachable: false,
      exists: false,
      headSha: null,
      error: redactText(error instanceof Error ? error.message : String(error), secrets),
    };
  }
  if (!res.ok) {
    return {
      reachable: false,
      exists: false,
      headSha: null,
      error: redactText(res.stderr.trim() || (res.timedOut ? "查询远端分支超时。" : "无法连接远端查询分支状态。"), secrets),
    };
  }
  const blocker = await localRefBlocker(remoteTarget, targetRef, options?.timeoutMs ?? 15_000, options?.expectedFingerprint);
  if (blocker) return { reachable: false, exists: false, headSha: null, error: blocker };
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
  readonly expectedChangedFiles?: readonly string[];
  readonly timeoutMs?: number;
}

export interface MaterializedCandidateTreeResult {
  readonly ok: boolean;
  readonly treeSha: string | null;
  readonly baselineTreeSha: string | null;
  readonly verifiedFiles: readonly string[];
  readonly error: string | null;
  readonly tempDir?: string;
}

function computeGitBlobOid(buf: Buffer): string {
  return createHash("sha1").update(`blob ${buf.length}\0`, "utf8").update(buf).digest("hex");
}

export function extractPatchTouchedPaths(
  patchText: string,
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  const paths = new Set<string>();
  for (const line of lines) {
    if (!line.startsWith("diff --git ")) continue;
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (match === null) {
      return { ok: false, reason: `候选补丁包含非法 diff 头：${line}` };
    }
    const left = normalizeRepoRelativePath(match[1]!);
    const right = normalizeRepoRelativePath(match[2]!);
    if (left === null || right === null || left !== right) {
      return { ok: false, reason: `候选补丁路径非法或不一致：${line}` };
    }
    paths.add(right);
  }
  const sorted = [...paths].sort();
  if (sorted.length === 0) {
    return { ok: false, reason: "候选补丁未包含任何可交付文件路径。" };
  }
  return { ok: true, paths: sorted };
}

function normalizeExpectedChangedFiles(
  files: readonly string[],
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const normalized = new Set<string>();
  for (const raw of files) {
    const norm = normalizeRepoRelativePath(raw);
    if (norm === null) {
      return { ok: false, reason: `已验收候选文件清单包含非法路径：${raw}` };
    }
    normalized.add(norm);
  }
  return { ok: true, paths: [...normalized].sort() };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface GitTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly path: string;
}

async function listGitTreeEntries(
  repoDir: string,
  treeish: string,
  filterPaths: readonly string[],
  timeoutMs: number,
): Promise<Map<string, GitTreeEntry> | null> {
  const args = ["ls-tree", "-r", "-z", treeish, ...(filterPaths.length > 0 ? ["--", ...filterPaths] : [])];
  const res = await runSafeGit(repoDir, args, { timeoutMs, maxOutputBytes: 1024 * 1024 });
  if (!res.ok) return null;
  const map = new Map<string, GitTreeEntry>();
  const records = res.stdout.split("\0").filter((entry) => entry.length > 0);
  for (const rec of records) {
    const tabIdx = rec.indexOf("\t");
    if (tabIdx <= 0) return null;
    const meta = rec.slice(0, tabIdx).split(/\s+/);
    const relPath = rec.slice(tabIdx + 1);
    if (meta.length !== 3 || !FULL_SHA_RE.test(meta[2]!)) return null;
    map.set(relPath, {
      mode: meta[0]!,
      type: meta[1]!,
      oid: meta[2]!,
      path: relPath,
    });
  }
  return map;
}

async function verifyTreeDiffAgainstPolicyAndExpectedFiles(input: {
  readonly repoDir: string;
  readonly baselineTreeSha: string;
  readonly candidateTreeSha: string;
  readonly expectedPaths: readonly string[];
  readonly trustedAllowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly timeoutMs: number;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const diffTreeRes = await runSafeGit(
    input.repoDir,
    ["diff-tree", "--no-commit-id", "-r", "--name-only", "-z", input.baselineTreeSha, input.candidateTreeSha],
    { timeoutMs: input.timeoutMs, maxOutputBytes: 1024 * 1024 },
  );
  if (!diffTreeRes.ok) {
    return { ok: false, reason: `无法比对基线树与提交树差异：${redactText(diffTreeRes.stderr.trim())}` };
  }
  const actualChanged = diffTreeRes.stdout
    .split("\0")
    .filter((item) => item.length > 0)
    .sort();
  if (!stringArraysEqual(actualChanged, input.expectedPaths)) {
    return {
      ok: false,
      reason: `实际提交树变更文件清单与已验收候选不一致（期望：[${input.expectedPaths.join(", ")}]，实际：[${actualChanged.join(", ")}]），禁止交付。`,
    };
  }
  for (const relPath of actualChanged) {
    const policyCheck = isPathAllowedByPolicy(relPath, {
      allowedPaths: input.trustedAllowedPaths,
      forbiddenPaths: input.forbiddenPaths,
      protectedPaths: input.protectedPaths,
    });
    if (!policyCheck.allowed) {
      return { ok: false, reason: `实际提交树包含受限路径（${relPath}）：${policyCheck.reason}` };
    }
  }
  const treeEntries = await listGitTreeEntries(input.repoDir, input.candidateTreeSha, actualChanged, input.timeoutMs);
  if (treeEntries === null) {
    return { ok: false, reason: "无法读取提交树文件对象清单。" };
  }
  for (const [relPath, entry] of treeEntries.entries()) {
    if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
      return {
        ok: false,
        reason: `实际提交树包含非普通文件或符号链接条目（${relPath}: ${entry.mode} ${entry.type}），禁止交付。`,
      };
    }
  }
  return { ok: true };
}

async function prepareCandidateTempRepo(
  input: MaterializeCandidateTreeInput,
): Promise<MaterializedCandidateTreeResult> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "sf-dlv-work-"));
  const timeoutMs = input.timeoutMs ?? 15_000;
  try {
    const extracted = extractPatchTouchedPaths(input.patchText);
    if (!extracted.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha: null,
        verifiedFiles: [],
        error: extracted.reason,
      };
    }
    const patchPaths = extracted.paths;
    if (input.expectedChangedFiles !== undefined) {
      const normExpected = normalizeExpectedChangedFiles(input.expectedChangedFiles);
      if (!normExpected.ok) {
        await rm(tempDir, { recursive: true, force: true });
        return {
          ok: false,
          treeSha: null,
          baselineTreeSha: null,
          verifiedFiles: [],
          error: normExpected.reason,
        };
      }
      if (!stringArraysEqual(patchPaths, normExpected.paths)) {
        await rm(tempDir, { recursive: true, force: true });
        return {
          ok: false,
          treeSha: null,
          baselineTreeSha: null,
          verifiedFiles: [],
          error: `已验收候选文件清单与补丁路径不一致（候选：[${normExpected.paths.join(", ")}]，补丁：[${patchPaths.join(", ")}]），禁止交付。`,
        };
      }
    }

    const cloneRes = await runSafeGit(
      os.tmpdir(),
      ["clone", "--template=", "--no-hardlinks", "--no-checkout", "--", input.repoRealPath, tempDir],
      { timeoutMs, allowFileProtocol: true },
    );
    if (!cloneRes.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha: null,
        verifiedFiles: [],
        error: `在隔离临时副本中克隆仓库失败：${redactText(cloneRes.stderr.trim() || "git clone failed")}`,
      };
    }
    const checkoutRes = await runSafeGit(tempDir, ["checkout", "--detach", input.baselineSha], { timeoutMs });
    if (!checkoutRes.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha: null,
        verifiedFiles: [],
        error: `无法在隔离临时副本中检出基线 ${input.baselineSha}：${redactText(checkoutRes.stderr.trim() || "checkout failed")}`,
      };
    }
    const baseTreeRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${input.baselineSha}^{tree}`], {
      timeoutMs,
    });
    const baselineTreeSha = baseTreeRes.ok ? baseTreeRes.stdout.trim() : null;
    if (baselineTreeSha === null || !FULL_SHA_RE.test(baselineTreeSha)) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha: null,
        verifiedFiles: [],
        error: "无法解析基线提交树 SHA。",
      };
    }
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
        verifiedFiles: [],
        error: `候选差异补丁无法干净重放到基线副本：${replay.reason}`,
      };
    }
    // Stage ONLY the explicit verified patch paths with --force so .gitignore never drops accepted candidate files.
    const addRes = await runSafeGit(tempDir, ["add", "--all", "--force", "--", ...patchPaths], { timeoutMs });
    if (!addRes.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        verifiedFiles: [],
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
        verifiedFiles: [],
        error: "无法计算已验证候选 Git 树 SHA。",
      };
    }
    if (treeSha === baselineTreeSha) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        verifiedFiles: [],
        error: "候选树与基线树完全一致，没有可交付的代码变更。",
      };
    }
    // Independently verify committed tree diff paths, path policy, and byte-for-byte file contents against replayed candidate.
    const diffVerify = await verifyTreeDiffAgainstPolicyAndExpectedFiles({
      repoDir: tempDir,
      baselineTreeSha,
      candidateTreeSha: treeSha,
      expectedPaths: patchPaths,
      trustedAllowedPaths: input.trustedAllowedPaths,
      forbiddenPaths: input.forbiddenPaths,
      protectedPaths: input.protectedPaths,
      timeoutMs,
    });
    if (!diffVerify.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        verifiedFiles: [],
        error: diffVerify.reason,
      };
    }
    const treeEntries = await listGitTreeEntries(tempDir, treeSha, patchPaths, timeoutMs);
    if (treeEntries === null) {
      await rm(tempDir, { recursive: true, force: true });
      return {
        ok: false,
        treeSha: null,
        baselineTreeSha,
        verifiedFiles: [],
        error: "无法读取暂存候选树对象用于内容核验。",
      };
    }
    for (const relPath of patchPaths) {
      const absFile = path.join(tempDir, ...relPath.split("/"));
      const treeEntry = treeEntries.get(relPath);
      if (existsSync(absFile)) {
        const st = await lstat(absFile);
        if (st.isSymbolicLink() || !st.isFile()) {
          await rm(tempDir, { recursive: true, force: true });
          return {
            ok: false,
            treeSha: null,
            baselineTreeSha,
            verifiedFiles: [],
            error: `重放候选包含非普通文件或符号链接：${relPath}`,
          };
        }
        if (treeEntry === undefined || treeEntry.type !== "blob" || (treeEntry.mode !== "100644" && treeEntry.mode !== "100755")) {
          await rm(tempDir, { recursive: true, force: true });
          return {
            ok: false,
            treeSha: null,
            baselineTreeSha,
            verifiedFiles: [],
            error: `实际提交树缺失已验收候选文件：${relPath}`,
          };
        }
        const diskBytes = await readFile(absFile);
        const expectedOid = computeGitBlobOid(diskBytes);
        if (treeEntry.oid !== expectedOid) {
          await rm(tempDir, { recursive: true, force: true });
          return {
            ok: false,
            treeSha: null,
            baselineTreeSha,
            verifiedFiles: [],
            error: `实际提交树中文件 ${relPath} 内容与已验收候选不一致（期望 blob ${expectedOid}，实际 ${treeEntry.oid}），禁止交付。`,
          };
        }
      } else if (treeEntry !== undefined) {
        await rm(tempDir, { recursive: true, force: true });
        return {
          ok: false,
          treeSha: null,
          baselineTreeSha,
          verifiedFiles: [],
          error: `已验收候选删除了文件 ${relPath}，但实际提交树仍残留该文件，禁止交付。`,
        };
      }
    }
    return { ok: true, treeSha, baselineTreeSha, verifiedFiles: patchPaths, error: null, tempDir };
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    return {
      ok: false,
      treeSha: null,
      baselineTreeSha: null,
      verifiedFiles: [],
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
    verifiedFiles: result.verifiedFiles,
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
    const parentOverride = input.testHooks?.overrideCommitParentSha
      ? input.testHooks.overrideCommitParentSha(input.baselineSha)
      : input.baselineSha;
    const parentShas = Array.isArray(parentOverride) ? parentOverride : [parentOverride];
    const parentArgs = parentShas.flatMap((sha) => ["-p", sha]);
    const commitRes = await runSafeGit(
      tempDir,
      ["commit-tree", treeForCommit, ...parentArgs],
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
    const verifyParentsRes = await runSafeGit(tempDir, ["rev-list", "--parents", "-n", "1", commitSha], {
      timeoutMs: input.timeoutMs ?? 15_000,
    });
    const parentTokens = verifyParentsRes.ok
      ? verifyParentsRes.stdout.trim().split(/\s+/).filter((item) => item.length > 0)
      : [];
    if (parentTokens.length !== 2 || parentTokens[0] !== commitSha || parentTokens[1] !== input.baselineSha) {
      throw new Error(
        `生成的提交父基线必须唯一匹配基线提交（期望唯一父提交 ${input.baselineSha}，实际 ${parentTokens.slice(1).join(", ") || "none"}），已中止推送。`,
      );
    }
    const verifyMsgRes = await runSafeGit(tempDir, ["log", "-1", "--format=%B", commitSha], {
      timeoutMs: input.timeoutMs ?? 15_000,
    });
    const actualCommitMsg = verifyMsgRes.ok ? verifyMsgRes.stdout.replace(/\r\n/g, "\n").trim() : "";
    const expectedCommitMsg = input.commitMessage.replace(/\r\n/g, "\n").trim();
    if (actualCommitMsg !== expectedCommitMsg) {
      throw new Error("生成的提交信息与确认快照不一致，已中止推送。");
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
    const bundleRelPath = toRelativeEvidencePath("deliveries", `${input.deliveryId}/commit.bundle`);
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
  readonly expectedCommitMessage?: string;
  readonly expectedChangedFiles?: readonly string[];
  readonly trustedAllowedPaths?: readonly string[];
  readonly forbiddenPaths?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly timeoutMs?: number;
}): Promise<string> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "sf-dlv-retry-"));
  const timeoutMs = input.timeoutMs ?? 15_000;
  try {
    const cloneRes = await runSafeGit(
      os.tmpdir(),
      ["clone", "--template=", "--no-hardlinks", "--no-checkout", "--", input.repoRealPath, tempDir],
      { timeoutMs, allowFileProtocol: true },
    );
    if (!cloneRes.ok) {
      throw new Error(`重建重试临时仓库失败：${redactText(cloneRes.stderr.trim())}`);
    }
    const verifyBundleRes = await runSafeGit(tempDir, ["bundle", "verify", input.bundleAbsPath], { timeoutMs });
    if (!verifyBundleRes.ok) {
      throw new Error(`持久化提交包完整性校验失败：${redactText(verifyBundleRes.stderr.trim() || "git bundle verify failed")}`);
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
    const parentsRes = await runSafeGit(tempDir, ["rev-list", "--parents", "-n", "1", restoredSha], { timeoutMs });
    const parentTokens = parentsRes.ok
      ? parentsRes.stdout.trim().split(/\s+/).filter((item) => item.length > 0)
      : [];
    if (parentTokens.length !== 2 || parentTokens[0] !== restoredSha || parentTokens[1] !== input.baselineSha) {
      throw new Error("持久化提交包的父基线校验失败，禁止重推。");
    }
    if (input.expectedCommitMessage !== undefined) {
      const msgRes = await runSafeGit(tempDir, ["log", "-1", "--format=%B", restoredSha], { timeoutMs });
      const actualMsg = msgRes.ok ? msgRes.stdout.replace(/\r\n/g, "\n").trim() : "";
      if (actualMsg !== input.expectedCommitMessage.replace(/\r\n/g, "\n").trim()) {
        throw new Error("持久化提交包的提交信息与记录不一致，禁止重推。");
      }
    }
    if (input.expectedChangedFiles !== undefined && input.trustedAllowedPaths !== undefined) {
      const baseTreeRes = await runSafeGit(tempDir, ["rev-parse", "--verify", `${input.baselineSha}^{tree}`], { timeoutMs });
      const baselineTreeSha = baseTreeRes.ok ? baseTreeRes.stdout.trim() : "";
      if (!FULL_SHA_RE.test(baselineTreeSha)) {
        throw new Error("无法解析基线树 SHA 用于重推前提交树核验。");
      }
      const normExpected = normalizeExpectedChangedFiles(input.expectedChangedFiles);
      if (!normExpected.ok) {
        throw new Error(normExpected.reason);
      }
      const diffVerify = await verifyTreeDiffAgainstPolicyAndExpectedFiles({
        repoDir: tempDir,
        baselineTreeSha,
        candidateTreeSha: input.expectedCandidateTreeSha,
        expectedPaths: normExpected.paths,
        trustedAllowedPaths: input.trustedAllowedPaths,
        forbiddenPaths: input.forbiddenPaths ?? [],
        protectedPaths: input.protectedPaths ?? [],
        timeoutMs,
      });
      if (!diffVerify.ok) {
        throw new Error(diffVerify.reason);
      }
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
  | { readonly outcome: "post_push_remote_changed"; readonly remoteHeadSha: string | null; readonly remoteReachable: boolean; readonly reason: string }
  | { readonly outcome: "unknown"; readonly remoteHeadSha: string | null; readonly remoteReachable: boolean; readonly reason: string };

function isPreWritePushRejection(stderr: string): boolean {
  return /(?:stale info|\[rejected\]|already exists|non-fast-forward|fetch first|cannot lock ref)/i.test(stderr);
}

export async function pushCommitConditionalCreate(input: {
  readonly tempRepoDir: string;
  readonly remoteTarget: string;
  readonly commitSha: string;
  readonly targetRef: string;
  readonly readTimeoutMs?: number;
  readonly pushTimeoutMs?: number;
  readonly expectedFingerprint: string;
  readonly credential?: DeliveryCredentialRef;
  readonly credentialEnv?: Readonly<Record<string, string | undefined>>;
  readonly beforeDispatch: () => Promise<void>;
  readonly assertCanPush: () => void;
  readonly testHooks?: GitDelivererTestHooks;
}): Promise<ConditionalPushResult> {
  const protoCheck = validateCredentialForRemoteUrl(input.credential, input.remoteTarget);
  if (!protoCheck.ok) {
    throw new GitDeliveryError(403, protoCheck.code, protoCheck.reason);
  }
  const isLocalRemote = protoCheck.protocol === "local";
  const preCheck = await lsRemoteBranchHead(input.remoteTarget, input.targetRef, {
    cwd: input.tempRepoDir,
    expectedFingerprint: input.expectedFingerprint,
    timeoutMs: input.readTimeoutMs ?? 15_000,
    allowFileProtocol: isLocalRemote,
    ...(input.credential !== undefined ? { credential: input.credential } : {}),
    ...(input.credentialEnv !== undefined ? { credentialEnv: input.credentialEnv } : {}),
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
  await input.testHooks?.afterPushPreCheck?.({
    targetRef: input.targetRef,
    commitSha: input.commitSha,
    remoteTarget: input.remoteTarget,
  });
  // Conditional create only: --force-with-lease=<ref>: requires remote ref to be absent.
  // Never pass --force / -f / +refspec so existing branches can never be overwritten.
  const localEnv = path.isAbsolute(input.remoteTarget)
    ? await localReceiveEnv(input.tempRepoDir, input.expectedFingerprint, input.targetRef, input.commitSha)
    : null;
  await input.beforeDispatch();
  const blocker = await localRefBlocker(input.remoteTarget, input.targetRef, input.readTimeoutMs ?? 15_000, input.expectedFingerprint);
  if (blocker) throw new GitDeliveryError(409, "delivery_snapshot_changed", blocker);
  let pushSecrets: readonly string[] = [];
  const pushRes = await withGitCredentialEnv(
    input.credential,
    input.credentialEnv,
    async (cred) => {
      pushSecrets = cred.secrets;
      input.assertCanPush();
      const mergedEnv: Record<string, string> = {
        ...cred.env,
        ...(localEnv ?? {}),
      };
      return await runSafeGit(
        input.tempRepoDir,
        [
          "push",
          "--atomic",
          "--no-follow-tags",
          ...(localEnv ? ['--receive-pack="$SF_RECEIVER"'] : []),
          `--force-with-lease=${input.targetRef}:`,
          "--",
          input.remoteTarget,
          `${input.commitSha}:${input.targetRef}`,
        ],
        {
          ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
          timeoutMs: input.pushTimeoutMs ?? 30_000,
          allowFileProtocol: isLocalRemote,
          hardenNetworkTransfer: true,
        },
      );
    },
    input.remoteTarget,
  );
  await input.testHooks?.afterPushBeforePostCheck?.({
    timedOut: pushRes.timedOut,
    targetRef: input.targetRef,
    commitSha: input.commitSha,
    remoteTarget: input.remoteTarget,
  });

  const postCheck = await lsRemoteBranchHead(input.remoteTarget, input.targetRef, {
    cwd: input.tempRepoDir,
    expectedFingerprint: input.expectedFingerprint,
    timeoutMs: input.readTimeoutMs ?? 15_000,
    allowFileProtocol: isLocalRemote,
    ...(input.credential !== undefined ? { credential: input.credential } : {}),
    ...(input.credentialEnv !== undefined ? { credentialEnv: input.credentialEnv } : {}),
  });
  if (postCheck.reachable && postCheck.exists && postCheck.headSha === input.commitSha) {
    return { outcome: "pushed", remoteHeadSha: postCheck.headSha };
  }
  // Case 1: git push actually succeeded (exit 0), but post-check sees a different SHA or missing branch.
  // Remote was already written/mutated after our push -> MUST preserve original commit in needs_inspection (never regenerate commit).
  if (pushRes.ok) {
    const detail = postCheck.reachable
      ? postCheck.exists && postCheck.headSha !== null
        ? `推送已返回成功，但核验发现远端分支 ${input.targetRef} 已变为其他提交（${postCheck.headSha.slice(0, 12)}，原提交 ${input.commitSha.slice(0, 12)}）。已保留原提交并转入待核查，禁止重新生成提交。`
        : `推送已返回成功，但核验发现远端分支 ${input.targetRef} 已不存在（可能被远端变更或删除）。已保留原提交并转入待核查，禁止重新生成提交。`
      : `推送已返回成功，但推送后核验远端分支失败：${postCheck.error ?? "remote unreachable"}`;
    return {
      outcome: postCheck.reachable ? "post_push_remote_changed" : "unknown",
      remoteHeadSha: postCheck.headSha,
      remoteReachable: postCheck.reachable,
      reason: detail,
    };
  }
  // Case 2: git push cleanly failed BEFORE writing (exitConfirmed, not timedOut, non-zero exit + pre-write ref rejection)
  // AND post-check confirms a conflicting SHA occupies the branch -> safe pre-write branch conflict.
  if (
    pushRes.exitConfirmed &&
    !pushRes.timedOut &&
    pushRes.exitCode !== 0 &&
    isPreWritePushRejection(pushRes.stderr) &&
    postCheck.reachable &&
    postCheck.exists &&
    postCheck.headSha !== null &&
    postCheck.headSha !== input.commitSha
  ) {
    return {
      outcome: "branch_conflict",
      remoteHeadSha: postCheck.headSha,
      reason: `远端分支 ${input.targetRef} 已被其他提交占用（${postCheck.headSha.slice(0, 12)}），已拒绝覆盖。`,
    };
  }
  // Case 3: push timed out or exit unconfirmed or non-pre-write failure, yet remote has a different SHA ->
  // cannot prove zero write occurred; preserve original commit in needs_inspection.
  if (postCheck.reachable && postCheck.exists && postCheck.headSha !== null && postCheck.headSha !== input.commitSha) {
    return {
      outcome: "post_push_remote_changed",
      remoteHeadSha: postCheck.headSha,
      remoteReachable: true,
      reason: `推送结果未确认，且远端分支 ${input.targetRef} 当前指向其他提交（${postCheck.headSha.slice(0, 12)}，原提交 ${input.commitSha.slice(0, 12)}）。已保留原提交并转入待核查，禁止重新生成提交。`,
    };
  }
  const stderrSummary = redactText(pushRes.stderr.trim() || (pushRes.timedOut ? "git push 超时" : "git push 失败"), pushSecrets);
  return {
    outcome: "unknown",
    remoteHeadSha: postCheck.headSha,
    remoteReachable: postCheck.reachable,
    reason: `推送未能确认完成：${stderrSummary}`,
  };
}
