import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  DeliveryCredentialMode,
  DeliveryCredentialStatusView,
  DeliveryHostAuthorizationView,
} from "../../shared/contracts/delivery.js";
import type { AdapterInternalHooks } from "../adapters/adapter.js";
import type { ProjectProfileOfflineRoleProvider } from "../verification/projectProfileVerifier.js";
import { redactText } from "../security/redaction.js";
import { isRecord, type AgentRole } from "../types.js";
import { parseIsolatedTaskConstraints } from "../workspace/pathPolicy.js";

export const V05D_SUPERVISED_HOST_AUTH_SCHEMA = "v05d-supervised-host-auth.1" as const;

// Freeze the canonical test scope without exposing a local path in task records.
export function supervisedBareRootDigest(root: string | undefined): string | null {
  if (!root?.trim()) return null;
  try {
    const dir = realpathSync(root.trim());
    const relative = path.relative(realpathSync(os.tmpdir()), dir);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) ||
        path.isAbsolute(relative) || !statSync(dir).isDirectory()) return null;
    return createHash("sha256").update(dir).digest("hex");
  } catch {
    return null;
  }
}

export function hasMatchingFakeCliScope(snapshot: Readonly<Record<string, unknown>>,
  policy: { readonly mode?: string; readonly allowedBareRemoteRoot?: string } | undefined): boolean {
  const frozen = snapshot["supervisedHostAuth"];
  if (snapshot["sourceMode"] !== "fake_cli" || frozen === undefined) return true;
  if (policy?.mode !== "local_bare_test_remote" || !frozen || typeof frozen !== "object") return false;
  const digest = supervisedBareRootDigest(policy.allowedBareRemoteRoot);
  return digest !== null && "bareRootDigest" in frozen && frozen.bareRootDigest === digest;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const HTTPS_TOKEN_ENV_RE = /^(?:SOLOFORGE_)?GIT_[A-Z0-9_]{2,100}$/;
const SSH_KEY_ENV_RE = /^(?:SOLOFORGE_)?GIT_SSH_[A-Z0-9_]{2,100}$/;
const SAFE_USERNAME_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SAFE_OPERATOR_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._@-]{0,63}$/u;
const FORBIDDEN_SECRET_VALUE_RE =
  /^(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|AIza|eyJ|-----BEGIN|https?:\/\/|ssh:\/\/|file:\/\/)/i;
