import { redactText } from "../security/redaction.js";

export const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
export const DEFAULT_MAX_DIFF_TOTAL_LINES = 4000;
export const DEFAULT_MAX_DIFF_LINES_PER_FILE = 2000;
export const DEFAULT_MAX_DIFF_LINE_CHARS = 2000;
export const DEFAULT_MAX_DIFF_HUNKS_PER_FILE = 200;
export const DEFAULT_MAX_DIFF_TOTAL_HUNKS = 500;
export const DEFAULT_MAX_DIFF_FILES = 100;
export const DIFF_LINE_TRUNCATION_SUFFIX = "…（单行已截断）";

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed" | "binary";

export interface ParsedDiffLine {
  readonly kind: "context" | "add" | "delete" | "meta";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  readonly content: string;
  readonly lineTruncated: boolean;
}

export interface ParsedDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly ParsedDiffLine[];
}

export interface ParsedDiffFileSummary {
  readonly path: string;
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly status: DiffFileStatus;
  readonly isBinary: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly totalLines: number;
}

export interface ParsedDiffFile extends ParsedDiffFileSummary {
  readonly hunks: readonly ParsedDiffHunk[];
  readonly truncated: boolean;
  readonly omittedLines: number;
  readonly omittedHunks: number;
}

export interface ParsedUnifiedDiff {
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
  readonly omittedLines: number;
  readonly omittedHunks: number;
  readonly omittedFiles: number;
  readonly files: readonly ParsedDiffFile[];
  readonly fileSummaries: readonly ParsedDiffFileSummary[];
  readonly selectedFile: string | null;
  readonly selectedFileFound: boolean;
}

export interface ParseUnifiedDiffOptions {
  readonly fileFilter?: string | null;
  readonly maxBytes?: number;
  readonly maxTotalLines?: number;
  readonly maxLinesPerFile?: number;
  readonly maxLineChars?: number;
  readonly maxHunksPerFile?: number;
  readonly maxTotalHunks?: number;
  readonly maxFiles?: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripGitPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function stripHeaderTimestamp(raw: string): string {
  const tabIndex = raw.indexOf("\t");
  return (tabIndex >= 0 ? raw.slice(0, tabIndex) : raw).trim();
}

function parseDiffGitHeader(line: string): { readonly oldPath: string; readonly newPath: string } | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length).trim();
  if (rest.startsWith('"')) {
    const quotedMatch = /^"((?:\\.|[^"\\])*)"\s+"((?:\\.|[^"\\])*)"$/.exec(rest);
    if (quotedMatch !== null && quotedMatch[1] !== undefined && quotedMatch[2] !== undefined) {
      return {
        oldPath: stripGitPrefix(unquoteGitPath(`"${quotedMatch[1]}"`)),
        newPath: stripGitPrefix(unquoteGitPath(`"${quotedMatch[2]}"`)),
      };
    }
  }
  const marker = rest.lastIndexOf(" b/");
  if (rest.startsWith("a/") && marker > 0) {
    return {
      oldPath: stripGitPrefix(rest.slice(0, marker)),
      newPath: stripGitPrefix(rest.slice(marker + 1)),
    };
  }
  const parts = rest.split(/\s+/);
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (parts.length >= 2 && first !== undefined && last !== undefined) {
    return {
      oldPath: stripGitPrefix(unquoteGitPath(first)),
      newPath: stripGitPrefix(unquoteGitPath(last)),
    };
  }
  return null;
}

function clampLine(text: string, maxChars: number): { readonly content: string; readonly lineTruncated: boolean } {
  if (text.length <= maxChars) {
    return { content: text, lineTruncated: false };
  }
  const safeMax = Math.max(0, maxChars);
  if (safeMax <= DIFF_LINE_TRUNCATION_SUFFIX.length) {
    return {
      content: DIFF_LINE_TRUNCATION_SUFFIX.slice(0, safeMax),
      lineTruncated: true,
    };
  }
  const prefixLength = safeMax - DIFF_LINE_TRUNCATION_SUFFIX.length;
  return {
    content: `${text.slice(0, prefixLength)}${DIFF_LINE_TRUNCATION_SUFFIX}`,
    lineTruncated: true,
  };
}

interface MutableDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedDiffLine[];
}

interface PendingDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  emittedHunk: MutableDiffHunk | null;
  countedOmitted: boolean;
}

