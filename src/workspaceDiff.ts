import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactText } from "./redaction.js";
import { isSafeRelativePosixPath, type WorkspaceDiffSummary } from "./types.js";

export interface WorkspaceSnapshot {
  readonly rootRealPath: string;
  readonly files: ReadonlyMap<string, string>;
  readonly symlinkViolations: readonly string[];
}

export interface ComputedWorkspaceDiff {
  readonly summary: WorkspaceDiffSummary;
  readonly diffText: string;
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join("/");
}

function isWithinRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const relative = path.relative(rootRealPath, candidateRealPath);
  if (relative === "") {
    return true;
  }
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export async function captureWorkspaceSnapshot(rootDir: string): Promise<WorkspaceSnapshot> {
  const rootRealPath = await realpath(rootDir);
  const files = new Map<string, string>();
  const symlinkViolations: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir);
    entries.sort();
    for (const entryName of entries) {
      const fullPath = path.join(currentDir, entryName);
      const relPath = toPosixRelative(rootRealPath, fullPath);
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        let linkTarget = "<unreadable>";
        try {
          linkTarget = await readlink(fullPath);
        } catch {
          // keep fallback
        }
        const resolvedTarget = path.resolve(path.dirname(fullPath), linkTarget);
        const escapesRoot = !isWithinRoot(rootRealPath, resolvedTarget);
        symlinkViolations.push(
          escapesRoot
            ? `${relPath} -> ${linkTarget} (escapes workspace root)`
            : `${relPath} -> ${linkTarget} (symlink forbidden in fixture workspace)`,
        );
        continue;
      }

      const entryRealPath = await realpath(fullPath);
      if (!isWithinRoot(rootRealPath, entryRealPath)) {
        symlinkViolations.push(`${relPath} (resolved path escapes workspace root)`);
        continue;
      }

      if (info.isDirectory()) {
        await walk(fullPath);
      } else if (info.isFile()) {
        const content = await readFile(fullPath, "utf8");
        files.set(relPath, content);
      }
    }
  }

  await walk(rootRealPath);
  return {
    rootRealPath,
    files,
    symlinkViolations,
  };
}

function buildSimpleFileDiff(filePath: string, before: string | undefined, after: string | undefined): string {
  const header = [`--- a/${filePath}`, `+++ b/${filePath}`];
  const beforeLines = before === undefined ? [] : before.split("\n");
  const afterLines = after === undefined ? [] : after.split("\n");

  const body: string[] = [];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  let firstDiff = 0;
  while (
    firstDiff < beforeLines.length &&
    firstDiff < afterLines.length &&
    beforeLines[firstDiff] === afterLines[firstDiff]
  ) {
    firstDiff += 1;
  }

  let beforeEnd = beforeLines.length - 1;
  let afterEnd = afterLines.length - 1;
  while (
    beforeEnd >= firstDiff &&
    afterEnd >= firstDiff &&
    beforeLines[beforeEnd] === afterLines[afterEnd]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  if (firstDiff === maxLen && beforeLines.length === afterLines.length) {
    return "";
  }

  body.push(
    `@@ -${firstDiff + 1},${Math.max(0, beforeEnd - firstDiff + 1)} +${firstDiff + 1},${Math.max(0, afterEnd - firstDiff + 1)} @@`,
  );
  for (let i = firstDiff; i <= beforeEnd; i += 1) {
    const line = beforeLines[i];
    if (line !== undefined) {
      body.push(`-${line}`);
    }
  }
  for (let i = firstDiff; i <= afterEnd; i += 1) {
    const line = afterLines[i];
    if (line !== undefined) {
      body.push(`+${line}`);
    }
  }
  return [...header, ...body].join("\n");
}

export function computeWorkspaceDiff(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  allowedPaths: readonly string[],
): ComputedWorkspaceDiff {
  const allowedSet = new Set(allowedPaths);
  const allPaths = new Set<string>([...before.files.keys(), ...after.files.keys()]);
  const sortedPaths = [...allPaths].sort();

  const addedFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const changedFiles: string[] = [];
  const unauthorizedPaths: string[] = [];
  const diffChunks: string[] = [];

  for (const relPath of sortedPaths) {
    const oldContent = before.files.get(relPath);
    const newContent = after.files.get(relPath);
    if (oldContent === undefined && newContent !== undefined) {
      addedFiles.push(relPath);
      changedFiles.push(relPath);
      diffChunks.push(buildSimpleFileDiff(relPath, undefined, newContent));
    } else if (oldContent !== undefined && newContent === undefined) {
      deletedFiles.push(relPath);
      changedFiles.push(relPath);
      diffChunks.push(buildSimpleFileDiff(relPath, oldContent, undefined));
    } else if (oldContent !== undefined && newContent !== undefined && oldContent !== newContent) {
      modifiedFiles.push(relPath);
      changedFiles.push(relPath);
      diffChunks.push(buildSimpleFileDiff(relPath, oldContent, newContent));
    }
  }

  for (const relPath of changedFiles) {
    const normalized = path.posix.normalize(relPath);
    const isTraversal = normalized.startsWith("..") || path.posix.isAbsolute(normalized);
    if (isTraversal || !allowedSet.has(normalized)) {
      unauthorizedPaths.push(relPath);
    }
  }

  const rawDiff = diffChunks.filter((chunk) => chunk.length > 0).join("\n\n");
  const redactedDiff = redactText(rawDiff);

  return {
    summary: {
      allowedPaths: [...allowedPaths],
      changedFiles,
      addedFiles,
      modifiedFiles,
      deletedFiles,
      unauthorizedPaths,
      symlinkViolations: [...after.symlinkViolations],
      diffPath: null,
    },
    diffText: redactedDiff,
  };
}

export async function applyApprovedChangesToCleanWorkspace(
  cleanRootDir: string,
  diffSummary: WorkspaceDiffSummary,
  afterSnapshot: WorkspaceSnapshot,
  trustedAllowedPaths: readonly string[],
): Promise<void> {
  const cleanRealRoot = await realpath(cleanRootDir);
  const allowedSet = new Set(trustedAllowedPaths);

  const resolveSafeTarget = (relPath: string): string => {
    if (!isSafeRelativePosixPath(relPath) || !allowedSet.has(relPath)) {
      throw new Error(`Refusing to replay unapproved path into clean workspace: ${relPath}`);
    }
    const resolved = path.resolve(cleanRealRoot, ...relPath.split("/"));
    if (!isWithinRoot(cleanRealRoot, resolved)) {
      throw new Error(`Replay target path escapes clean workspace: ${relPath}`);
    }
    return resolved;
  };

  for (const relPath of [...diffSummary.addedFiles, ...diffSummary.modifiedFiles]) {
    const content = afterSnapshot.files.get(relPath);
    if (content === undefined) {
      throw new Error(`Missing candidate snapshot content for approved file: ${relPath}`);
    }
    const targetAbs = resolveSafeTarget(relPath);
    await mkdir(path.dirname(targetAbs), { recursive: true });
    await writeFile(targetAbs, content, "utf8");
  }

  for (const relPath of diffSummary.deletedFiles) {
    const targetAbs = resolveSafeTarget(relPath);
    await rm(targetAbs, { force: true });
  }
}
