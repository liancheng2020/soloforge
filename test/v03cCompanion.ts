import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

// Compile only the two generated files. Never load project scripts, dependencies
// or compiler plugins. Match FeedRelay's NodeNext ESM test configuration.
export async function verifyGeneratedCompanion(replayRoot: string): Promise<number> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "sf-companion-"));
  try {
    for (const file of ["web/uncertain-filter.ts", "test/uncertain-filter.test.ts"]) {
      await mkdir(path.join(cwd, path.dirname(file)), { recursive: true });
      await copyFile(path.join(replayRoot, file), path.join(cwd, file));
    }
    await writeFile(path.join(cwd, "package.json"), '{"type":"module"}\n');
    // Do not inherit NODE_TEST_CONTEXT. Node silently skips nested test files.
    const options = { cwd, encoding: "utf8" as const, timeout: 15_000, env: { PATH: process.env["PATH"] } };
    const typeRoots = path.dirname(path.dirname(require.resolve("@types/node/package.json")));
    execFileSync(process.execPath, [
      require.resolve("typescript/bin/tsc"), "--module", "NodeNext", "--moduleResolution", "NodeNext",
      "--target", "ES2023", "--strict", "--esModuleInterop", "--skipLibCheck", "--noEmitOnError",
      "--types", "node", "--typeRoots", typeRoots, "--outDir", "out", "test/uncertain-filter.test.ts",
    ], options);
    const tap = execFileSync(process.execPath, [
      "--test", "--test-reporter=tap", "out/test/uncertain-filter.test.js",
    ], options);
    const passed = Number(/^# pass (\d+)$/m.exec(tap)?.[1]);
    assert.ok(passed > 0, "The generated companion must actually run and pass at least one test");
    assert.match(tap, /^# skipped 0$/m);
    assert.match(tap, /^# todo 0$/m);
    return passed;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
