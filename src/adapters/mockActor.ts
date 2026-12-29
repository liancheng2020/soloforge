import { spawn } from "node:child_process";
import { readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isMockScenario, type ActorProtocolOutput, type MockScenario } from "../types.js";

async function writePidFileAtomically(pidFile: string, payload: string): Promise<void> {
  const temporary = `${pidFile}.${String(process.pid)}.tmp`;
  await writeFile(temporary, payload, "utf8");
  await rename(temporary, pidFile);
}

const FIXED_TAGS_MJS = [
  "/**",
  " * Remove empty tags while preserving original order (including duplicates).",
  " * Updated by deterministic local mock test double (not AI).",
  " *",
  " * @param {readonly string[]} tags",
  " * @returns {string[]}",
  " */",
  "export function removeEmptyTags(tags) {",
  "  if (!Array.isArray(tags)) {",
  "    throw new TypeError(\"tags must be an array\");",
  "  }",
  "  return tags.filter((tag) => typeof tag === \"string\" && tag.trim().length > 0);",
  "}",
  "",
].join("\n");

const WRONG_TAGS_MJS = [
  "/**",
  " * Deliberately wrong implementation for A2 testing:",
  " * removes empty tags but erroneously deduplicates via Set.",
  " *",
  " * @param {readonly string[]} tags",
  " * @returns {string[]}",
  " */",
  "export function removeEmptyTags(tags) {",
  "  if (!Array.isArray(tags)) {",
  "    throw new TypeError(\"tags must be an array\");",
  "  }",
  "  return Array.from(new Set(tags.filter((tag) => typeof tag === \"string\" && tag.trim().length > 0)));",
  "}",
  "",
].join("\n");

interface CliArgs {
  readonly scenario: MockScenario;
  readonly workspaceDir: string;
  readonly targetRelPath: string;
  readonly childPidFile: string | null;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let scenarioRaw = "fix_valid";
  let workspaceDir = process.cwd();
  let targetRelPath = "src/tags.mjs";
  let childPidFile: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--scenario" && next !== undefined) {
      scenarioRaw = next;
      i += 1;
    } else if (arg === "--workspace" && next !== undefined) {
      workspaceDir = next;
      i += 1;
    } else if (arg === "--target" && next !== undefined) {
      targetRelPath = next;
      i += 1;
    } else if (arg === "--child-pid-file" && next !== undefined) {
      childPidFile = next;
      i += 1;
    }
  }

  if (!isMockScenario(scenarioRaw)) {
    throw new Error(`Unsupported mock scenario: ${scenarioRaw}`);
  }

  return {
    scenario: scenarioRaw,
    workspaceDir: path.resolve(workspaceDir),
    targetRelPath,
    childPidFile,
  };
}

