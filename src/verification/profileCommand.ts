import path from "node:path";

const FORBIDDEN_SHELL_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "env",
  "eval",
]);

const SHELL_META_REGEX = /[|&;$`><()\r\n\0]/;

export interface ParsedProfileCommand {
  readonly executable: string;
  readonly args: readonly string[];
}

export type ParseProfileCommandResult =
  | { readonly ok: true; readonly parsed: ParsedProfileCommand }
  | { readonly ok: false; readonly reason: string };

export function parseSafeProfileCommand(rawCommand: string): ParseProfileCommandResult {
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Project profile command cannot be empty." };
  }
  if (trimmed.length > 512) {
    return { ok: false, reason: "Project profile command exceeds maximum length (512)." };
  }
  if (SHELL_META_REGEX.test(trimmed)) {
    return {
      ok: false,
      reason: "Project profile command contains forbidden shell metacharacters; commands must run without a shell.",
    };
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    return { ok: false, reason: "Project profile command has an unclosed quote." };
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: "Project profile command contains no executable token." };
  }

  const executable = tokens[0]!;
  if (executable.includes("..") || executable.startsWith("-")) {
    return { ok: false, reason: `Unsafe profile command executable: ${executable}` };
  }
  const baseName = path.basename(executable).toLowerCase();
  if (FORBIDDEN_SHELL_EXECUTABLES.has(baseName)) {
    return {
      ok: false,
      reason: `Shell interpreter executable '${baseName}' is forbidden in project profile commands.`,
    };
  }
  return {
    ok: true,
    parsed: {
      executable,
      args: tokens.slice(1),
    },
  };
}
