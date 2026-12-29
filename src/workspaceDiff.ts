import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPathAllowedByPolicy } from "./pathPolicy.js";
import { executeProcess } from "./processExecutor.js";
import { redactText } from "./redaction.js";
import { isSafeRelativePosixPath, type WorkspaceDiffSummary } from "./types.js";

const CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 2_000_000;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface WorkspaceSnapshot {
  readonly rootRealPath: string;
  readonly files: ReadonlyMap<string, string>;
  readonly rawFiles?: ReadonlyMap<string, Buffer>;
  readonly binaryFiles?: ReadonlySet<string>;
  readonly symlinkViolations: readonly string[];
}

export interface ComputedWorkspaceDiff {
  readonly summary: WorkspaceDiffSummary;
  readonly diffText: string;
  readonly redactedDiffModified: boolean;
}

export interface PatchReplayOptions {
  readonly cleanRootDir: string;
  readonly patchText: string;
  readonly afterSnapshot?: WorkspaceSnapshot;
  readonly trustedAllowedPaths: readonly string[];
  readonly forbiddenPaths?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly ignoreDirs?: readonly string[];
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly confirmExitTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly extraSecrets?: readonly string[];
}

export type PatchReplayResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly exitConfirmed: boolean;
      readonly pid: number | null;
      readonly cancelled: boolean;
      readonly reason: string;
    };

interface DiffLineToken {
  readonly text: string;
  readonly hasNewline: boolean;
}

type DiffOp =
  | { readonly kind: "equal"; readonly token: DiffLineToken }
  | { readonly kind: "delete"; readonly token: DiffLineToken }
  | { readonly kind: "insert"; readonly token: DiffLineToken };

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

function decodeSnapshotFile(rawBuffer: Buffer): { readonly text: string; readonly isBinary: boolean } {
  if (rawBuffer.includes(0)) {
    return { text: rawBuffer.toString("latin1"), isBinary: true };
  }
  try {
    const decoded = UTF8_FATAL_DECODER.decode(rawBuffer);
    return { text: decoded, isBinary: false };
  } catch {
    return { text: rawBuffer.toString("latin1"), isBinary: true };
  }
}

export async function captureWorkspaceSnapshot(
  rootDir: string,
  options?: { readonly ignoreDirs?: readonly string[] },
): Promise<WorkspaceSnapshot> {
  const rootRealPath = await realpath(rootDir);
  const files = new Map<string, string>();
  const rawFiles = new Map<string, Buffer>();
  const binaryFiles = new Set<string>();
  const symlinkViolations: string[] = [];
  const ignoreDirSet = new Set(options?.ignoreDirs ?? []);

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
        if (ignoreDirSet.has(entryName)) {
          continue;
        }
        await walk(fullPath);
      } else if (info.isFile()) {
        const rawBuffer = await readFile(fullPath);
        const decoded = decodeSnapshotFile(rawBuffer);
        files.set(relPath, decoded.text);
        rawFiles.set(relPath, rawBuffer);
        if (decoded.isBinary) {
          binaryFiles.add(relPath);
        }
      }
    }
  }

  await walk(rootRealPath);
  return {
    rootRealPath,
    files,
    rawFiles,
    binaryFiles,
    symlinkViolations,
  };
}

export function computeWorkspaceSnapshotDigest(snapshot: WorkspaceSnapshot): string {
  const hash = createHash("sha256");
  const paths = [...snapshot.files.keys()].sort();
  for (const relPath of paths) {
    const rawBuf = snapshot.rawFiles?.get(relPath);
    const contentHash = createHash("sha256")
      .update(rawBuf ?? Buffer.from(snapshot.files.get(relPath) ?? "", "utf8"))
      .digest("hex");
    hash.update(`file:${relPath}:${contentHash}\n`);
  }
  for (const violation of [...snapshot.symlinkViolations].sort()) {
    hash.update(`symlink:${violation}\n`);
  }
  return hash.digest("hex");
}

function needsGitPathQuoting(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f || value[i] === "\"" || value[i] === "\\") {
      return true;
    }
  }
  return false;
}