const SENSITIVE_QUERY_KEY_RE = /(?:token|pass|password|passwd|secret|key|auth|sig|signature|credential)/i;
const SCP_SSH_URL_RE = /^([^@\s/]+)@([^:/\s]+):(.+)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SHELL_UNSAFE_PATH_RE = /[\r\n\0`$|&;<>()'"]/;
const PEM_INLINE_RE = /-----BEGIN[ A-Z0-9_-]*PRIVATE KEY-----/i;

export interface DeliveryCredentialRef {
  readonly mode: DeliveryCredentialMode;
  /**
   * Dedicated environment variable name holding either:
   * - an HTTPS token (`mode: "https_token_env"`, matches `/^(?:SOLOFORGE_)?GIT_[A-Z0-9_]{2,100}$/`)
   * - a local SSH private key file path (`mode: "ssh_key_env"`, matches `/^(?:SOLOFORGE_)?GIT_SSH_[A-Z0-9_]{2,100}$/`)
   * Plaintext secrets are strictly rejected.
   */
  readonly envVarName?: string;
  /** Optional non-secret username for HTTPS askpass (default: "x-access-token"). */
  readonly username?: string;
  /** Optional dedicated env var name pointing to an SSH known_hosts file path (`mode: "ssh_key_env"`). */
  readonly sshKnownHostsEnvVar?: string;
}

export type SupervisedDeliveryExecutionConfig =
  | {
      readonly kind: "real_cli";
      readonly external?: import("../roles/executor.js").ExternalOptions;
      readonly envSources?: Partial<Record<AgentRole, NodeJS.ProcessEnv>>;
      readonly commandTimeoutMs?: number;
      readonly casesTimeoutMs?: number;
      readonly extraEnv?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "fake_cli";
      readonly external?: import("../roles/executor.js").ExternalOptions;
      readonly testHooks?: Readonly<Record<AgentRole, AdapterInternalHooks>>;
      readonly envSources?: Partial<Record<AgentRole, NodeJS.ProcessEnv>>;
      readonly roleProvider?: ProjectProfileOfflineRoleProvider;
      readonly commandTimeoutMs?: number;
      readonly casesTimeoutMs?: number;
      readonly extraEnv?: Readonly<Record<string, string>>;
    };

export interface SupervisedDeliveryHostOptions {
  /** Must be explicitly true to authorize supervised_delivery creation and execution. Default: false. */
  readonly enabled: boolean;
  /** Explicit non-empty allowlist of registered project IDs permitted for supervised_delivery (no wildcards). */
  readonly allowedProjectIds: readonly string[];
  /** Project-specific grants issued by the operator, never supplied by a task. */
  readonly scriptProjectIds?: readonly string[];
  readonly outboundProjectIds?: readonly string[];
  /** Operator or trusted host identifier granting authorization. */
  readonly authorizedBy?: string;
  /** ISO timestamp when authorization was granted. */
  readonly authorizedAt?: string;
  /** Live revocation check evaluated before preview, create, resume, delivery preview, execute, push, and retry-push. */
  readonly isRevoked?: () => boolean;
  /** Optional live revocation diagnostic message. */
  readonly revocationReason?: () => string | null;
  /** Trusted host execution backend for supervised_delivery tasks. Never injectable from HTTP/browser requests. */
  readonly execution?: SupervisedDeliveryExecutionConfig;
}

export interface AllowedFingerprintsValidation {
  readonly ok: boolean;
  readonly fingerprints: readonly string[];
  readonly error: string | null;
}

export function validateAllowedRemoteFingerprints(
  raw: readonly string[] | undefined,
): AllowedFingerprintsValidation {
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      fingerprints: [],
      error: "authorized_remote 模式必须配置非空的精确 remoteFingerprint（64 位十六进制 SHA-256）白名单，禁止空列表或通配符。",
    };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, fingerprints: [], error: "remoteFingerprint 白名单条目必须是字符串。" };
    }
    const trimmed = item.trim().toLowerCase();
    if (trimmed === "*" || trimmed.includes("*") || !SHA256_HEX_RE.test(trimmed)) {
      return {
        ok: false,
        fingerprints: [],
        error: `remoteFingerprint 白名单条目无效（禁止通配符或非 64 位 SHA-256 指纹）：${redactText(item.slice(0, 32))}`,
      };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return { ok: true, fingerprints: normalized, error: null };
}

export function hasPlaintextCredentialInRemoteUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const scheme = parsed.protocol.toLowerCase();
      if (scheme === "ssh:") {
        if (parsed.password.length > 0) return true;
        const decodedUser = parsed.username ? decodeURIComponent(parsed.username) : "";
        if (decodedUser.length > 0 && FORBIDDEN_SECRET_VALUE_RE.test(decodedUser)) return true;
      } else if (scheme === "http:" || scheme === "https:" || scheme === "git:" || scheme === "ftp:" || scheme === "ftps:") {
        if (parsed.username.length > 0 || parsed.password.length > 0) return true;
      }
      for (const key of parsed.searchParams.keys()) {
        if (SENSITIVE_QUERY_KEY_RE.test(key)) return true;
      }
      return false;
    } catch {
      if (/\/\/[^@/?#]+@/.test(trimmed)) return true;
      if (/[?&][^=&#]*?(?:token|pass|secret|key|auth|sig|credential)[^=&#]*=/i.test(trimmed)) return true;
      return false;
    }
  }
  const scpMatch = SCP_SSH_URL_RE.exec(trimmed);
  if (scpMatch !== null) {
    const rawUserPart = scpMatch[1]!;
    if (rawUserPart.includes(":")) return true;
    if (FORBIDDEN_SECRET_VALUE_RE.test(rawUserPart)) return true;
  }
  return false;
}

export interface ValidatedDeliveryCredential {
  readonly ok: boolean;
  readonly code: string | null;
  readonly status: DeliveryCredentialStatusView;
  readonly secrets: readonly string[];
  readonly httpsToken?: string;
  readonly httpsUsername?: string;
  readonly sshKeyPath?: string;
  readonly sshKnownHostsPath?: string;
}

export function validateDeliveryCredentialRef(
  ref: DeliveryCredentialRef | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ValidatedDeliveryCredential {
  if (ref === undefined || ref.mode === "none") {
    return {
      ok: true,
      code: null,
      status: {
        mode: "none",
        configured: false,
        envVarName: null,
        diagnostic: null,
      },
      secrets: [],
    };
  }
  if (ref.mode !== "https_token_env" && ref.mode !== "ssh_key_env") {
    return {
      ok: false,
      code: "delivery_credential_invalid",
      status: {
        mode: "none",
        configured: false,
        envVarName: null,
        diagnostic: `不支持的交付凭据模式：${String(ref.mode)}`,
      },
      secrets: [],
    };
  }
  const rawEnvName = typeof ref.envVarName === "string" ? ref.envVarName.trim() : "";
  if (rawEnvName.length === 0) {
    return {
      ok: false,
      code: "delivery_credential_invalid",
      status: {
        mode: ref.mode,
        configured: false,
        envVarName: null,
        diagnostic: "交付凭据必须指定专用环境变量名，禁止明文凭据。",
      },
      secrets: [],
    };
  }
  if (FORBIDDEN_SECRET_VALUE_RE.test(rawEnvName) || CONTROL_CHAR_RE.test(rawEnvName)) {
    return {
      ok: false,
      code: "delivery_plaintext_credential_forbidden",
      status: {
        mode: ref.mode,
        configured: false,
        envVarName: null,
        diagnostic: "检测到疑似明文密钥或 URL 作为凭据字段传入，严禁明文凭据，必须传入环境变量名。",
      },
      secrets: [],
    };
  }

  if (ref.mode === "https_token_env") {
    if (!HTTPS_TOKEN_ENV_RE.test(rawEnvName)) {
      return {
        ok: false,
        code: "delivery_credential_invalid",
        status: {
          mode: "https_token_env",
          configured: false,
          envVarName: null,
          diagnostic: "HTTPS 交付令牌环境变量名必须匹配 ^(?:SOLOFORGE_)?GIT_[A-Z0-9_]{2,100}$，禁止传入明文凭据。",
        },
        secrets: [],
      };
    }
    const username = ref.username !== undefined ? ref.username.trim() : "x-access-token";
    if (
      username.length === 0 ||
      !SAFE_USERNAME_RE.test(username) ||
      FORBIDDEN_SECRET_VALUE_RE.test(username) ||
      redactText(username) !== username
    ) {
      return {
        ok: false,
        code: "delivery_plaintext_credential_forbidden",
        status: {
          mode: "https_token_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: "HTTPS 交付用户名非法或疑似包含明文凭据。",
        },
        secrets: [],
      };
    }
    const rawToken = env[rawEnvName];
    if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
      return {
        ok: false,
        code: "delivery_credential_missing",
        status: {
          mode: "https_token_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: `环境变量 ${rawEnvName} 未设置或为空，无法执行受控远端认证。`,
        },
        secrets: [],
      };
    }
    const token = rawToken.trim();
    if (CONTROL_CHAR_RE.test(token) || token.length < 4 || token.length > 512) {
      return {
        ok: false,
        code: "delivery_credential_invalid",
        status: {
          mode: "https_token_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: `环境变量 ${rawEnvName} 的凭据格式非法（长度须为 4-512 且不得包含控制字符）。`,
        },
        secrets: [token],
      };
    }
    return {
      ok: true,
      code: null,
      status: {
        mode: "https_token_env",
        configured: true,
        envVarName: rawEnvName,
        diagnostic: null,
      },
      secrets: [token],
      httpsToken: token,
      httpsUsername: username,
    };
  }

  // ssh_key_env
  if (!SSH_KEY_ENV_RE.test(rawEnvName)) {
    return {
      ok: false,
      code: "delivery_credential_invalid",
      status: {
        mode: "ssh_key_env",
        configured: false,
        envVarName: null,
        diagnostic: "SSH 密钥路径环境变量名必须匹配 ^(?:SOLOFORGE_)?GIT_SSH_[A-Z0-9_]{2,100}$，禁止传入明文私钥。",
      },
      secrets: [],
    };
  }
  const rawKeyPath = env[rawEnvName];
  if (typeof rawKeyPath !== "string" || rawKeyPath.trim().length === 0) {
    return {
      ok: false,
      code: "delivery_credential_missing",
      status: {
        mode: "ssh_key_env",
        configured: false,
        envVarName: rawEnvName,
        diagnostic: `环境变量 ${rawEnvName} 未设置或为空，无法定位 SSH 密钥文件。`,
      },
      secrets: [],
    };
  }
  const keyPath = rawKeyPath.trim();
  if (PEM_INLINE_RE.test(keyPath) || keyPath.includes("\n") || keyPath.includes("\r")) {
    return {
      ok: false,
      code: "delivery_plaintext_credential_forbidden",
      status: {
        mode: "ssh_key_env",
        configured: false,
        envVarName: rawEnvName,
        diagnostic: `环境变量 ${rawEnvName} 禁止直接存放明文私钥内容，必须为受保护私钥文件路径。`,
      },
      secrets: [keyPath],
    };
  }
  if (SHELL_UNSAFE_PATH_RE.test(keyPath) || CONTROL_CHAR_RE.test(keyPath) || !path.isAbsolute(keyPath)) {
    return {
      ok: false,
      code: "delivery_credential_invalid",
      status: {
        mode: "ssh_key_env",
        configured: false,
        envVarName: rawEnvName,
        diagnostic: `环境变量 ${rawEnvName} 必须指向不含特殊 shell 字符的绝对文件路径。`,
      },
      secrets: [],
    };
  }
  if (!existsSync(keyPath)) {
    return {
      ok: false,
      code: "delivery_credential_missing",
      status: {
        mode: "ssh_key_env",
        configured: false,
        envVarName: rawEnvName,
        diagnostic: `环境变量 ${rawEnvName} 指定的 SSH 密钥文件不存在。`,
      },
      secrets: [],
    };
  }
  try {
    if (!statSync(keyPath).isFile()) {
      return {
        ok: false,
        code: "delivery_credential_invalid",
        status: {
          mode: "ssh_key_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: `环境变量 ${rawEnvName} 指向的路径不是普通文件。`,
        },
        secrets: [],
      };
    }
  } catch {
    return {
      ok: false,
      code: "delivery_credential_invalid",
      status: {
        mode: "ssh_key_env",
        configured: false,
        envVarName: rawEnvName,
        diagnostic: `无法读取环境变量 ${rawEnvName} 指定的 SSH 密钥文件状态。`,
      },
      secrets: [],
    };
  }

  let knownHostsPath: string | undefined;
  if (ref.sshKnownHostsEnvVar !== undefined) {
    const khVar = ref.sshKnownHostsEnvVar.trim();
    if (!SSH_KEY_ENV_RE.test(khVar)) {
      return {
        ok: false,
        code: "delivery_credential_invalid",
        status: {
          mode: "ssh_key_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: "sshKnownHostsEnvVar 必须匹配 ^(?:SOLOFORGE_)?GIT_SSH_[A-Z0-9_]{2,100}$。",
        },
        secrets: [],
      };
    }
    const rawKh = env[khVar];
    if (typeof rawKh !== "string" || rawKh.trim().length === 0) {
      return {
        ok: false,
        code: "delivery_credential_missing",
        status: {
          mode: "ssh_key_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: `环境变量 ${khVar} 未设置，无法定位 SSH known_hosts 文件。`,
        },
        secrets: [],
      };
    }
    const khPath = rawKh.trim();
    if (
      SHELL_UNSAFE_PATH_RE.test(khPath) ||
      CONTROL_CHAR_RE.test(khPath) ||
      !path.isAbsolute(khPath) ||
      !existsSync(khPath) ||
      !statSync(khPath).isFile()
    ) {
      return {
        ok: false,
        code: "delivery_credential_invalid",
        status: {
          mode: "ssh_key_env",
          configured: false,
          envVarName: rawEnvName,
          diagnostic: `环境变量 ${khVar} 指向的 SSH known_hosts 文件无效或不存在。`,
        },
        secrets: [],
      };
    }
    knownHostsPath = khPath;
  }

  return {
    ok: true,
    code: null,
    status: {
      mode: "ssh_key_env",
      configured: true,
      envVarName: rawEnvName,
      diagnostic: null,
    },
    secrets: [],
    sshKeyPath: keyPath,
    ...(knownHostsPath !== undefined ? { sshKnownHostsPath: knownHostsPath } : {}),
  };
}

export type RemoteProtocolKind = "https" | "http" | "ssh" | "other_network" | "local";

export function classifyRemoteProtocol(rawUrl: string): RemoteProtocolKind {
  const trimmed = rawUrl.trim();
  if (/^https:\/\//i.test(trimmed)) return "https";
  if (/^http:\/\//i.test(trimmed)) return "http";
  if (/^ssh:\/\//i.test(trimmed) || SCP_SSH_URL_RE.test(trimmed)) return "ssh";
  if (/^(?:git|ftps?):\/\//i.test(trimmed)) return "other_network";
  return "local";
}

export function extractHttpsExpectedHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== "https:" || parsed.hostname.length === 0) return null;
    const host = parsed.host.toLowerCase();
    if (host.length === 0 || CONTROL_CHAR_RE.test(host) || /[\s'"/\\]/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

export type CredentialProtocolCheck =
  | {
      readonly ok: true;
      readonly protocol: RemoteProtocolKind;
      readonly expectedHttpsHost?: string;
    }
  | {
      readonly ok: false;
      readonly code: "delivery_credential_protocol_mismatch";
      readonly protocol: RemoteProtocolKind;
      readonly reason: string;
    };

export function validateCredentialForRemoteUrl(
  ref: DeliveryCredentialRef | undefined,
  rawUrl: string,
): CredentialProtocolCheck {
  const protocol = classifyRemoteProtocol(rawUrl);
  if (ref === undefined || ref.mode === "none") {
    return { ok: true, protocol };
  }
  if (ref.mode === "https_token_env") {
    if (protocol !== "https") {
      return {
        ok: false,
        code: "delivery_credential_protocol_mismatch",
        protocol,
        reason:
          protocol === "http"
            ? "严禁将 HTTPS 交付令牌（https_token_env）用于明文 http:// 远端，仅允许 https:// 远端。"
            : `凭据模式 https_token_env 与远端协议（${protocol}）不匹配，仅允许用于 https:// 远端。`,
      };
    }
    const expectedHttpsHost = extractHttpsExpectedHost(rawUrl);
    if (expectedHttpsHost === null) {
      return {
        ok: false,
        code: "delivery_credential_protocol_mismatch",
        protocol,
        reason: "无法解析 HTTPS 远端主机名，拒绝挂载凭据。",
      };
    }
    return { ok: true, protocol, expectedHttpsHost };
  }
  if (ref.mode === "ssh_key_env") {
    if (protocol !== "ssh") {
      return {
        ok: false,
        code: "delivery_credential_protocol_mismatch",
        protocol,
        reason: `凭据模式 ssh_key_env 与远端协议（${protocol}）不匹配，仅允许用于 ssh:// 或 SCP 形式 SSH 远端。`,
      };
    }
    return { ok: true, protocol };
  }
  return {
    ok: false,
    code: "delivery_credential_protocol_mismatch",
    protocol,
    reason: `不支持的交付凭据模式：${String(ref.mode)}`,
  };
}

