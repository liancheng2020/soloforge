import path from "node:path";
import { type ExecutionProfile } from "../../src/config/executionConfig.js";

export const FAKE_CLAUDE_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeClaudeCli.js");
export const FAKE_CODEX_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeCodexCli.js");
export const CLI_SCRIPT = path.resolve(process.cwd(), "dist", "src", "cli.js");
export const CODEX_DESIGNER_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c1-codex-designer-config.example.json",
);
export const CODEX_DESIGNER_CHATGPT_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c2-codex-designer-chatgpt-config.example.json",
);
export const CLAUDE_DEV_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01b2-real-execution-config.example.json",
);
export const CODEX_REVIEWER_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c1-codex-reviewer-config.example.json",
);
export const CODEX_REVIEWER_DEEPSEEK_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c2-codex-reviewer-deepseek-config.example.json",
);
export const COLLAB_EXAMPLE_REPORT = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c2-sanitized-collab-report.example.json",
);

export function makeDesignerProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly permissionMode?: "plan" | "acceptEdits" | "dontAsk";
  readonly allowedTools?: readonly string[];
  readonly strictModelVerification?: boolean;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly requestedModel?: string;
}): ExecutionProfile {
  return {
    role: "designer",
    tool: {
      kind: "codex_cli",
      executable: "codex",
      minVersion: "0.100.0",
    },
    connection: {
      name: "designer-codex-conn",
      provider: "openai_direct",
      protocol: "openai_responses_compatible",
      baseUrl: null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_CODEX_DESIGNER_KEY",
      viaGateway: false,
      gatewayName: null,
      declaredUpstream: "OpenAI",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gpt-5.3-codex",
      expectedModelFamily: "gpt",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
      permissionMode: overrides?.permissionMode ?? "plan",
      allowedTools: overrides?.allowedTools ?? ["Read"],
      disallowedTools: ["Edit", "Write", "Bash", "WebFetch", "WebSearch"],
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

export function makeDeveloperProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly viaGateway?: boolean;
  readonly trustsUpstreamModelHeader?: boolean;
  readonly strictModelVerification?: boolean;
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
}): ExecutionProfile {
  const viaGateway = overrides?.viaGateway ?? false;
  return {
    role: "developer",
    tool: {
      kind: "claude_code_cli",
      executable: "claude",
      minVersion: "2.0.0",
    },
    connection: {
      name: "developer-gemini-conn",
      provider: viaGateway ? "gemini_via_compatible_gateway" : "anthropic_compatible",
      protocol: "anthropic_messages_compatible",
      baseUrl: viaGateway ? "https://gateway.example.test/anthropic" : null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_DEV_SECRET",
      viaGateway,
      gatewayName: viaGateway ? "GeminiCompatGateway" : null,
      declaredUpstream: "Google Gemini",
      trustsUpstreamModelHeader: overrides?.trustsUpstreamModelHeader ?? false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gemini-2.5-pro",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "gemini",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Edit"],
      disallowedTools: ["Bash", "Write", "WebFetch", "WebSearch"],
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

export function makeReviewerProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly permissionMode?: "plan" | "acceptEdits" | "dontAsk";
  readonly allowedTools?: readonly string[];
  readonly strictModelVerification?: boolean;
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
}): ExecutionProfile {
  return {
    role: "reviewer",
    tool: {
      kind: "codex_cli",
      executable: "codex",
      minVersion: "0.100.0",
    },
    connection: {
      name: "reviewer-codex-conn",
      provider: "openai_direct",
      protocol: "openai_responses_compatible",
      baseUrl: null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_CODEX_REVIEW_KEY",
      viaGateway: false,
      gatewayName: null,
      declaredUpstream: "OpenAI",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gpt-5.3-codex",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "gpt",
      strictModelVerification: overrides?.strictModelVerification ?? false,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
      permissionMode: overrides?.permissionMode ?? "plan",
      allowedTools: overrides?.allowedTools ?? ["Read"],
      disallowedTools: ["Edit", "Write", "Bash", "WebFetch", "WebSearch"],
      timeoutMs: overrides?.timeoutMs ?? 15_000,
      killGraceMs: overrides?.killGraceMs ?? 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

export function fakeCodexInvocation(extraEnv: Record<string, string>) {
  return {
    executable: process.execPath,
    prefixArgs: [FAKE_CODEX_SCRIPT],
    extraEnv,
  };
}

export function fakeClaudeInvocation(extraEnv: Record<string, string>) {
  return {
    executable: process.execPath,
    prefixArgs: [FAKE_CLAUDE_SCRIPT],
    extraEnv,
  };
}
