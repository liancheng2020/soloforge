import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "../../workspace/pathPolicy.js";
import {
  isPathWithinRoot,
  ISOLATED_WORKSPACE_IGNORE_DIRS,
  type V03CIsolatedProjectConfig,
} from "../../workspace/isolatedWorkspace.js";

async function listAllowedRepoFiles(
  rootDir: string,
  config: V03CIsolatedProjectConfig,
): Promise<readonly string[]> {
  const rootReal = realpathSync(rootDir);
  const applied = applyConstraintsToPathPolicy(
    { allowedPaths: config.allowedPaths, forbiddenPaths: config.forbiddenPaths, protectedPaths: config.protectedPaths },
    config.constraints,
  );
  if (applied.constraintError !== null) {
    return [];
  }
  const found: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (ISOLATED_WORKSPACE_IGNORE_DIRS.includes(entry.name)) continue;
        const realDir = realpathSync(abs);
        if (!isPathWithinRoot(rootReal, realDir)) continue;
        await walk(abs);
      } else if (entry.isFile()) {
        const realFile = realpathSync(abs);
        if (!isPathWithinRoot(rootReal, realFile)) continue;
        const rel = path.relative(rootReal, realFile).split(path.sep).join("/");
        if (
          isPathAllowedByPolicy(rel, {
            allowedPaths: config.allowedPaths,
            forbiddenPaths: applied.effectiveForbiddenPaths,
            protectedPaths: config.protectedPaths,
            ...(applied.hasAllowlistConstraint
              ? { requiredAllowedPatterns: applied.effectiveAllowedPaths }
              : {}),
          }).allowed
        ) {
          found.push(rel);
        }
      }
    }
  }
  await walk(rootReal);
  return found;
}

export async function discoverDeliveryFilterEntry(
  workspaceDir: string,
  config: V03CIsolatedProjectConfig,
): Promise<{ readonly entryFile: string; readonly content: string } | null> {
  const allowedFiles = await listAllowedRepoFiles(workspaceDir, config);
  for (const rel of allowedFiles) {
    if (!rel.endsWith(".vue")) continue;
    const content = await readFile(path.join(workspaceDir, rel), "utf8");
    if (
      content.includes("statusFilter") &&
      content.includes("filter-bar") &&
      content.includes("updates-table") &&
      content.includes("/items?page=")
    ) {
      return { entryFile: rel, content };
    }
  }
  return null;
}
