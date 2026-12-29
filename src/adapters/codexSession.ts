import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type TrustedCliResolution } from "./adapterCommon.js";
import { type ExecutionProfile } from "../config/executionConfig.js";
import { executeProcess } from "./processExecutor.js";

export function buildCodexIsolatedEnv(
  profile: ExecutionProfile,
  runTempDir: string,
  codexHomeDir: string,
  envSource: NodeJS.ProcessEnv,
  resolvedBaseUrl: string | null,
  resolvedCredential: string | null,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const) {
    const val = envSource[key] ?? process.env[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  env["HOME"] = runTempDir;
  env["CODEX_HOME"] = codexHomeDir;
  env["XDG_CONFIG_HOME"] = path.join(runTempDir, "xdg-config");
  env["XDG_CACHE_HOME"] = path.join(runTempDir, "xdg-cache");
  env["NO_COLOR"] = "1";

  const customProvider = profile.connection.providerConfig ?? null;
  if (profile.connection.authType === "account_session_home_env") {
    // Subscription auth uses only the user-authorized isolated CODEX_HOME; never inject API keys.
  } else if (customProvider !== null) {
    // Custom Responses API provider (e.g. DeepSeek): inject ONLY the provider's dedicated envKey.
    if (resolvedCredential !== null) {
      env[customProvider.envKey] = resolvedCredential;
    }
  } else {
    if (resolvedBaseUrl !== null) {
      env["OPENAI_BASE_URL"] = resolvedBaseUrl;
    }
    if (resolvedCredential !== null) {
      if (profile.connection.authType === "api_key_env") {
        env["OPENAI_API_KEY"] = resolvedCredential;
      } else if (profile.connection.authType === "auth_token_env") {
        env["CODEX_ACCESS_TOKEN"] = resolvedCredential;
      }
    }
  }
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  return env;
}

export const CODEX_ACCOUNT_SESSION_STORE_OVERRIDE = 'cli_auth_credentials_store="file"';
const CODEX_ACCOUNT_SESSION_PROVIDER_OVERRIDE = 'model_provider="openai"';
export const CODEX_ACCOUNT_SESSION_FORCED_LOGIN_OVERRIDE = 'forced_login_method="chatgpt"';

// Strict whole-line allowlist for active, unambiguous ChatGPT account login status.
// Partial matches (e.g. "Previously logged in using ChatGPT", "No longer logged in using ChatGPT",
// "Logged in using ChatGPT (session inactive)") are strictly rejected.
const SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE =
  /^Logged in using ChatGPT(?:\s+\((?:Free|Plus|Pro|Team|Business|Enterprise|Edu)\))?\.?$/i;

const NOT_LOGGED_IN_PATTERN =
  /\b(?:not\s+logged\s+in|no\s+longer\s+logged\s+in|previously\s+logged\s+in|logged\s+out|signed\s+out|no\s+(?:codex\s+)?credentials?|unauthenticated)\b/i;
const INACTIVE_SESSION_PATTERN =
  /\b(?:inactive|expired|revoked|disabled|invalid\s+(?:auth|token|session|credentials?)|re-?authenticate|session\s+ended)\b/i;
const API_KEY_AUTH_PATTERN =
  /\bapi[\s_-]?key\b|\b(?:openai_api_key|codex_api_key|codex_access_token)\b|\b(?:access|bearer|api)[\s_-]?token\b|\blogged\s+in\s+(?:using|with)\s+(?:an?\s+)?(?:api[\s_-]?key|(?:access|bearer|api)?[\s_-]?token)\b/i;

export type CodexAccountSessionAuthFailureKind =
  | "not_logged_in"
  | "api_key_auth"
  | "empty_output"
  | "unknown_auth_method"
  | "contradictory_output"
  | "timed_out"
  | "output_truncated"
  | "probe_failed";

export type CodexAccountSessionLoginCheckResult =
  | {
      readonly ok: true;
      readonly authMethod: "chatgpt";
      readonly sourceStream: "stdout" | "stderr" | "both";
    }
  | {
      readonly ok: false;
      readonly failureKind: CodexAccountSessionAuthFailureKind;
      readonly issueCode:
        | "account_session_not_logged_in"
        | "account_session_non_chatgpt_auth"
        | "account_session_status_invalid";
      readonly reason: string;
    };

export function evaluateCodexAccountSessionLoginStatus(params: {
  readonly exitCode: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut?: boolean;
  readonly outputTruncated?: boolean;
  readonly spawnErrorCode?: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly envVarName?: string | null;
  readonly extraSecrets?: readonly string[];
}): CodexAccountSessionLoginCheckResult {
  const label = params.envVarName ?? "CODEX_HOME";
  const authHint =
    'Authorize explicitly with a ChatGPT account: CODEX_HOME="<isolated-dir>" codex login -c cli_auth_credentials_store="file" (never use ~/.codex or API key login).';

  // Reject incomplete or timed-out probes BEFORE inspecting any partial output, even if exitCode === 0.
  if (params.timedOut === true) {
    return {
      ok: false,
      failureKind: "timed_out",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe timed out [code=account_session_status_invalid/timed_out]; refusing to trust partial authentication status. ${authHint}`,
    };
  }
  if (params.outputTruncated === true) {
    return {
      ok: false,
      failureKind: "output_truncated",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status output was truncated [code=account_session_status_invalid/output_truncated]; refusing to trust partial authentication status. ${authHint}`,
    };
  }
  if (params.spawnErrorCode !== undefined && params.spawnErrorCode !== null) {
    return {
      ok: false,
      failureKind: "probe_failed",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe failed to spawn [code=account_session_status_invalid/probe_failed, spawnError=${params.spawnErrorCode}]. ${authHint}`,
    };
  }
  if (params.signal !== undefined && params.signal !== null) {
    return {
      ok: false,
      failureKind: "probe_failed",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe terminated by signal [code=account_session_status_invalid/probe_failed, signal=${params.signal}]. ${authHint}`,
    };
  }

  const stdoutLines = params.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const stderrLines = params.stderr
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const allLines = [...stdoutLines, ...stderrLines];

  if (allLines.length === 0) {
    return {
      ok: false,
      failureKind: "empty_output",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status returned empty output [code=account_session_status_invalid/empty_output, exitCode=${String(params.exitCode)}]; refusing to assume ChatGPT account authentication. ${authHint}`,
    };
  }

  const supportedStdoutLines = stdoutLines.filter((line) =>
    SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE.test(line),
  );
  const supportedStderrLines = stderrLines.filter((line) =>
    SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE.test(line),
  );
  const hasSupportedChatGptStdout = supportedStdoutLines.length > 0;
  const hasSupportedChatGptStderr = supportedStderrLines.length > 0;
  const hasSupportedChatGpt = hasSupportedChatGptStdout || hasSupportedChatGptStderr;
  const hasUnsupportedLine = allLines.some(
    (line) => !SUPPORTED_ACTIVE_CHATGPT_STATUS_LINE.test(line),
  );
  const normalizedSupportedLines = new Set(
    [...supportedStdoutLines, ...supportedStderrLines].map((line) =>
      line.replace(/\.$/, "").toLowerCase(),
    ),
  );

  const hasNotLoggedIn = allLines.some((line) => NOT_LOGGED_IN_PATTERN.test(line));
  const hasInactiveSession = allLines.some((line) => INACTIVE_SESSION_PATTERN.test(line));
  const hasApiKey = allLines.some((line) => API_KEY_AUTH_PATTERN.test(line));

  // Standardized error reasons never embed raw CLI auth output to prevent leaking masked keys, tokens, or emails.
  if (params.exitCode !== 0) {
    if (hasSupportedChatGpt) {
      return {
        ok: false,
        failureKind: "contradictory_output",
        issueCode: "account_session_status_invalid",
        reason: `Isolated Codex session home (${label}) login status returned contradictory state [code=account_session_status_invalid/contradictory_output, exitCode=${String(params.exitCode)}]: non-zero exit conflicted with ChatGPT login status. ${authHint}`,
      };
    }
    if (hasApiKey && (hasNotLoggedIn || hasInactiveSession)) {
      return {
        ok: false,
        failureKind: "contradictory_output",
        issueCode: "account_session_status_invalid",
        reason: `Isolated Codex session home (${label}) login status returned contradictory authentication signals [code=account_session_status_invalid/contradictory_output, exitCode=${String(params.exitCode)}]. ${authHint}`,
      };
    }
    if (hasApiKey) {
      return {
        ok: false,
        failureKind: "api_key_auth",
        issueCode: "account_session_non_chatgpt_auth",
        reason: `Isolated Codex session home (${label}) is configured with API key / token authentication [code=account_session_non_chatgpt_auth/api_key_auth], not an active ChatGPT account session. account_session_home_env forbids switching to API billing. ${authHint}`,
      };
    }
    if (hasNotLoggedIn || hasInactiveSession) {
      return {
        ok: false,
        failureKind: "not_logged_in",
        issueCode: "account_session_not_logged_in",
        reason: `Isolated Codex session home (${label}) is not logged in [code=account_session_not_logged_in/not_logged_in]. ${authHint}`,
      };
    }
    return {
      ok: false,
      failureKind: "probe_failed",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status probe failed [code=account_session_status_invalid/probe_failed, exitCode=${String(params.exitCode)}]. ${authHint}`,
    };
  }

  // exitCode === 0: allow ONLY exact, complete, unambiguous supported active ChatGPT login status lines.
  if (hasSupportedChatGpt && !hasUnsupportedLine && normalizedSupportedLines.size === 1) {
    return {
      ok: true,
      authMethod: "chatgpt",
      sourceStream:
        hasSupportedChatGptStdout && hasSupportedChatGptStderr
          ? "both"
          : hasSupportedChatGptStdout
            ? "stdout"
            : "stderr",
    };
  }

  if (hasSupportedChatGpt) {
    return {
      ok: false,
      failureKind: "contradictory_output",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status contained unrecognized or contradictory lines alongside ChatGPT login status [code=account_session_status_invalid/contradictory_output]. ${authHint}`,
    };
  }

  if (hasNotLoggedIn || hasInactiveSession) {
    return {
      ok: false,
      failureKind: "contradictory_output",
      issueCode: "account_session_status_invalid",
      reason: `Isolated Codex session home (${label}) login status exited 0 while reporting a logged-out, historical, or inactive session state [code=account_session_status_invalid/contradictory_output]. ${authHint}`,
    };
  }

  if (hasApiKey) {
    return {
      ok: false,
      failureKind: "api_key_auth",
      issueCode: "account_session_non_chatgpt_auth",
      reason: `Isolated Codex session home (${label}) is authenticated with an API key / token [code=account_session_non_chatgpt_auth/api_key_auth], not an active ChatGPT account. account_session_home_env requires ChatGPT subscription login and forbids switching to API billing. ${authHint}`,
    };
  }

  return {
    ok: false,
    failureKind: "unknown_auth_method",
    issueCode: "account_session_non_chatgpt_auth",
    reason: `Isolated Codex session home (${label}) login status did not report an exact supported active ChatGPT account status [code=account_session_non_chatgpt_auth/unknown_auth_method]. ${authHint}`,
  };
}

type IsolatedAccountSessionProbeResult =
  | {
      readonly kind: "unconfirmed_exit";
      readonly processResult: Awaited<ReturnType<typeof executeProcess>>;
    }
  | {
      readonly kind: "cancelled";
    }
  | {
      readonly kind: "evaluated";
      readonly check: CodexAccountSessionLoginCheckResult;
    };

export async function probeIsolatedChatGptAccountSession(params: {
  readonly profile: ExecutionProfile;
  readonly resolution: Extract<TrustedCliResolution, { readonly ok: true }>;
  readonly codexHomeRealPath: string;
  readonly envVarName: string | null;
  readonly envSource: NodeJS.ProcessEnv;
  readonly runtimeSecrets: readonly string[];
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly confirmExitTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly confirmExitProbe?: (pid: number) => Promise<boolean>;
}): Promise<IsolatedAccountSessionProbeResult> {
  const probeTempHome = await mkdtemp(path.join(os.tmpdir(), "soloforge-codex-auth-probe-"));
  try {
    const loginProbeEnv = buildCodexIsolatedEnv(
      params.profile,
      probeTempHome,
      params.codexHomeRealPath,
      params.envSource,
      null,
      null,
      params.resolution.extraEnv,
    );
    const rawExec = await executeProcess({
      executable: params.resolution.executable,
      args: [
        ...params.resolution.prefixArgs,
        "login",
        "status",
        "-c",
        CODEX_ACCOUNT_SESSION_STORE_OVERRIDE,
        "-c",
        CODEX_ACCOUNT_SESSION_PROVIDER_OVERRIDE,
      ],
      cwd: os.tmpdir(),
      env: loginProbeEnv,
      timeoutMs: params.timeoutMs,
      killGraceMs: params.killGraceMs,
      confirmExitTimeoutMs: params.confirmExitTimeoutMs,
      maxOutputBytes: 32 * 1024,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
      ...(params.confirmExitProbe !== undefined
        ? { confirmExitProbe: params.confirmExitProbe }
        : {}),
    });
    if (!rawExec.summary.exitConfirmed) {
      // Never return or persist raw stdout/stderr from `codex login status`, even on
      // unconfirmed_exit (raw auth status may include emails, account labels, or masked keys).
      // Preserve rawExec.summary so caller writer-lock / unconfirmed-exit protection stays intact.
      const label = params.envVarName ?? "CODEX_HOME";
      const standardizedDiagnostic = `Isolated Codex session home (${label}) login status probe exit could not be confirmed [code=account_session_status_invalid/unconfirmed_exit, pid=${String(rawExec.summary.pid)}, timedOut=${String(rawExec.summary.timedOut)}, cancelled=${String(rawExec.summary.cancelled)}, exitConfirmed=false]; raw auth probe output suppressed.\n`;
      return {
        kind: "unconfirmed_exit",
        processResult: {
          summary: rawExec.summary,
          stdout: "",
          stderr: standardizedDiagnostic,
        },
      };
    }
    if (rawExec.summary.cancelled || params.signal?.aborted) {
      return { kind: "cancelled" };
    }
    const check = evaluateCodexAccountSessionLoginStatus({
      exitCode: rawExec.summary.exitCode,
      signal: rawExec.summary.signal,
      timedOut: rawExec.summary.timedOut,
      outputTruncated: rawExec.summary.outputTruncated,
      spawnErrorCode: rawExec.summary.spawnErrorCode,
      stdout: rawExec.stdout,
      stderr: rawExec.stderr,
      envVarName: params.envVarName,
      extraSecrets: params.runtimeSecrets,
    });
    return { kind: "evaluated", check };
  } finally {
    await rm(probeTempHome, { recursive: true, force: true }).catch(() => {});
  }
}
