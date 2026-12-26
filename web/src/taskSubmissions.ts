import type { TaskExecutionMode, TaskOverrideDraft } from "./taskTypes";
import { normalizeTaskOptionalText, normalizeTaskRequiredText } from "../../shared/taskIntent";

export const PENDING_SUBMISSION_STORAGE_KEY = "soloforge:v03b1:pending-submissions:v1";

export interface PendingTaskIntent {
  projectId: string;
  title: string;
  requirement: string;
  constraints: string | null;
  executionMode: TaskExecutionMode;
  budgets: {
    maxStageMs: number;
    maxTaskMs: number;
    maxReworkRounds: number;
    maxRoleStarts: number;
    maxSafeRetries: number;
  };
  overrides: TaskOverrideDraft;
}

export interface PendingTaskSubmission {
  version: 1;
  key: string;
  fingerprint: string;
  intent: PendingTaskIntent;
  phase: "submitting" | "unknown" | "rejected";
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

export function taskIntentFingerprint(intent: PendingTaskIntent): string {
  return canonicalJson(normalizePendingTaskIntent(intent));
}

function normalizePendingTaskIntent(intent: PendingTaskIntent): PendingTaskIntent {
  return {
    ...intent,
    title: normalizeTaskRequiredText(intent.title),
    requirement: normalizeTaskRequiredText(intent.requirement),
    constraints: normalizeTaskOptionalText(intent.constraints),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIntent(value: unknown): value is PendingTaskIntent {
  if (!isRecord(value) || typeof value["projectId"] !== "string" || typeof value["title"] !== "string" ||
      typeof value["requirement"] !== "string" || (value["constraints"] !== null && typeof value["constraints"] !== "string") ||
      (value["executionMode"] !== "offline_mock_fixture" && value["executionMode"] !== "isolated_project_practice") || !isRecord(value["budgets"]) || !isRecord(value["overrides"])) return false;
  const budgets = value["budgets"];
  return ["maxStageMs", "maxTaskMs", "maxReworkRounds", "maxRoleStarts", "maxSafeRetries"]
    .every((key) => typeof budgets[key] === "number" && Number.isSafeInteger(budgets[key]));
}

function isSubmission(value: unknown): value is PendingTaskSubmission {
  return isRecord(value) && value["version"] === 1 && typeof value["key"] === "string" && value["key"].length >= 8 &&
    typeof value["fingerprint"] === "string" && isIntent(value["intent"]) &&
    (value["phase"] === "submitting" || value["phase"] === "unknown" || value["phase"] === "rejected") &&
    typeof value["createdAt"] === "string" && typeof value["updatedAt"] === "string" &&
    (value["lastError"] === null || typeof value["lastError"] === "string");
}

export function loadPendingSubmissions(storage: Storage | undefined = typeof window === "undefined" ? undefined : window.localStorage): readonly PendingTaskSubmission[] {
  if (storage === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(PENDING_SUBMISSION_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSubmission).map((entry) => {
      const intent = normalizePendingTaskIntent(entry.intent);
      return { ...entry, intent, fingerprint: taskIntentFingerprint(intent) };
    }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  } catch {
    return [];
  }
}

function writeAll(storage: Storage, entries: readonly PendingTaskSubmission[]): void {
  storage.setItem(PENDING_SUBMISSION_STORAGE_KEY, JSON.stringify(entries.slice(0, 12)));
}

export function savePendingSubmission(entry: PendingTaskSubmission, storage: Storage | undefined = typeof window === "undefined" ? undefined : window.localStorage): void {
  if (storage === undefined) return;
  const intent = normalizePendingTaskIntent(entry.intent);
  const normalized = { ...entry, intent, fingerprint: taskIntentFingerprint(intent) };
  const entries = loadPendingSubmissions(storage).filter((item) => item.fingerprint !== normalized.fingerprint && item.key !== normalized.key);
  writeAll(storage, [normalized, ...entries]);
}

export function removePendingSubmission(key: string, storage: Storage | undefined = typeof window === "undefined" ? undefined : window.localStorage): void {
  if (storage === undefined) return;
  writeAll(storage, loadPendingSubmissions(storage).filter((item) => item.key !== key));
}

