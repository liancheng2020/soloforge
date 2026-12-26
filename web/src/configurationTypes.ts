import type { AgentRole } from "../../shared/contracts/configuration";
export * from "../../shared/contracts/configuration";

export const ROLE_ORDER: readonly AgentRole[] = ["designer", "developer", "tester", "reviewer"];
export const ROLE_LABELS: Readonly<Record<AgentRole, string>> = {
  designer: "设计 Designer",
  developer: "开发 Developer",
  tester: "测试 Tester",
  reviewer: "验收 Reviewer",
};
export const TOOL_LABELS: Readonly<Record<string, string>> = {
  codex_cli: "Codex CLI",
  claude_code_cli: "Claude Code CLI",
  mock: "Mock（仅离线）",
};
