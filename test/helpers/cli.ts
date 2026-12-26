import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeProcess } from "../../src/processExecutor.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI_JS = path.join(REPO_ROOT, "dist", "src", "cli.js");

export async function runCli(args: readonly string[]): Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const result = await executeProcess({
    executable: process.execPath,
    args: [CLI_JS, ...args],
    cwd: REPO_ROOT,
    timeoutMs: 30_000,
  });
  return { exitCode: result.summary.exitCode, stdout: result.stdout, stderr: result.stderr };
}
