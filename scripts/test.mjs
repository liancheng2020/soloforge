import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

// Source is authoritative. A stale dist/ must neither run deleted suites nor hide missing builds.
const browserOnly = process.argv.includes("--web");
// These integration suites exercise Chromium alongside process and repository checks.
const mixedBrowserSuites = new Set([
  "v03cIsolatedPractice.test.ts", "v04aBackgroundRecovery.test.ts",
  "v04b1FourRoleDecision.test.ts", "v05cSecondRepoReuse.test.ts",
]);
const files = readdirSync("test", { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".test.ts"))
  .map(entry => path.join(entry.parentPath, entry.name))
  .filter(file => !file.startsWith(path.join("test", "fixtures") + path.sep))
  .filter(file => !browserOnly || mixedBrowserSuites.has(path.basename(file)) || file.startsWith(path.join("test", "browser") + path.sep))
  .sort()
  .map(file => path.join("dist", file.replace(/\.ts$/, ".js")));
if (!files.length) throw new Error("No SoloForge test suites discovered");
for (const file of files) {
  if (!existsSync(file)) throw new Error(`Missing compiled suite: ${file}`);
}
console.log(`Running ${files.length} SoloForge suites`);
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=3", ...files], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