export function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function withGitCredentialEnv<T>(
  ref: DeliveryCredentialRef | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  fn: (ctx: { readonly env: Readonly<Record<string, string>>; readonly secrets: readonly string[] }) => Promise<T>,
  remoteTarget?: string,
): Promise<T> {
  if (ref === undefined || ref.mode === "none") {
    return await fn({ env: {}, secrets: [] });
  }
  if (typeof remoteTarget !== "string" || remoteTarget.trim().length === 0) {
    throw new Error("挂载 Git 交付凭据必须明确绑定目标远端地址（remoteTarget），禁止无作用域凭据注入。");
  }
  const protoCheck = validateCredentialForRemoteUrl(ref, remoteTarget);
  if (!protoCheck.ok) {
    throw new Error(protoCheck.reason);
  }
  const checked = validateDeliveryCredentialRef(ref, env ?? process.env);
  if (!checked.ok) {
    throw new Error(checked.status.diagnostic ?? "Git 交付凭据校验失败。");
  }
  if (ref.mode === "https_token_env" && checked.httpsToken !== undefined) {
    const expectedHost = protoCheck.expectedHttpsHost;
    if (expectedHost === undefined || expectedHost.length === 0) {
      throw new Error("无法解析 HTTPS 远端主机名，拒绝挂载凭据。");
    }
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "sf-git-askpass-"));
    const scriptPath = path.join(tempDir, "askpass.sh");
    // Secret is NEVER written to disk; it is read exclusively from the scoped child process env
    // and is only emitted when Git's prompt matches the exact expected https:// host.
    const script =
      "#!/bin/sh\n" +
      'prompt="$1"\n' +
      'expected_host="$SOLOFORGE_GIT_ASKPASS_EXPECTED_HOST"\n' +
      "quote=\"'\"\n" +
      'case "$prompt" in\n' +
      '  "Username for ${quote}https://"*|"Password for ${quote}https://"*) ;;\n' +
      '  *) exit 1 ;;\n' +
      'esac\n' +
      'after="${prompt#*"$quote"https://}"\n' +
      'url_rest="${after%%"$quote"*}"\n' +
      'if [ "$after" = "$prompt" ] || [ "$url_rest" = "$after" ]; then exit 1; fi\n' +
      'authority="${url_rest%%/*}"\n' +
      'host_only="${authority##*@}"\n' +
      "host_lower=$(printf '%s' \"$host_only\" | LC_ALL=C tr 'A-Z' 'a-z')\n" +
      'host_lower="${host_lower%:443}"\n' +
      'if [ -z "$expected_host" ] || [ "$host_lower" != "$expected_host" ]; then\n' +
      "  exit 1\n" +
      "fi\n" +
      'case "$prompt" in\n' +
      "  Username*) printf '%s\\n' \"$SOLOFORGE_GIT_ASKPASS_USER\" ;;\n" +
      "  Password*) printf '%s\\n' \"$SOLOFORGE_GIT_ASKPASS_SECRET\" ;;\n" +
      "  *) exit 1 ;;\n" +
      "esac\n";
    try {
      await writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });
      await chmod(scriptPath, 0o700);
      return await fn({
        env: {
          GIT_ASKPASS: scriptPath,
          GIT_TERMINAL_PROMPT: "0",
          SOLOFORGE_GIT_ASKPASS_EXPECTED_HOST: expectedHost,
          SOLOFORGE_GIT_ASKPASS_USER: checked.httpsUsername ?? "x-access-token",
          SOLOFORGE_GIT_ASKPASS_SECRET: checked.httpsToken,
        },
        secrets: checked.secrets,
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (ref.mode === "ssh_key_env" && checked.sshKeyPath !== undefined) {
    const sshArgs = [
      "ssh",
      "-i",
      quotePosixShellArg(checked.sshKeyPath),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
    ];
    if (checked.sshKnownHostsPath !== undefined) {
      sshArgs.push("-o", quotePosixShellArg(`UserKnownHostsFile="${checked.sshKnownHostsPath}"`));
    }
    return await fn({
      env: {
        GIT_SSH_COMMAND: sshArgs.join(" "),
        GIT_TERMINAL_PROMPT: "0",
      },
      secrets: checked.secrets,
    });
  }
  return await fn({ env: {}, secrets: checked.secrets });
}

export interface SupervisedHostAuthEvaluation {
  readonly authorized: boolean;
  readonly enabled: boolean;
  readonly revoked: boolean;
  readonly code: string | null;
  readonly reason: string | null;
  readonly authorizedBy: string | null;
  readonly authorizedAt: string | null;
  readonly allowedProjectIds: readonly string[];
  readonly view: DeliveryHostAuthorizationView;
}

// Shared by the workbench and deliverer. Observed revocations invalidate even
// confirmations issued to the same operator with the same timestamp.
const sessions = new WeakMap<SupervisedDeliveryHostOptions, { scope: string; generation: string }>();

// Keep the last observed values, not references to the host's mutable arrays.
// A capabilities read alone can observe withdrawal before a subsequent regrant.
function observeScope(host: SupervisedDeliveryHostOptions): string {
  const scope = JSON.stringify([host.enabled, host.authorizedBy, host.authorizedAt, host.allowedProjectIds,
    host.scriptProjectIds, host.outboundProjectIds, host.execution?.kind, host.execution?.external?.authorized]);
  const current = sessions.get(host);
  if (current?.scope === scope) return current.generation;
  const generation = randomUUID();
  sessions.set(host, { scope, generation });
  return generation;
}

export function projectGrants(host: SupervisedDeliveryHostOptions | undefined, id: string) {
  if (host) observeScope(host);
  const permitted = host?.enabled === true && Array.isArray(host.allowedProjectIds) && host.allowedProjectIds.includes(id);
  return {
    allowRepositoryScriptExecution: permitted && Array.isArray(host.scriptProjectIds) && host.scriptProjectIds.includes(id),
    allowOutboundRepoContent: permitted && Array.isArray(host.outboundProjectIds) && host.outboundProjectIds.includes(id),
  };
}

export function supervisedGrantVersion(host: SupervisedDeliveryHostOptions, id: string): string {
  return createHash("sha256").update(JSON.stringify([observeScope(host), id])).digest("hex");
}

export function supervisedConstraintError(constraints: string | null, real: boolean): string | null {
  // Only accept a behavioural promise if this backend can actually keep it.
  const parsed = parseIsolatedTaskConstraints(constraints, { strictPathClauses: true });
  if (parsed.hasUnresolvedConstraints) return "任务约束无法明确执行，请重新检查。";
  for (const clause of parsed.recognizedBehavioralClauses) {
    if (/^(?:不修改登记仓库|不改动登记仓库|不修改禁止路径|只操作(?:临时|隔离)副本|(?:禁止|不得|不允许)自动(?:提交|推送))$/.test(clause)) continue;
    if (!real && /^(?:禁止|不得|不允许|不要|不)(?:调用|使用)(?:真实或付费|真实|付费|外部)模型$/.test(clause)) continue;
    return "受控交付无法保证遵守此行为约束，已阻断执行，请检查脚本、模型和推送限制。";
  }
  return null;
}

export function requiresSupervisedGrant(snapshot: Readonly<Record<string, unknown>>): boolean {
  return snapshot["supervisedHostAuth"] !== undefined || snapshot["fixtureKind"] === "supervised_repository_workspace";
}

export function supervisedTaskPolicyError(host: SupervisedDeliveryHostOptions | undefined,
  projectId: string | null, snapshot: Readonly<Record<string, unknown>>, liveVersion?: number): string | null {
  // Pre-V05-D delivery fixtures have no workbench host binding.
  if (!requiresSupervisedGrant(snapshot)) return null;
  const frozen = snapshot["supervisedHostAuth"];
  if (!isRecord(frozen) || frozen["projectId"] !== projectId || frozen["sourceMode"] !== snapshot["sourceMode"]) {
    return "冻结的受控交付授权不完整，禁止继续执行或交付。";
  }
  const binding = snapshot["v03b1"];
  const profile = snapshot["projectProfile"];
  if (!projectId || !isRecord(binding) || !isRecord(binding["project"]) || !isRecord(profile) ||
      binding["project"]["id"] !== projectId || profile["projectId"] !== projectId ||
      binding["project"]["configVersion"] !== liveVersion ||
      binding["constraints"] !== profile["constraints"] ||
      (binding["constraints"] !== null && typeof binding["constraints"] !== "string")) {
    return "项目版本或冻结约束不一致，禁止继续执行或交付。";
  }
  const hard = binding["project"]["hardLimits"];
  const live = projectGrants(host, projectId);
  const real = snapshot["sourceMode"] === "real_cli";
  if (!isRecord(hard) || hard["allowRepositoryScriptExecution"] !== true || !live.allowRepositoryScriptExecution ||
      (real && (hard["allowOutboundRepoContent"] !== true || !live.allowOutboundRepoContent)) ||
      !host?.execution || host.execution.kind !== snapshot["sourceMode"] || host.execution.external?.authorized === false ||
      (real && !host.execution.external?.authorized)) {
    if (host) sessions.delete(host);
    return "项目未明确许可仓库脚本、所需内容外发或相应的执行后端，禁止继续执行或交付。";
  }
  return supervisedConstraintError(binding["constraints"], real);
}

export function evaluateSupervisedHostAuthorization(
  options: SupervisedDeliveryHostOptions | undefined,
  projectId?: string | null,
): SupervisedHostAuthEvaluation {
  if (options) observeScope(options);
  const result = evaluateHost(options, projectId);
  if (options && !result.authorized && (result.revoked || !result.enabled || result.code === "supervised_delivery_config_invalid")) {
    sessions.delete(options);
  }
  return result;
}

function evaluateHost(
  options: SupervisedDeliveryHostOptions | undefined,
  projectId?: string | null,
): SupervisedHostAuthEvaluation {
  if (options === undefined || options.enabled !== true) {
    const reason = "受控真实交付（supervised_delivery）默认关闭，需由可信宿主显式授权，前端或客户端请求禁止自行授予执行或交付权限。";
    return {
      authorized: false,
      enabled: false,
      revoked: false,
      code: "supervised_delivery_not_authorized",
      reason,
      authorizedBy: null,
      authorizedAt: null,
      allowedProjectIds: [],
      view: { authorized: false, revoked: false, authorizedBy: null, reason },
    };
  }
  const rawBy = typeof options.authorizedBy === "string" ? options.authorizedBy.trim() : "trusted_host";
  const authorizedBy = rawBy.length > 0 && SAFE_OPERATOR_RE.test(rawBy) ? rawBy : "trusted_host";
  const authorizedAt = typeof options.authorizedAt === "string" && Number.isFinite(Date.parse(options.authorizedAt))
    ? options.authorizedAt
    : null;

  const validProjectIds: string[] = [];
  const seen = new Set<string>();
  for (const pid of options.allowedProjectIds ?? []) {
    if (typeof pid !== "string") continue;
    const trimmed = pid.trim();
    if (trimmed === "*" || trimmed.includes("*") || !SAFE_PROJECT_ID_RE.test(trimmed)) {
      const reason = "可信宿主受控交付项目白名单包含非法或通配符条目，已拒绝授权。";
      return {
        authorized: false,
        enabled: true,
        revoked: false,
        code: "supervised_delivery_config_invalid",
        reason,
        authorizedBy,
        authorizedAt,
        allowedProjectIds: [],
        view: { authorized: false, revoked: false, authorizedBy, reason },
      };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      validProjectIds.push(trimmed);
    }
  }
  if (validProjectIds.length === 0) {
    const reason = "可信宿主受控交付必须明确指定非空的项目 ID 白名单（禁止通配符）。";
    return {
      authorized: false,
      enabled: true,
      revoked: false,
      code: "supervised_delivery_config_invalid",
      reason,
      authorizedBy,
      authorizedAt,
      allowedProjectIds: [],
      view: { authorized: false, revoked: false, authorizedBy, reason },
    };
  }

  let revoked = false;
  try {
    revoked = options.isRevoked?.() === true;
  } catch {
    revoked = true;
  }
  if (revoked) {
    let customReason: string | null = null;
    try {
      const rawReason = options.revocationReason?.();
      if (typeof rawReason === "string" && rawReason.trim().length > 0) {
        customReason = redactText(rawReason.trim());
      }
    } catch {
      customReason = null;
    }
    const reason = customReason ?? "可信宿主已撤销受控真实交付授权，禁止继续创建、恢复或推送受控交付任务。";
    return {
      authorized: false,
      enabled: true,
      revoked: true,
      code: "supervised_delivery_authorization_revoked",
      reason,
      authorizedBy,
      authorizedAt,
      allowedProjectIds: validProjectIds,
      view: { authorized: false, revoked: true, authorizedBy, reason },
    };
  }

  if (projectId !== undefined && projectId !== null && !validProjectIds.includes(projectId)) {
    const reason = `项目 ${projectId} 不在可信宿主授权的受控交付项目白名单内，禁止执行或交付。`;
    return {
      authorized: false,
      enabled: true,
      revoked: false,
      code: "supervised_project_not_authorized",
      reason,
      authorizedBy,
      authorizedAt,
      allowedProjectIds: validProjectIds,
      view: { authorized: false, revoked: false, authorizedBy, reason },
    };
  }

  return {
    authorized: true,
    enabled: true,
    revoked: false,
    code: null,
    reason: null,
    authorizedBy,
    authorizedAt,
    allowedProjectIds: validProjectIds,
    view: { authorized: true, revoked: false, authorizedBy, reason: null },
  };
}