function emitProtocolOutput(output: ActorProtocolOutput): void {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const targetAbsPath = path.join(args.workspaceDir, args.targetRelPath);

  // Read task description and target file as part of the controlled offline workflow.
  const taskPath = path.join(args.workspaceDir, "TASK.md");
  await readFile(taskPath, "utf8").catch(() => "");
  await readFile(targetAbsPath, "utf8").catch(() => "");

  switch (args.scenario) {
    case "fix_valid": {
      await writeFile(targetAbsPath, FIXED_TAGS_MJS, "utf8");
      emitProtocolOutput({
        source: "mock",
        isAi: false,
        scenario: "fix_valid",
        claimedStatus: "completed",
        summary: "Deterministic mock test double updated src/tags.mjs to filter empty tags while preserving order.",
        modifiedFiles: [args.targetRelPath],
      });
      return;
    }

    case "no_change": {
      // Exits 0 and claims completion without modifying any file (A2).
      emitProtocolOutput({
        source: "mock",
        isAi: false,
        scenario: "no_change",
        claimedStatus: "completed",
        summary: "Mock claims task completed, but deliberately did not modify any file.",
        modifiedFiles: [],
      });
      return;
    }

    case "wrong_implementation": {
      // Writes an incorrect implementation that drops duplicates and claims completion (A2).
      await writeFile(targetAbsPath, WRONG_TAGS_MJS, "utf8");
      emitProtocolOutput({
        source: "mock",
        isAi: false,
        scenario: "wrong_implementation",
        claimedStatus: "completed",
        summary: "Mock wrote an implementation that deduplicates tags and claimed completion.",
        modifiedFiles: [args.targetRelPath],
      });
      return;
    }

    case "non_zero_exit": {
      process.stderr.write("Simulated non-zero failure in mock test double.\n");
      process.exitCode = 2;
      return;
    }

    case "corrupted_output": {
      // Exits 0 but writes corrupted non-JSON protocol payload (A3).
      process.stdout.write("{\"source\":\"mock\", CORRUPTED_TRUNCATED_OUTPUT\n");
      process.exitCode = 0;
      return;
    }

    case "hang_with_child": {
      // Spawns a long-lived child process in the same process group and hangs until killed (A4).
      const grandchild = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 60000);"],
        {
          cwd: args.workspaceDir,
          shell: false,
          stdio: "ignore",
        },
      );
      if (args.childPidFile !== null && grandchild.pid !== undefined) {
        await writePidFileAtomically(
          args.childPidFile,
          `${JSON.stringify({ actorPid: process.pid, childPid: grandchild.pid })}\n`,
        );
      }
      process.stderr.write(
        `Mock actor hanging (pid=${String(process.pid)}, childPid=${String(grandchild.pid ?? "unknown")}).\n`,
      );
      // Keep event loop alive indefinitely until terminated by executor.
      await new Promise<void>(() => {
        setInterval(() => {
          // intentional hang
        }, 60_000);
      });
      return;
    }

    case "extra_file": {
      // Fixes approved file AND writes an unauthorized extra file (A5).
      await writeFile(targetAbsPath, FIXED_TAGS_MJS, "utf8");
      const extraPath = path.join(args.workspaceDir, "UNAPPROVED_EXTRA.txt");
      await writeFile(extraPath, "unauthorized extra file created by mock actor\n", "utf8");
      emitProtocolOutput({
        source: "mock",
        isAi: false,
        scenario: "extra_file",
        claimedStatus: "completed",
        summary: "Mock modified approved file and also created an unauthorized extra file.",
        modifiedFiles: [args.targetRelPath, "UNAPPROVED_EXTRA.txt"],
      });
      return;
    }

    case "symlink_escape": {
      // Fixes approved file AND creates a symlink escaping the workspace root (A5).
      await writeFile(targetAbsPath, FIXED_TAGS_MJS, "utf8");
      const linkPath = path.join(args.workspaceDir, "escaped-link");
      const outsideTarget = path.resolve(args.workspaceDir, "..");
      await symlink(outsideTarget, linkPath);
      emitProtocolOutput({
        source: "mock",
        isAi: false,
        scenario: "symlink_escape",
        claimedStatus: "completed",
        summary: "Mock created a symlink pointing outside the disposable workspace.",
        modifiedFiles: [args.targetRelPath, "escaped-link"],
      });
      return;
    }

    case "secret_in_logs": {
      // Fixes approved file while emitting synthetic test secrets in stderr and summary (A5).
      // Constructed dynamically so source files never contain literal secret-shaped tokens.
      const fakeAnthropicKey = ["sk", "ant", "FAKE_TEST_KEY_1234567890"].join("-");
      const fakeGeminiKey = ["AIzaSy", "FAKE_GEMINI_TEST_KEY_9876543210"].join("");
      const fakeBearer = ["fake", "jwt", "token", "abcdef1234567890"].join("-");
      const fakeGithubToken = ["ghp", "FAKEGITHUBTOKEN1234567890"].join("_");
      const fakeMarker = ["FAKE", "SECRET", "DO_NOT_LEAK_999"].join("_");

      await writeFile(targetAbsPath, FIXED_TAGS_MJS, "utf8");
      process.stderr.write(
        [
          "Diagnostic log containing synthetic test secrets:",
          `ANTHROPIC_API_KEY=${fakeAnthropicKey}`,
          `GEMINI_API_KEY=${fakeGeminiKey}`,
          `Authorization: Bearer ${fakeBearer}`,
          `GITHUB_TOKEN=${fakeGithubToken}`,
          `CUSTOM_MARKER=${fakeMarker}`,
        ].join("\n") + "\n",
      );
      emitProtocolOutput({
        source: "mock",
        isAi: false,
        scenario: "secret_in_logs",
        claimedStatus: "completed",
        summary: `Completed fix with synthetic secret ${fakeAnthropicKey} and ${fakeMarker} in summary.`,
        modifiedFiles: [args.targetRelPath],
      });
      return;
    }
  }
}

await main();
