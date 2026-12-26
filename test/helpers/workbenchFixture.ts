import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isRecord } from "../../src/types.js";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (!isRecord(value)) return "null";
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

export function connectionFactory(prefix: string, gatewayName: string) {
  return function connectionPayload(name: string, kind: "openai" | "gateway" | "deepseek"): Record<string, unknown> {
    if (kind === "openai") {
      return {
        name,
        provider: "openai_direct",
        protocol: "openai_responses_compatible",
        authType: "account_session_home_env",
        sessionHomeEnvVar: `SOLOFORGE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOME`,
        billingMode: "subscription_quota",
        viaGateway: false,
        declaredUpstream: "OpenAI (ChatGPT Subscription)",
      };
    }
    if (kind === "gateway") {
      return {
        name,
        provider: "gemini_via_compatible_gateway",
        protocol: "anthropic_messages_compatible",
        baseUrlEnvVar: `SOLOFORGE_${prefix}_GEMINI_URL`,
        authType: "auth_token_env",
        credentialEnvVar: `SOLOFORGE_${prefix}_GEMINI_TOKEN`,
        billingMode: "gateway_billed",
        viaGateway: true,
        gatewayName,
        declaredUpstream: "gemini-api",
      };
    }
    return {
      name,
      provider: "deepseek_official",
      protocol: "openai_responses_compatible",
      baseUrlEnvVar: `SOLOFORGE_${prefix}_DEEPSEEK_URL`,
      authType: "api_key_env",
      credentialEnvVar: `SOLOFORGE_${prefix}_DEEPSEEK_KEY`,
      billingMode: "api_pay_as_you_go",
      viaGateway: false,
      declaredUpstream: "DeepSeek Official",
    };
  };
}
