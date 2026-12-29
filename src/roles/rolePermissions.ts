import type { AgentRole, FailureCode } from "../types.js";

export type RoleWriteScope =
  | "read_only"
  | "candidate_workspace"
  | "independent_verification_area";

export type CodexSandboxMode = "read-only" | "workspace-write";

export interface RolePermissionSpec {
  readonly role: AgentRole;
  readonly writeScope: RoleWriteScope;
  readonly implemented: boolean;
  readonly allowedPermissionModes: readonly ("acceptEdits" | "dontAsk" | "plan")[];
  readonly defaultPermissionMode: "acceptEdits" | "dontAsk" | "plan";
  readonly allowedTools: ReadonlySet<string>;
  readonly defaultAllowedTools: readonly string[];
  readonly defaultDisallowedTools: readonly string[];
  readonly codexSandboxMode: CodexSandboxMode | null;
  readonly allowsWorkspaceModification: boolean;
  readonly description: string;
}

export const READ_ONLY_ALLOWED_TOOLS: ReadonlySet<string> = new Set(["Read"]);
export const DEVELOPER_ALLOWED_TOOLS: ReadonlySet<string> = new Set(["Read", "Edit"]);

export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = ["Read"] as const;
export const DEFAULT_READ_ONLY_DISALLOWED_TOOLS: readonly string[] = [
  "Edit",
  "Write",
  "Bash",
  "PowerShell",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
] as const;

export const DEFAULT_DEVELOPER_TOOLS: readonly string[] = ["Read", "Edit"] as const;
export const DEFAULT_DEVELOPER_DISALLOWED_TOOLS: readonly string[] = [
  "Bash",
  "PowerShell",
  "WebFetch",
  "WebSearch",
  "Write",
  "NotebookEdit",
] as const;

export const ROLE_PERMISSION_MATRIX: Readonly<Record<AgentRole, RolePermissionSpec>> = {
  designer: {
    role: "designer",
    writeScope: "read_only",
    implemented: true,
    allowedPermissionModes: ["plan"],
    defaultPermissionMode: "plan",
    allowedTools: READ_ONLY_ALLOWED_TOOLS,
    defaultAllowedTools: DEFAULT_READ_ONLY_TOOLS,
    defaultDisallowedTools: DEFAULT_READ_ONLY_DISALLOWED_TOOLS,
    codexSandboxMode: "read-only",
    allowsWorkspaceModification: false,
    description: "Read-only product/technical design analysis; workspace modification is prohibited.",
  },
  developer: {
    role: "developer",
    writeScope: "candidate_workspace",
    implemented: true,
    allowedPermissionModes: ["acceptEdits", "dontAsk", "plan"],
    defaultPermissionMode: "acceptEdits",
    allowedTools: DEVELOPER_ALLOWED_TOOLS,
    defaultAllowedTools: DEFAULT_DEVELOPER_TOOLS,
    defaultDisallowedTools: DEFAULT_DEVELOPER_DISALLOWED_TOOLS,
    codexSandboxMode: "workspace-write",
    allowsWorkspaceModification: true,
    description:
      "Candidate workspace implementation only; writes outside approved candidate paths are prohibited.",
  },
  tester: {
    role: "tester",
    writeScope: "independent_verification_area",
    implemented: false,
    allowedPermissionModes: ["plan"],
    defaultPermissionMode: "plan",
    allowedTools: READ_ONLY_ALLOWED_TOOLS,
    defaultAllowedTools: DEFAULT_READ_ONLY_TOOLS,
    defaultDisallowedTools: DEFAULT_READ_ONLY_DISALLOWED_TOOLS,
    codexSandboxMode: null,
    allowsWorkspaceModification: false,
    description:
      "Independent verification test author; the dedicated V02 four-role entry may allow this role explicitly, while legacy runners continue to reject it.",
  },
  reviewer: {
    role: "reviewer",
    writeScope: "read_only",
    implemented: true,
    allowedPermissionModes: ["plan"],
    defaultPermissionMode: "plan",
    allowedTools: READ_ONLY_ALLOWED_TOOLS,
    defaultAllowedTools: DEFAULT_READ_ONLY_TOOLS,
    defaultDisallowedTools: DEFAULT_READ_ONLY_DISALLOWED_TOOLS,
    codexSandboxMode: "read-only",
    allowsWorkspaceModification: false,
    description: "Read-only independent code review; workspace modification is prohibited.",
  },
} as const;

export interface RolePolicyLike {
  readonly role: AgentRole;
  readonly policy: {
    readonly permissionMode: string;
    readonly allowedTools: readonly string[];
  };
}

export type RolePolicyValidationResult =
  | {
      readonly ok: true;
      readonly spec: RolePermissionSpec;
    }
  | {
      readonly ok: false;
      readonly issueCode: "role_mismatch" | "role_not_implemented" | "role_permission_violation";
      readonly failureCode: FailureCode;
      readonly message: string;
    };

export function getRolePermissionSpec(role: AgentRole): RolePermissionSpec {
  return ROLE_PERMISSION_MATRIX[role];
}

export function isReadOnlyRole(role: AgentRole): boolean {
  return ROLE_PERMISSION_MATRIX[role].writeScope === "read_only";
}

/**
 * Authoritative tool-agnostic role permission check shared by config validation,
 * adapters (Claude Code CLI & Codex CLI), and role orchestrators.
 */
export function validateRoleExecutionPolicy(
  profile: RolePolicyLike,
  expectedRole?: AgentRole,
  options?: { readonly allowV02TesterRole?: boolean },
): RolePolicyValidationResult {
  const spec = ROLE_PERMISSION_MATRIX[profile.role];
  if (
    !spec.implemented &&
    !(
      profile.role === "tester" &&
      options?.allowV02TesterRole === true &&
      (expectedRole === undefined || expectedRole === "tester")
    )
  ) {
    return {
      ok: false,
      issueCode: "role_not_implemented",
      failureCode: "role_not_implemented",
      message: `Role "${profile.role}" (writeScope=${spec.writeScope}) is not implemented on this legacy execution entry; refusing to execute.`,
    };
  }
  if (expectedRole !== undefined && profile.role !== expectedRole) {
    return {
      ok: false,
      issueCode: "role_mismatch",
      failureCode: "role_permission_violation",
      message: `Role mismatch: orchestrator requires role "${expectedRole}" but execution profile specifies "${profile.role}".`,
    };
  }

  if (
    !(spec.allowedPermissionModes as readonly string[]).includes(profile.policy.permissionMode)
  ) {
    return {
      ok: false,
      issueCode: "role_permission_violation",
      failureCode: "role_permission_violation",
      message: `Role "${profile.role}" (${spec.writeScope}) forbids policy.permissionMode="${profile.policy.permissionMode}"; allowed: [${spec.allowedPermissionModes.join(", ")}].`,
    };
  }

  if (profile.policy.allowedTools.length === 0) {
    return {
      ok: false,
      issueCode: "role_permission_violation",
      failureCode: "role_permission_violation",
      message: `Role "${profile.role}" requires a non-empty policy.allowedTools subset of [${[...spec.allowedTools].join(", ")}].`,
    };
  }

  const disallowed = profile.policy.allowedTools.filter((tool) => !spec.allowedTools.has(tool));
  if (disallowed.length > 0) {
    return {
      ok: false,
      issueCode: "role_permission_violation",
      failureCode: "role_permission_violation",
      message: `Role "${profile.role}" (${spec.writeScope}) only permits allowedTools [${[...spec.allowedTools].join(", ")}]; rejected: ${disallowed.join(", ")}.`,
    };
  }

  return { ok: true, spec };
}