function quoteGitPath(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  let out = "\"";
  for (const byte of bytes) {
    if (byte === 0x22) {
      out += "\\\"";
    } else if (byte === 0x5c) {
      out += "\\\\";
    } else if (byte === 0x09) {
      out += "\\t";
    } else if (byte === 0x0a) {
      out += "\\n";
    } else if (byte === 0x0d) {
      out += "\\r";
    } else if (byte < 0x20 || byte >= 0x7f) {
      out += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  out += "\"";
  return out;
}

function formatGitPrefixedPath(prefix: "a" | "b", relPath: string): string {
  const full = `${prefix}/${relPath}`;
  return needsGitPathQuoting(full) ? quoteGitPath(full) : full;
}

function unquoteGitPath(raw: string): string | null {
  if (!raw.startsWith("\"")) {
    return raw;
  }
  if (!raw.endsWith("\"") || raw.length < 2) {
    return null;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\") {
      const encoded = Buffer.from(ch ?? "", "utf8");
      for (const b of encoded) {
        bytes.push(b);
      }
      continue;
    }
    i += 1;
    const next = inner[i];
    if (next === undefined) {
      return null;
    }
    if (next === "\"") {
      bytes.push(0x22);
    } else if (next === "\\") {
      bytes.push(0x5c);
    } else if (next === "t") {
      bytes.push(0x09);
    } else if (next === "n") {
      bytes.push(0x0a);
    } else if (next === "r") {
      bytes.push(0x0d);
    } else if (next >= "0" && next <= "7") {
      const oct = inner.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) {
        return null;
      }
      bytes.push(Number.parseInt(oct, 8));
      i += 2;
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function splitContentToTokens(content: string): readonly DiffLineToken[] {
  if (content.length === 0) {
    return [];
  }
  const endsWithNewline = content.endsWith("\n");
  const body = endsWithNewline ? content.slice(0, -1) : content;
  const rawLines = body.split("\n");
  return rawLines.map((text, index) => ({
    text,
    hasNewline: index < rawLines.length - 1 || endsWithNewline,
  }));
}

function tokensEqual(a: DiffLineToken, b: DiffLineToken): boolean {
  return a.hasNewline === b.hasNewline && a.text === b.text;
}

function computeTokenDiffOps(
  oldTokens: readonly DiffLineToken[],
  newTokens: readonly DiffLineToken[],
): readonly DiffOp[] {
  let prefixLen = 0;
  while (
    prefixLen < oldTokens.length &&
    prefixLen < newTokens.length &&
    tokensEqual(oldTokens[prefixLen]!, newTokens[prefixLen]!)
  ) {
    prefixLen += 1;
  }

  let oldEnd = oldTokens.length;
  let newEnd = newTokens.length;
  while (
    oldEnd > prefixLen &&
    newEnd > prefixLen &&
    tokensEqual(oldTokens[oldEnd - 1]!, newTokens[newEnd - 1]!)
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    ops.push({ kind: "equal", token: oldTokens[i]! });
  }

  const midOld = oldTokens.slice(prefixLen, oldEnd);
  const midNew = newTokens.slice(prefixLen, newEnd);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0) {
    for (const token of midNew) {
      ops.push({ kind: "insert", token });
    }
  } else if (n === 0) {
    for (const token of midOld) {
      ops.push({ kind: "delete", token });
    }
  } else if (m * n <= MAX_LCS_CELLS) {
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      const oldTok = midOld[i]!;
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (tokensEqual(oldTok, midNew[j]!)) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (tokensEqual(midOld[i]!, midNew[j]!)) {
        ops.push({ kind: "equal", token: midOld[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        ops.push({ kind: "delete", token: midOld[i]! });
        i += 1;
      } else {
        ops.push({ kind: "insert", token: midNew[j]! });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "delete", token: midOld[i]! });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "insert", token: midNew[j]! });
      j += 1;
    }
  } else {
    for (const token of midOld) {
      ops.push({ kind: "delete", token });
    }
    for (const token of midNew) {
      ops.push({ kind: "insert", token });
    }
  }

  for (let i = oldEnd; i < oldTokens.length; i += 1) {
    ops.push({ kind: "equal", token: oldTokens[i]! });
  }
  return ops;
}

function buildUnifiedGitFileDiff(
  filePath: string,
  before: string | undefined,
  after: string | undefined,
  isBinary: boolean,
): string {
  const aPath = formatGitPrefixedPath("a", filePath);
  const bPath = formatGitPrefixedPath("b", filePath);
  const header: string[] = [`diff --git ${aPath} ${bPath}`];

  if (before === undefined && after !== undefined) {
    header.push("new file mode 100644");
  } else if (before !== undefined && after === undefined) {
    header.push("deleted file mode 100644");
  }

  if (isBinary) {
    const left = before === undefined ? "/dev/null" : aPath;
    const right = after === undefined ? "/dev/null" : bPath;
    header.push(`Binary files ${left} and ${right} differ`);
    return `${header.join("\n")}\n`;
  }

  const oldTokens = before === undefined ? [] : splitContentToTokens(before);
  const newTokens = after === undefined ? [] : splitContentToTokens(after);

  // Empty newly added or deleted file: standard Git diff header with mode line only.
  if (oldTokens.length === 0 && newTokens.length === 0) {
    if (before === undefined || after === undefined) {
      return `${header.join("\n")}\n`;
    }
    return "";
  }

  const ops = computeTokenDiffOps(oldTokens, newTokens);
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== "equal") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) {
    return "";
  }

  // Precompute 1-based old/new line numbers before each op.
  const oldLineAt: number[] = new Array<number>(ops.length + 1);
  const newLineAt: number[] = new Array<number>(ops.length + 1);
  let curOld = 1;
  let curNew = 1;
  for (let i = 0; i < ops.length; i += 1) {
    oldLineAt[i] = curOld;
    newLineAt[i] = curNew;
    const kind = ops[i]!.kind;
    if (kind === "equal" || kind === "delete") {
      curOld += 1;
    }
    if (kind === "equal" || kind === "insert") {
      curNew += 1;
    }
  }
  oldLineAt[ops.length] = curOld;
  newLineAt[ops.length] = curNew;

  // Group changes into unified diff hunks with up to CONTEXT_LINES context on both sides.
  const hunkRanges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const rangeStart = Math.max(0, idx - CONTEXT_LINES);
    const rangeEnd = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = hunkRanges[hunkRanges.length - 1];
    if (prev !== undefined && rangeStart <= prev.end + 1) {
      prev.end = rangeEnd;
    } else {
      hunkRanges.push({ start: rangeStart, end: rangeEnd });
    }
  }

  header.push(before === undefined ? "--- /dev/null" : `--- ${aPath}`);
  header.push(after === undefined ? "+++ /dev/null" : `+++ ${bPath}`);

  const lines: string[] = [...header];
  for (const range of hunkRanges) {
    let oldCount = 0;
    let newCount = 0;
    for (let i = range.start; i <= range.end; i += 1) {
      const kind = ops[i]!.kind;
      if (kind === "equal" || kind === "delete") {
        oldCount += 1;
      }
      if (kind === "equal" || kind === "insert") {
        newCount += 1;
      }
    }
    const oldStart = oldCount === 0 ? oldLineAt[range.start]! - 1 : oldLineAt[range.start]!;
    const newStart = newCount === 0 ? newLineAt[range.start]! - 1 : newLineAt[range.start]!;
    lines.push(`@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`);

    for (let i = range.start; i <= range.end; i += 1) {
      const op = ops[i]!;
      const prefix = op.kind === "equal" ? " " : op.kind === "delete" ? "-" : "+";
      lines.push(`${prefix}${op.token.text}`);
      if (!op.token.hasNewline) {
        lines.push("\\ No newline at end of file");
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

function hasFileContentChanged(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  relPath: string,
): boolean {
  const oldBuf = before.rawFiles?.get(relPath);
  const newBuf = after.rawFiles?.get(relPath);
  if (oldBuf !== undefined && newBuf !== undefined) {
    return Buffer.compare(oldBuf, newBuf) !== 0;
  }
  return before.files.get(relPath) !== after.files.get(relPath);
}

export function computeWorkspaceDiff(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  allowedPaths: readonly string[],
  extraSecrets?: readonly string[],
  policyOptions?: {
    readonly forbiddenPaths?: readonly string[];
    readonly protectedPaths?: readonly string[];
  },
): ComputedWorkspaceDiff {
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
    const isBinary =
      before.binaryFiles?.has(relPath) === true ||
      after.binaryFiles?.has(relPath) === true ||
      (oldContent !== undefined && oldContent.includes("\0")) ||
      (newContent !== undefined && newContent.includes("\0"));

    if (oldContent === undefined && newContent !== undefined) {
      addedFiles.push(relPath);
      changedFiles.push(relPath);
      diffChunks.push(buildUnifiedGitFileDiff(relPath, undefined, newContent, isBinary));
    } else if (oldContent !== undefined && newContent === undefined) {
      deletedFiles.push(relPath);
      changedFiles.push(relPath);
      diffChunks.push(buildUnifiedGitFileDiff(relPath, oldContent, undefined, isBinary));
    } else if (
      oldContent !== undefined &&
      newContent !== undefined &&
      hasFileContentChanged(before, after, relPath)
    ) {
      modifiedFiles.push(relPath);
      changedFiles.push(relPath);
      diffChunks.push(buildUnifiedGitFileDiff(relPath, oldContent, newContent, isBinary));
    }
  }

  const pathPolicy = {
    allowedPaths,
    ...(policyOptions?.forbiddenPaths !== undefined ? { forbiddenPaths: policyOptions.forbiddenPaths } : {}),
    ...(policyOptions?.protectedPaths !== undefined ? { protectedPaths: policyOptions.protectedPaths } : {}),
  };
  for (const relPath of changedFiles) {
    const verdict = isPathAllowedByPolicy(relPath, pathPolicy);
    if (!verdict.allowed) {
      unauthorizedPaths.push(relPath);
    }
  }

  const rawDiff = diffChunks.filter((chunk) => chunk.length > 0).join("");
  const redactedDiff = redactText(rawDiff, extraSecrets);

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
    redactedDiffModified: redactedDiff !== rawDiff,
  };
}

function parseGitDiffHeaderTokens(headerBody: string): { readonly left: string; readonly right: string } | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < headerBody.length) {
    while (i < headerBody.length && headerBody[i] === " ") {
      i += 1;
    }
    if (i >= headerBody.length) {
      break;
    }
    if (headerBody[i] === "\"") {
      let j = i + 1;
      let escaped = false;
      while (j < headerBody.length) {
        const ch = headerBody[j];
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === "\"") {
          break;
        }
        j += 1;
      }
      if (j >= headerBody.length) {
        return null;
      }
      const unquoted = unquoteGitPath(headerBody.slice(i, j + 1));
      if (unquoted === null) {
        return null;
      }
      tokens.push(unquoted);
      i = j + 1;
    } else {
      let j = i;
      while (j < headerBody.length && headerBody[j] !== " ") {
        j += 1;
      }
      tokens.push(headerBody.slice(i, j));
      i = j;
    }
  }
  if (tokens.length !== 2 || tokens[0] === undefined || tokens[1] === undefined) {
    return null;
  }
  return { left: tokens[0], right: tokens[1] };
}

