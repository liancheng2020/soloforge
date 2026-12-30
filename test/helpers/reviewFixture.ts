import path from "node:path";
import { type ExecutionProfile } from "../../src/config/executionConfig.js";
import { type RoleParticipantSummary } from "../../src/types.js";

export const FAKE_CLAUDE_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeClaudeCli.js");
export const FAKE_CODEX_SCRIPT = path.resolve(process.cwd(), "dist", "test", "fakeCodexCli.js");
export const CLI_SCRIPT = path.resolve(process.cwd(), "dist", "src", "cli.js");
export const CODEX_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c1-codex-reviewer-config.example.json",
);
export const CODEX_DESIGNER_EXAMPLE_CONFIG = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c1-codex-designer-config.example.json",
);
export const REVIEW_EXAMPLE_REPORT = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c1-sanitized-review-report.example.json",
);
export const DESIGN_EXAMPLE_REPORT = path.resolve(
  process.cwd(),
  "test",
  "fixtures",
  "examples",
  "v01c1-sanitized-design-report.example.json",
);

export function makeFakeClaudeDeveloperProfile(overrides?: {
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly viaGateway?: boolean;
  readonly trustsUpstreamModelHeader?: boolean;
  readonly strictModelVerification?: boolean;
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
      name: "dev-claude-conn",
      provider: viaGateway ? "gemini_via_compatible_gateway" : "anthropic_compatible",
      protocol: "anthropic_messages_compatible",
      baseUrl: viaGateway ? "https://gateway.example.test/anthropic" : null,
      authType: "api_key_env",
      credentialEnvVar: "SOLOFORGE_DEV_SECRET",
      viaGateway,
      gatewayName: viaGateway ? "TestGateway" : null,
      declaredUpstream: viaGateway ? "Google Gemini" : "Anthropic",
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
      allowRealExecution: true,
      allowSendRepoContent: true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: "supervised_degraded",
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Edit"],
      disallowedTools: ["Bash", "Write", "WebFetch", "WebSearch"],
      timeoutMs: 15_000,
      killGraceMs: 250,
      confirmExitTimeoutMs: 1_500,
      maxOutputBytes: 512 * 1024,
      maxCliLaunches: 1,
      maxBudgetUsd: 0.5,
    },
  };
}

export function makeFakeCodexReviewerProfile(overrides?: {
  readonly allowRealExecution?: boolean;
  readonly allowSendRepoContent?: boolean;
  readonly isolationMode?: "strict_isolated" | "supervised_degraded";
  readonly permissionMode?: "plan" | "acceptEdits" | "dontAsk";
  readonly allowedTools?: readonly string[];
  readonly requestedModel?: string;
  readonly expectedModelFamily?: string | null;
  readonly strictModelVerification?: boolean;
  readonly viaGateway?: boolean;
  readonly baseUrlEnvVar?: string;
  readonly authType?: "api_key_env" | "auth_token_env";
  readonly credentialEnvVar?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly minVersion?: string;
}): ExecutionProfile {
  const viaGateway = overrides?.viaGateway ?? false;
  return {
    role: "reviewer",
    tool: {
      kind: "codex_cli",
      executable: "codex",
      minVersion: overrides?.minVersion ?? "0.100.0",
    },
    connection: {
      name: "reviewer-codex-conn",
      provider: viaGateway ? "openai_via_compatible_gateway" : "openai_direct",
      protocol: "openai_responses_compatible",
      baseUrl: null,
      ...(overrides?.baseUrlEnvVar !== undefined ? { baseUrlEnvVar: overrides.baseUrlEnvVar } : {}),
      authType: overrides?.authType ?? "api_key_env",
      credentialEnvVar: overrides?.credentialEnvVar ?? "SOLOFORGE_CODEX_REVIEW_KEY",
      viaGateway,
      gatewayName: viaGateway ? "TestCodexGateway" : null,
      declaredUpstream: "OpenAI",
      trustsUpstreamModelHeader: false,
    },
    model: {
      requestedModel: overrides?.requestedModel ?? "gpt-5.3-codex",
      expectedModelFamily:
        overrides?.expectedModelFamily !== undefined ? overrides.expectedModelFamily : "openai",
      strictModelVerification: overrides?.strictModelVerification ?? true,
      trustedAliasTarget: null,
    },
    policy: {
      allowRealExecution: overrides?.allowRealExecution ?? true,
      allowSendRepoContent: overrides?.allowSendRepoContent ?? true,
      workspaceMode: "disposable_temp_fixture",
      isolationMode: overrides?.isolationMode ?? "supervised_degraded",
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

export function makeParticipant(overrides: {
  readonly role: "developer" | "reviewer";
  readonly runId: string;
  readonly adapterName: "claude_code_cli" | "codex_cli" | "mock";
  readonly executionMode?: "real_cli" | "fake_cli" | "mock" | "legacy_unverified";
  readonly isAi?: boolean;
  readonly requestedModel: string | null;
  readonly returnedModel: string | null;
  readonly verifiedUpstreamModel: string | null;
  readonly verificationStatus: RoleParticipantSummary["model"]["verificationStatus"];
  readonly canonicalModelFamily?: string | null;
}): RoleParticipantSummary {
  const executionMode = overrides.executionMode ?? "real_cli";
  return {
    role: overrides.role,
    runId: overrides.runId,
    adapterName: overrides.adapterName,
    cliVersion: overrides.adapterName === "codex_cli" ? "0.179.0" : "2.1.351",
    executionMode,
    isAi: overrides.isAi ?? executionMode === "real_cli",
    connectionName: `${overrides.role}-conn`,
    connectionProvider: overrides.adapterName === "codex_cli" ? "openai_direct" : "gemini_via_compatible_gateway",
    model: {
      requestedModel: overrides.requestedModel,
      returnedModel: overrides.returnedModel,
      verifiedUpstreamModel: overrides.verifiedUpstreamModel,
      expectedModelFamily: null,
      verificationStatus: overrides.verificationStatus,
      verificationReason: `Status: ${overrides.verificationStatus}`,
    },
    canonicalModelFamily: overrides.canonicalModelFamily ?? null,
    usage: {
      cliLaunchCount: 1,
      conversationTurns: 1,
      apiRequestCount: null,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: null,
      totalTokens: 150,
      source: executionMode === "real_cli" ? "cli_reported" : "simulated_fake_cli",
    },
    cost: {
      totalUsd: 0.002,
      currency: "USD",
      source: executionMode === "real_cli" ? "cli_reported" : "simulated_fake_cli",
      costBasis: executionMode === "real_cli" ? "cli_reported" : "simulated",
      cliReportedUsd: 0.002,
      budgetCapUsd: 0.5,
      hardCapEnforced: false,
    },
    durationMs: 1000,
  };
}
