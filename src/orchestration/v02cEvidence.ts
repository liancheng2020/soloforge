import { existsSync, readFileSync } from "node:fs";
import { resolveEvidencePath } from "../redaction.js";
import type { EvidenceRecord } from "../stateTypes.js";
import { computeFileSha256Sync } from "./taskPrimitives.js";
import { isRecord } from "../types.js";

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

export function evidenceDiskOk(
  evidenceBaseDir: string,
  record: EvidenceRecord,
): boolean {
  if (!existsSync(resolveEvidencePath(evidenceBaseDir, record.filePath))) {
    return false;
  }
  const actual = computeFileSha256Sync(resolveEvidencePath(evidenceBaseDir, record.filePath));
  return actual !== null && actual === record.contentSha256;
}
