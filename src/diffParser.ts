import { redactText } from "./redaction.js";

export const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
export const DEFAULT_MAX_DIFF_TOTAL_LINES = 4000;
export const DEFAULT_MAX_DIFF_LINES_PER_FILE = 2000;
export const DEFAULT_MAX_DIFF_LINE_CHARS = 2000;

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
}

export interface ParsedUnifiedDiff {
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
  readonly omittedLines: number;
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

function parseDiffGitHeader(line: string): { readonly oldPath: string; readonly newPath: string } | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length).trim();
  // Handle standard "a/path b/path" and quoted forms
  const marker = rest.indexOf(" b/");
  if (rest.startsWith("a/") && marker > 0) {
    return {
      oldPath: stripGitPrefix(rest.slice(0, marker)),
      newPath: stripGitPrefix(rest.slice(marker + 1)),
    };
  }
  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    return {
      oldPath: stripGitPrefix(unquoteGitPath(parts[0]!)),
      newPath: stripGitPrefix(unquoteGitPath(parts[parts.length - 1]!)),
    };
  }
  return null;
}

function clampLine(text: string, maxChars: number): { readonly content: string; readonly lineTruncated: boolean } {
  if (text.length <= maxChars) {
    return { content: text, lineTruncated: false };
  }
  return {
    content: `${text.slice(0, maxChars)}… [已截断，原长 ${String(text.length)} 字符]`,
    lineTruncated: true,
  };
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
  hunks: {
    header: string;
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    lines: ParsedDiffLine[];
  }[];
  truncated: boolean;
  omittedLines: number;
}

export function parseUnifiedDiff(
  rawDiffText: string,
  options: ParseUnifiedDiffOptions = {},
): ParsedUnifiedDiff {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const maxTotalLines = options.maxTotalLines ?? DEFAULT_MAX_DIFF_TOTAL_LINES;
  const maxLinesPerFile = options.maxLinesPerFile ?? DEFAULT_MAX_DIFF_LINES_PER_FILE;
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_DIFF_LINE_CHARS;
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
  let currentHunk: MutableDiffFile["hunks"][number] | null = null;
  let oldLine = 0;
  let newLine = 0;
  let emittedBodyLines = 0;
  let emittedBytes = 0;
  let globalTruncated = false;
  let globalOmittedLines = 0;

  const ensureFile = (fallbackPath: string): MutableDiffFile => {
    if (currentFile === null) {
      currentFile = {
        path: fallbackPath,
        oldPath: fallbackPath,
        newPath: fallbackPath,
        status: "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        totalLines: 0,
        hunks: [],
        truncated: false,
        omittedLines: 0,
      };
      parsedFiles.push(currentFile);
    }
    return currentFile;
  };

  const shouldKeepHunksFor = (file: MutableDiffFile): boolean =>
    fileFilter === null || file.path === fileFilter || file.oldPath === fileFilter || file.newPath === fileFilter;

  for (const line of allLines) {
    const gitHeader = parseDiffGitHeader(line);
    if (gitHeader !== null) {
      currentFile = {
        path: gitHeader.newPath,
        oldPath: gitHeader.oldPath,
        newPath: gitHeader.newPath,
        status: "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        totalLines: 0,
        hunks: [],
        truncated: false,
        omittedLines: 0,
      };
      parsedFiles.push(currentFile);
      currentHunk = null;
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
      continue;
    }
    if (line.startsWith("--- ")) {
      const raw = line.slice(4).trim();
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
      const raw = line.slice(4).trim();
      const file = ensureFile(raw === "/dev/null" ? "deleted-file" : stripGitPrefix(unquoteGitPath(raw)));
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
    if (line.startsWith("index ") || line.startsWith("old mode ") || line.startsWith("new mode ") || line.startsWith("similarity index ")) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch !== null) {
      const file = ensureFile("unknown");
      oldLine = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      newLine = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      currentHunk = {
        header: clampLine(line, maxLineChars).content,
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        lines: [],
      };
      if (shouldKeepHunksFor(file)) {
        file.hunks.push(currentHunk);
      }
      continue;
    }

    if (currentFile === null || currentHunk === null) {
      continue;
    }

    currentFile.totalLines += 1;
    let kind: ParsedDiffLine["kind"];
    let oldNum: number | null = null;
    let newNum: number | null = null;
    let bodyText: string;

    if (line.startsWith("+")) {
      kind = "add";
      newNum = newLine;
      newLine += 1;
      currentFile.additions += 1;
      bodyText = line.slice(1);
    } else if (line.startsWith("-")) {
      kind = "delete";
      oldNum = oldLine;
      oldLine += 1;
      currentFile.deletions += 1;
      bodyText = line.slice(1);
    } else if (line.startsWith("\\")) {
      kind = "meta";
      bodyText = line;
    } else {
      kind = "context";
      oldNum = oldLine;
      newNum = newLine;
      oldLine += 1;
      newLine += 1;
      bodyText = line.startsWith(" ") ? line.slice(1) : line;
    }

    if (!shouldKeepHunksFor(currentFile)) {
      continue;
    }

    const clamped = clampLine(bodyText, maxLineChars);
    const lineBytes = Buffer.byteLength(clamped.content, "utf8") + 1;
    const fileLinesSoFar = currentFile.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
    if (
      fileLinesSoFar >= maxLinesPerFile ||
      emittedBodyLines >= maxTotalLines ||
      emittedBytes + lineBytes > maxBytes
    ) {
      currentFile.truncated = true;
      currentFile.omittedLines += 1;
      globalTruncated = true;
      globalOmittedLines += 1;
      continue;
    }

    currentHunk.lines.push({
      kind,
      oldLineNumber: oldNum,
      newLineNumber: newNum,
      content: clamped.content,
      lineTruncated: clamped.lineTruncated,
    });
    emittedBodyLines += 1;
    emittedBytes += lineBytes;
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

  const filteredFiles = fileFilter === null
    ? parsedFiles
    : parsedFiles.filter((file) => shouldKeepHunksFor(file));

  return {
    totalBytes,
    totalLines,
    additions: parsedFiles.reduce((sum, file) => sum + file.additions, 0),
    deletions: parsedFiles.reduce((sum, file) => sum + file.deletions, 0),
    truncated: globalTruncated,
    omittedLines: globalOmittedLines,
    files: filteredFiles,
    fileSummaries,
    selectedFile: fileFilter,
    selectedFileFound: fileFilter === null ? true : filteredFiles.length > 0,
  };
}
