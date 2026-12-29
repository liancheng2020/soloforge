import { mkdtemp, mkdir, rm, stat, writeFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const FIXTURE_ALLOWED_FILE = "src/tags.mjs";
export const FIXTURE_ALLOWED_PATHS: readonly string[] = [FIXTURE_ALLOWED_FILE] as const;

const TEMP_PREFIX = "soloforge-v01a-fixture-";

export interface DisposableFixture {
  readonly rootDir: string;
  readonly allowedPaths: readonly string[];
  readonly targetFilePath: string;
  readonly taskDescription: string;
}

export interface FixturePreviewFile {
  readonly path: string;
  readonly content: string;
}

export interface DisposableFixturePreview {
  readonly workspaceMode: "disposable_temp_fixture";
  readonly allowedPaths: readonly string[];
  readonly taskPrompt: string;
  readonly files: readonly FixturePreviewFile[];
}

const FIXTURE_PACKAGE_JSON = `${JSON.stringify(
  {
    name: "fictional-tag-cleaner",
    version: "0.0.1",
    private: true,
    type: "module",
    description: "Fictional V01-A fixture for offline executor verification",
  },
  null,
  2,
)}\n`;

const FIXTURE_TASK_MD = [
  "# Fictional Task: removeEmptyTags",
  "",
  "Fix removeEmptyTags(tags) in src/tags.mjs:",
  "",
  "- Remove empty tags (empty string or whitespace-only strings).",
  "- Preserve original order, including duplicate non-empty tags.",
  "- Example: [\"A\", \"\", \"B\", \"A\"] -> [\"A\", \"B\", \"A\"].",
  "- Handle empty arrays ([] -> []) and all-empty arrays ([\"\", \"   \"] -> []).",
  "- Only modify src/tags.mjs.",
  "",
].join("\n");

const BUGGY_TAGS_MJS = [
  "/**",
  " * Remove empty tags while preserving original order (including duplicates).",
  " * Baseline buggy implementation: fails to filter out empty tags.",
  " *",
  " * @param {readonly string[]} tags",
  " * @returns {string[]}",
  " */",
  "export function removeEmptyTags(tags) {",
  "  if (!Array.isArray(tags)) {",
  "    throw new TypeError(\"tags must be an array\");",
  "  }",
  "  // Intentional baseline bug for V01-A verification",
  "  return [...tags];",
  "}",
  "",
].join("\n");

async function hasGitDirectoryInAncestors(dirPath: string): Promise<boolean> {
  let current = path.resolve(dirPath);
  while (true) {
    const gitCandidate = path.join(current, ".git");
    try {
      await stat(gitCandidate);
      return true;
    } catch {
      // Continue walking upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export function rejectRealRepositoryPath(requestedRepoPath: string | undefined): void {
  if (requestedRepoPath !== undefined && requestedRepoPath.trim().length > 0) {
    throw new Error(
      `V01-A offline boundary violation: real repository paths are not accepted (received: ${requestedRepoPath}). Only disposable temporary fixtures are allowed.`,
    );
  }
}

export function getDisposableFixturePreview(): DisposableFixturePreview {
  return {
    workspaceMode: "disposable_temp_fixture",
    allowedPaths: FIXTURE_ALLOWED_PATHS,
    taskPrompt: FIXTURE_TASK_MD,
    files: [
      { path: "package.json", content: FIXTURE_PACKAGE_JSON },
      { path: "TASK.md", content: FIXTURE_TASK_MD },
      { path: FIXTURE_ALLOWED_FILE, content: BUGGY_TAGS_MJS },
    ],
  };
}

export async function createDisposableFixture(): Promise<DisposableFixture> {
  const tmpRoot = await realpath(os.tmpdir());
  const rootDir = await mkdtemp(path.join(tmpRoot, TEMP_PREFIX));

  if (await hasGitDirectoryInAncestors(rootDir)) {
    await rm(rootDir, { recursive: true, force: true });
    throw new Error(
      `Disposable fixture directory unexpectedly resides inside a Git repository: ${rootDir}`,
    );
  }

  const srcDir = path.join(rootDir, "src");
  await mkdir(srcDir, { recursive: true });
  await writeFile(path.join(rootDir, "package.json"), FIXTURE_PACKAGE_JSON, "utf8");
  await writeFile(path.join(rootDir, "TASK.md"), FIXTURE_TASK_MD, "utf8");
  const targetFilePath = path.join(rootDir, FIXTURE_ALLOWED_FILE);
  await writeFile(targetFilePath, BUGGY_TAGS_MJS, "utf8");

  return {
    rootDir,
    allowedPaths: FIXTURE_ALLOWED_PATHS,
    targetFilePath,
    taskDescription: FIXTURE_TASK_MD,
  };
}

export async function cleanupDisposableFixture(rootDir: string): Promise<void> {
  const tmpRoot = await realpath(os.tmpdir());
  const resolved = path.resolve(rootDir);
  const expectedPrefix = path.join(tmpRoot, TEMP_PREFIX);
  if (!resolved.startsWith(expectedPrefix)) {
    throw new Error(`Refusing to remove non-disposable directory: ${resolved}`);
  }
  await rm(resolved, { recursive: true, force: true });
}