function parsePatchPathHeader(line: string, marker: "--- " | "+++ "): string | null {
  const rest = line.slice(marker.length);
  if (rest === "/dev/null") {
    return "/dev/null";
  }
  if (rest.startsWith("\"")) {
    const endQuote = rest.lastIndexOf("\"");
    if (endQuote <= 0) {
      return null;
    }
    return unquoteGitPath(rest.slice(0, endQuote + 1));
  }
  const tabIdx = rest.indexOf("\t");
  return tabIdx === -1 ? rest : rest.slice(0, tabIdx);
}

function validateGitPatchSafety(
  patchText: string,
  trustedAllowedPaths: readonly string[],
  policyOptions?: {
    readonly forbiddenPaths?: readonly string[];
    readonly protectedPaths?: readonly string[];
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (patchText.trim().length === 0) {
    return { ok: false, reason: "Delivered workspace.diff is empty and cannot be replayed." };
  }
  const pathPolicy = {
    allowedPaths: trustedAllowedPaths,
    ...(policyOptions?.forbiddenPaths !== undefined ? { forbiddenPaths: policyOptions.forbiddenPaths } : {}),
    ...(policyOptions?.protectedPaths !== undefined ? { protectedPaths: policyOptions.protectedPaths } : {}),
  };
  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  let sawGitHeader = false;
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;

  const checkPrefixedAllowed = (rawPath: string, expectedPrefix: "a/" | "b/"): string | null => {
    if (!rawPath.startsWith(expectedPrefix)) {
      return null;
    }
    const rel = rawPath.slice(expectedPrefix.length);
    if (!isSafeRelativePosixPath(rel) || !isPathAllowedByPolicy(rel, pathPolicy).allowed) {
      return null;
    }
    return rel;
  };

  for (const line of lines) {
    if (inHunk && (remainingOld > 0 || remainingNew > 0)) {
      if (line.startsWith(" ")) {
        remainingOld -= 1;
        remainingNew -= 1;
        continue;
      }
      if (line.startsWith("-")) {
        remainingOld -= 1;
        continue;
      }
      if (line.startsWith("+")) {
        remainingNew -= 1;
        continue;
      }
      if (line === "\\ No newline at end of file") {
        continue;
      }
      return { ok: false, reason: "Delivered workspace.diff contains malformed hunk lines." };
    }
    if (inHunk && line === "\\ No newline at end of file") {
      continue;
    }
    inHunk = false;

    if (line.startsWith("diff --git ")) {
      sawGitHeader = true;
      const pair = parseGitDiffHeaderTokens(line.slice("diff --git ".length));
      if (pair === null) {
        return { ok: false, reason: "Delivered workspace.diff has malformed diff --git header." };
      }
      const leftRel = checkPrefixedAllowed(pair.left, "a/");
      const rightRel = checkPrefixedAllowed(pair.right, "b/");
      if (leftRel === null || rightRel === null || leftRel !== rightRel) {
        return {
          ok: false,
          reason: `Delivered workspace.diff targets disallowed or mismatched path (${pair.left} -> ${pair.right}).`,
        };
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match === null) {
        return { ok: false, reason: "Delivered workspace.diff contains an invalid hunk header." };
      }
      remainingOld = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      remainingNew = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
      inHunk = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const parsed = parsePatchPathHeader(line, "--- ");
      if (parsed === null || (parsed !== "/dev/null" && checkPrefixedAllowed(parsed, "a/") === null)) {
        return { ok: false, reason: `Delivered workspace.diff has unauthorized source path: ${line}` };
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const parsed = parsePatchPathHeader(line, "+++ ");
      if (parsed === null || (parsed !== "/dev/null" && checkPrefixedAllowed(parsed, "b/") === null)) {
        return { ok: false, reason: `Delivered workspace.diff has unauthorized target path: ${line}` };
      }
      continue;
    }
    if (
      line.startsWith("GIT binary patch") ||
      line.startsWith("Binary files ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ") ||
      line.includes("120000")
    ) {
      return {
        ok: false,
        reason: "Delivered workspace.diff contains unsupported binary, rename, or symlink patch directives.",
      };
    }
  }

  if (!sawGitHeader) {
    return {
      ok: false,
      reason: "Delivered workspace.diff is not a standard Git patch (missing diff --git header).",
    };
  }
  if (remainingOld !== 0 || remainingNew !== 0) {
    return {
      ok: false,
      reason: "Delivered workspace.diff is truncated or has mismatched hunk line counts.",
    };
  }
  return { ok: true };
}

function compareWorkspaceSnapshots(
  expected: WorkspaceSnapshot,
  actual: WorkspaceSnapshot,
): readonly string[] {
  const mismatches: string[] = [];
  const allPaths = new Set<string>([...expected.files.keys(), ...actual.files.keys()]);
  for (const relPath of [...allPaths].sort()) {
    const expExists = expected.files.has(relPath);
    const actExists = actual.files.has(relPath);
    if (!expExists || !actExists) {
      mismatches.push(relPath);
      continue;
    }
    if (hasFileContentChanged(expected, actual, relPath)) {
      mismatches.push(relPath);
    }
  }
  return mismatches;
}

/**
 * Applies the actual persisted workspace.diff patch onto a fresh clean copy via `git apply`
 * and verifies byte-for-byte that the replayed workspace matches the verified candidate snapshot.
 */
export async function applyDeliveredPatchToCleanWorkspace(
  options: PatchReplayOptions,
): Promise<PatchReplayResult> {
  const cleanRealRoot = await realpath(options.cleanRootDir);
  const safetyCheck = validateGitPatchSafety(options.patchText, options.trustedAllowedPaths, {
    ...(options.forbiddenPaths !== undefined ? { forbiddenPaths: options.forbiddenPaths } : {}),
    ...(options.protectedPaths !== undefined ? { protectedPaths: options.protectedPaths } : {}),
  });
  if (!safetyCheck.ok) {
    return {
      ok: false,
      exitConfirmed: true,
      pid: null,
      cancelled: false,
      reason: redactText(safetyCheck.reason, options.extraSecrets),
    };
  }

  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const applyExec = await executeProcess({
    executable: "git",
    args: ["-c", `core.hooksPath=${nullDevice}`, "apply", "--whitespace=nowarn", "-"],
    cwd: cleanRealRoot,
    env: {
      GIT_CEILING_DIRECTORIES: path.dirname(cleanRealRoot),
      GIT_CONFIG_GLOBAL: nullDevice,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
    stdin: options.patchText,
    timeoutMs: options.timeoutMs ?? 15_000,
    killGraceMs: options.killGraceMs ?? 400,
    confirmExitTimeoutMs: options.confirmExitTimeoutMs ?? 1500,
    maxOutputBytes: 64 * 1024,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  if (!applyExec.summary.exitConfirmed) {
    return {
      ok: false,
      exitConfirmed: false,
      pid: applyExec.summary.pid,
      cancelled: false,
      reason: "Clean-copy git apply process exit could not be confirmed.",
    };
  }

  if (applyExec.summary.cancelled || options.signal?.aborted) {
    return {
      ok: false,
      exitConfirmed: true,
      pid: applyExec.summary.pid,
      cancelled: true,
      reason: "Run was cancelled while applying workspace.diff to clean replay workspace.",
    };
  }

  if (applyExec.summary.spawnErrorCode !== null || applyExec.summary.exitCode !== 0) {
    const detail = redactText(applyExec.stderr.trim() || applyExec.stdout.trim(), options.extraSecrets);
    return {
      ok: false,
      exitConfirmed: true,
      pid: applyExec.summary.pid,
      cancelled: false,
      reason:
        applyExec.summary.spawnErrorCode !== null
          ? `Failed to execute git apply for clean-copy replay (${applyExec.summary.spawnErrorCode}): ${detail}`
          : `Delivered workspace.diff could not be applied cleanly via git apply (exitCode=${String(applyExec.summary.exitCode)}): ${detail}`,
    };
  }

  const replayedSnapshot = await captureWorkspaceSnapshot(
    cleanRealRoot,
    options.ignoreDirs !== undefined ? { ignoreDirs: options.ignoreDirs } : undefined,
  );
  if (replayedSnapshot.symlinkViolations.length > 0) {
    return {
      ok: false,
      exitConfirmed: true,
      pid: applyExec.summary.pid,
      cancelled: false,
      reason: redactText(
        `Clean-copy replay produced symlink violations: ${replayedSnapshot.symlinkViolations.join("; ")}`,
        options.extraSecrets,
      ),
    };
  }

  if (options.afterSnapshot !== undefined) {
    const mismatches = compareWorkspaceSnapshots(options.afterSnapshot, replayedSnapshot);
    if (mismatches.length > 0) {
      return {
        ok: false,
        exitConfirmed: true,
        pid: applyExec.summary.pid,
        cancelled: false,
        reason: redactText(
          `Delivered workspace.diff applied cleanly, but replayed file contents differ from the verified candidate (${mismatches.join(", ")}); patch is not faithfully reproducible (e.g. altered by redaction or corruption).`,
          options.extraSecrets,
        ),
      };
    }
  }

  return { ok: true };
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
