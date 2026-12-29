import { existsSync, lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import { resolveEvidencePath } from "../security/redaction.js";
import type { EvidenceRecord } from "../storage/stateTypes.js";
import { computeFileSha256Sync } from "./taskPrimitives.js";
import { isRecord } from "../types.js";

export interface EvidenceDiskCheck {
  readonly exists: boolean;
  readonly actualSha256: string | null;
  readonly digestMatches: boolean;
  readonly valid: boolean;
  readonly reason: string;
}

export function readJsonRecordSync(
  evidenceBaseDir: string,
  relPath: string,
): { readonly ok: true; readonly record: Readonly<Record<string, unknown>> } | { readonly ok: false; readonly reason: string } {
  let raw: string;
  try {
    raw = readFileSync(resolveEvidencePath(evidenceBaseDir, relPath), "utf8");
  } catch {
    return { ok: false, reason: `Evidence JSON could not be read: ${relPath}.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, reason: `Evidence JSON is malformed: ${relPath}.` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: `Evidence JSON must be an object: ${relPath}.` };
  }
  return { ok: true, record: parsed };
}

export function checkEvidenceDiskIntegrity(
  evidenceBaseDir: string,
  record: EvidenceRecord,
): EvidenceDiskCheck {
  let resolved: string;
  try {
    resolved = resolveEvidencePath(evidenceBaseDir, record.filePath);
  } catch {
    return {
      exists: false,
      actualSha256: null,
      digestMatches: false,
      valid: false,
      reason: `Evidence ${record.evidenceId} has an unsafe or out-of-bounds file path.`,
    };
  }
  const baseAbs = path.resolve(evidenceBaseDir);
  if (!existsSync(baseAbs)) {
    return {
      exists: false,
      actualSha256: null,
      digestMatches: false,
      valid: false,
      reason: `Evidence base directory does not exist for ${record.evidenceId}.`,
    };
  }
  const segments = record.filePath.split("/");
  let current = baseAbs;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]!);
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch {
      return {
        exists: false,
        actualSha256: null,
        digestMatches: false,
        valid: false,
        reason: `Evidence ${record.evidenceId} file is missing on disk.`,
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        exists: true,
        actualSha256: null,
        digestMatches: false,
        valid: false,
        reason: `Evidence ${record.evidenceId} rejected: symbolic link detected in evidence path.`,
      };
    }
    if (index === segments.length - 1 && !stat.isFile()) {
      return {
        exists: true,
        actualSha256: null,
        digestMatches: false,
        valid: false,
        reason: `Evidence ${record.evidenceId} path is not a regular file.`,
      };
    }
  }
  try {
    const realBase = realpathSync(baseAbs);
    const realTarget = realpathSync(resolved);
    const rel = path.relative(realBase, realTarget);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      return {
        exists: true,
        actualSha256: null,
        digestMatches: false,
        valid: false,
        reason: `Evidence ${record.evidenceId} escapes evidence base directory after realpath resolution.`,
      };
    }
  } catch {
    return {
      exists: false,
      actualSha256: null,
      digestMatches: false,
      valid: false,
      reason: `Evidence ${record.evidenceId} failed realpath containment verification.`,
    };
  }
  const actualSha256 = computeFileSha256Sync(resolved);
  if (actualSha256 === null) {
    return {
      exists: true,
      actualSha256: null,
      digestMatches: false,
      valid: false,
      reason: `Evidence ${record.evidenceId} could not be read for SHA-256 verification.`,
    };
  }
  const digestMatches = actualSha256 === record.contentSha256;
  return {
    exists: true,
    actualSha256,
    digestMatches,
    valid: digestMatches,
    reason: digestMatches
      ? "Evidence file verified on disk."
      : `Evidence ${record.evidenceId} failed SHA-256 disk integrity verification.`,
  };
}

export function evidenceDiskOk(
  evidenceBaseDir: string,
  record: EvidenceRecord,
): boolean {
  return checkEvidenceDiskIntegrity(evidenceBaseDir, record).valid;
}