interface MutableDiffFile {
  path: string;
  oldPath: string | null;
  newPath: string | null;
  status: DiffFileStatus;
  isBinary: boolean;
  additions: number;
  deletions: number;
  totalLines: number;
  emittedLines: number;
  seenHunkCount: number;
  hasSeenNewFileHeader: boolean;
  includedInFiles: boolean;
  hunks: MutableDiffHunk[];
  truncated: boolean;
  omittedLines: number;
  omittedHunks: number;
}

function createDiffFile(filePath: string, oldPath: string | null, newPath: string | null): MutableDiffFile {
  return {
    path: filePath,
    oldPath,
    newPath,
    status: "modified",
    isBinary: false,
    additions: 0,
    deletions: 0,
    totalLines: 0,
    emittedLines: 0,
    seenHunkCount: 0,
    hasSeenNewFileHeader: false,
    includedInFiles: false,
    hunks: [],
    truncated: false,
    omittedLines: 0,
    omittedHunks: 0,
  };
}

export function parseUnifiedDiff(
  rawDiffText: string,
  options: ParseUnifiedDiffOptions = {},
): ParsedUnifiedDiff {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const maxTotalLines = options.maxTotalLines ?? DEFAULT_MAX_DIFF_TOTAL_LINES;
  const maxLinesPerFile = options.maxLinesPerFile ?? DEFAULT_MAX_DIFF_LINES_PER_FILE;
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_DIFF_LINE_CHARS;
  const maxHunksPerFile = options.maxHunksPerFile ?? DEFAULT_MAX_DIFF_HUNKS_PER_FILE;
  const maxTotalHunks = options.maxTotalHunks ?? DEFAULT_MAX_DIFF_TOTAL_HUNKS;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_DIFF_FILES;
  const fileFilter = options.fileFilter ?? null;

  const redacted = redactText(rawDiffText);
  const totalBytes = Buffer.byteLength(redacted, "utf8");
  const normalized = redacted.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const allLines = normalized.length === 0 ? [] : normalized.split("\n");
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const totalLines = allLines.length;

  const parsedFiles: MutableDiffFile[] = [];
  let currentFile: MutableDiffFile | null = null;
  let currentHunk: PendingDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let remainingOld = 0;
  let remainingNew = 0;
  let emittedBodyLines = 0;
  let emittedHunks = 0;
  let emittedFiles = 0;
  let emittedBytes = 0;
  let globalTruncated = false;
  let globalOmittedLines = 0;
  let globalOmittedHunks = 0;
  let globalOmittedFiles = 0;

  const ensureFile = (fallbackPath: string): MutableDiffFile => {
    if (currentFile === null) {
      currentFile = createDiffFile(fallbackPath, fallbackPath, fallbackPath);
      parsedFiles.push(currentFile);
    }
    return currentFile;
  };

  const shouldKeepHunksFor = (file: MutableDiffFile): boolean =>
    fileFilter === null || file.path === fileFilter || file.oldPath === fileFilter || file.newPath === fileFilter;

  const markLineOmitted = (file: MutableDiffFile, hunk: PendingDiffHunk): void => {
    file.truncated = true;
    file.omittedLines += 1;
    globalTruncated = true;
    globalOmittedLines += 1;
    if (hunk.emittedHunk === null && !hunk.countedOmitted) {
      hunk.countedOmitted = true;
      file.omittedHunks += 1;
      globalOmittedHunks += 1;
    }
  };

  const emitHunkLine = (
    file: MutableDiffFile,
    hunk: PendingDiffHunk,
    kind: ParsedDiffLine["kind"],
    oldNum: number | null,
    newNum: number | null,
    bodyText: string,
  ): void => {
    if (!shouldKeepHunksFor(file)) {
      return;
    }
    if (!file.includedInFiles && fileFilter === null && emittedFiles >= maxFiles) {
      markLineOmitted(file, hunk);
      return;
    }
    const clamped = clampLine(bodyText, maxLineChars);
    const lineBytes = Buffer.byteLength(clamped.content, "utf8") + 1;

    if (hunk.emittedHunk === null) {
      const headerBytes = Buffer.byteLength(hunk.header, "utf8") + 1;
      if (
        file.hunks.length >= maxHunksPerFile ||
        emittedHunks >= maxTotalHunks ||
        file.emittedLines >= maxLinesPerFile ||
        emittedBodyLines >= maxTotalLines ||
        emittedBytes + headerBytes + lineBytes > maxBytes
      ) {
        markLineOmitted(file, hunk);
        return;
      }
      if (!file.includedInFiles) {
        file.includedInFiles = true;
        emittedFiles += 1;
      }
      const materialized: MutableDiffHunk = {
        header: hunk.header,
        oldStart: hunk.oldStart,
        oldCount: hunk.oldCount,
        newStart: hunk.newStart,
        newCount: hunk.newCount,
        lines: [],
      };
      hunk.emittedHunk = materialized;
      file.hunks.push(materialized);
      emittedHunks += 1;
      emittedBytes += headerBytes;
    } else if (
      file.emittedLines >= maxLinesPerFile ||
      emittedBodyLines >= maxTotalLines ||
      emittedBytes + lineBytes > maxBytes
    ) {
      markLineOmitted(file, hunk);
      return;
    }

    hunk.emittedHunk.lines.push({
      kind,
      oldLineNumber: oldNum,
      newLineNumber: newNum,
      content: clamped.content,
      lineTruncated: clamped.lineTruncated,
    });
    file.emittedLines += 1;
    emittedBodyLines += 1;
    emittedBytes += lineBytes;
  };

  for (const line of allLines) {
    // 1. Active hunk body lines take precedence over file-header prefixes (e.g. "--- count" or "+++ count")
    if (currentFile !== null && currentHunk !== null && (remainingOld > 0 || remainingNew > 0)) {
      if (line.startsWith("+") && remainingNew > 0) {
        currentFile.totalLines += 1;
        currentFile.additions += 1;
        const newNum = newLine;
        newLine += 1;
        remainingNew -= 1;
        emitHunkLine(currentFile, currentHunk, "add", null, newNum, line.slice(1));
        continue;
      }
      if (line.startsWith("-") && remainingOld > 0) {
        currentFile.totalLines += 1;
        currentFile.deletions += 1;
        const oldNum = oldLine;
        oldLine += 1;
        remainingOld -= 1;
        emitHunkLine(currentFile, currentHunk, "delete", oldNum, null, line.slice(1));
        continue;
      }
      if ((line.startsWith(" ") || line === "") && remainingOld > 0 && remainingNew > 0) {
        currentFile.totalLines += 1;
        const oldNum = oldLine;
        const newNum = newLine;
        oldLine += 1;
        newLine += 1;
        remainingOld -= 1;
        remainingNew -= 1;
        emitHunkLine(currentFile, currentHunk, "context", oldNum, newNum, line.startsWith(" ") ? line.slice(1) : "");
        continue;
      }
      if (line.startsWith("\\")) {
        currentFile.totalLines += 1;
        emitHunkLine(currentFile, currentHunk, "meta", null, null, line);
        continue;
      }
      // Non-body line encountered before remaining counts reached zero: exit malformed hunk and parse header.
      remainingOld = 0;
      remainingNew = 0;
      currentHunk = null;
    }

    // Trailing "\ No newline at end of file" immediately after a completed hunk's last line
    if (currentFile !== null && currentHunk !== null && line.startsWith("\\")) {
      currentFile.totalLines += 1;
      emitHunkLine(currentFile, currentHunk, "meta", null, null, line);
      continue;
    }

    // 2. Outside active hunk body: parse file headers and hunk headers
    const gitHeader = parseDiffGitHeader(line);
    if (gitHeader !== null) {
      currentFile = createDiffFile(gitHeader.newPath, gitHeader.oldPath, gitHeader.newPath);
      parsedFiles.push(currentFile);
      currentHunk = null;
      remainingOld = 0;
      remainingNew = 0;
      continue;
    }
    if (line.startsWith("new file mode ")) {
      const file = ensureFile("unknown");
      file.status = "added";
      file.oldPath = null;
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      const file = ensureFile("unknown");
      file.status = "deleted";
      file.newPath = null;
      continue;
    }
    if (line.startsWith("rename from ")) {
      const file = ensureFile("unknown");
      file.status = "renamed";
      file.oldPath = unquoteGitPath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      const file = ensureFile("unknown");
      file.status = "renamed";
      file.newPath = unquoteGitPath(line.slice("rename to ".length));
      file.path = file.newPath;
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      const file = ensureFile("binary");
      file.isBinary = true;
      file.status = "binary";
      currentHunk = null;
      remainingOld = 0;
      remainingNew = 0;
      continue;
    }
    if (line.startsWith("--- ")) {
      const raw = stripHeaderTimestamp(line.slice(4));
      if (currentFile !== null && (currentFile.seenHunkCount > 0 || currentFile.hasSeenNewFileHeader)) {
        const fallback = raw === "/dev/null" ? "new-file" : stripGitPrefix(unquoteGitPath(raw));
        currentFile = createDiffFile(fallback, fallback, fallback);
        parsedFiles.push(currentFile);
        currentHunk = null;
        remainingOld = 0;
        remainingNew = 0;
      }
      const file = ensureFile(raw === "/dev/null" ? "new-file" : stripGitPrefix(unquoteGitPath(raw)));
      if (raw === "/dev/null") {
        file.oldPath = null;
        if (file.status !== "binary") file.status = "added";
      } else {
        file.oldPath = stripGitPrefix(unquoteGitPath(raw));
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const raw = stripHeaderTimestamp(line.slice(4));
      const file = ensureFile(raw === "/dev/null" ? "deleted-file" : stripGitPrefix(unquoteGitPath(raw)));
      file.hasSeenNewFileHeader = true;
      if (raw === "/dev/null") {
        file.newPath = null;
        if (file.status !== "binary") file.status = "deleted";
        if (file.oldPath !== null) file.path = file.oldPath;
      } else {
        file.newPath = stripGitPrefix(unquoteGitPath(raw));
        file.path = file.newPath;
      }
      continue;
    }
    if (
      line.startsWith("index ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ")
    ) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch !== null && hunkMatch[1] !== undefined && hunkMatch[3] !== undefined) {
      const file = ensureFile("unknown");
      file.seenHunkCount += 1;
      oldLine = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      newLine = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      remainingOld = oldCount;
      remainingNew = newCount;
      currentHunk = {
        header: clampLine(line, maxLineChars).content,
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        emittedHunk: null,
        countedOmitted: false,
      };
      continue;
    }
  }

  const fileSummaries: ParsedDiffFileSummary[] = parsedFiles.map((file) => ({
    path: file.path,
    oldPath: file.oldPath,
    newPath: file.newPath,
    status: file.status,
    isBinary: file.isBinary,
    additions: file.additions,
    deletions: file.deletions,
    totalLines: file.totalLines,
  }));

  const toPublicFile = (file: MutableDiffFile): ParsedDiffFile => ({
    path: file.path,
    oldPath: file.oldPath,
    newPath: file.newPath,
    status: file.status,
    isBinary: file.isBinary,
    additions: file.additions,
    deletions: file.deletions,
    totalLines: file.totalLines,
    hunks: file.hunks,
    truncated: file.truncated,
    omittedLines: file.omittedLines,
    omittedHunks: file.omittedHunks,
  });

  const filteredFiles: ParsedDiffFile[] = [];
  if (fileFilter !== null) {
    for (const file of parsedFiles) {
      if (shouldKeepHunksFor(file)) {
        filteredFiles.push(toPublicFile(file));
      }
    }
  } else {
    for (const file of parsedFiles) {
      if (file.includedInFiles) {
        filteredFiles.push(toPublicFile(file));
      } else if (file.totalLines === 0) {
        if (emittedFiles < maxFiles) {
          file.includedInFiles = true;
          emittedFiles += 1;
          filteredFiles.push(toPublicFile(file));
        } else {
          globalTruncated = true;
          globalOmittedFiles += 1;
        }
      } else {
        // File had body lines, all of which were omitted due to diff limits: do not emit empty file shell.
        globalTruncated = true;
        globalOmittedFiles += 1;
      }
    }
  }

  return {
    totalBytes,
    totalLines,
    additions: parsedFiles.reduce((sum, file) => sum + file.additions, 0),
    deletions: parsedFiles.reduce((sum, file) => sum + file.deletions, 0),
    truncated: globalTruncated,
    omittedLines: globalOmittedLines,
    omittedHunks: globalOmittedHunks,
    omittedFiles: globalOmittedFiles,
    files: filteredFiles,
    fileSummaries,
    selectedFile: fileFilter,
    selectedFileFound: fileFilter === null ? true : filteredFiles.length > 0,
  };
}
