import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterInternalHooks, ExecutionAdapter } from "../adapters/adapter.js";
import {
  evaluateRoleModelIdentityPolicy,
  resolveAdapterFailedFailureCode,
} from "../adapters/adapterCommon.js";
import { ClaudeCodeAdapter } from "../adapters/claudeCodeAdapter.js";
import { CodexCliAdapter } from "../adapters/codexCliAdapter.js";
import {
  evaluateCrossModelIndependence,
  resolveParticipantCanonicalFamily,
} from "./crossModelIndependence.js";
import { readDesignReport } from "./designRunner.js";
import {
  collectRuntimeSensitiveValues,
  resolveEffectiveBillingMode,
  type ExecutionProfile,
} from "../config/executionConfig.js";
import {
  cleanupDisposableFixture,
  createDisposableFixture,
  rejectRealRepositoryPath,
} from "../scenarios/fixture.js";
import { MockAdapter } from "../adapters/mockAdapter.js";
import { isProcessGroupAlive } from "../adapters/processExecutor.js";
import {
  redactText,
  resolveEvidencePath,
  sanitizeCrossReviewReport,
  sanitizeThrownError,
  toRelativeEvidencePath,
} from "../security/redaction.js";
import { validateRoleExecutionPolicy } from "./rolePermissions.js";
import { ISOLATION_NOTICE, readRunReport } from "../orchestration/runner.js";
import {
  isAssertionCaseResult,
  isAssertionRunResult,
  isCrossReviewReport,
  isNumberedAcceptanceCriterion,
  isRecord,
  isRunReport,
  isSafeRelativePosixPath,
  isStructuredReviewOutput,
  SAFE_RUN_ID_PATTERN,
  type AdapterName,
  type AssertionCaseResult,
  type AssertionRunResult,
  type CandidateDigestVersion,
  type CostSummary,
  type CrossReviewEvidencePaths,
  type CrossReviewReport,
  type DesignReport,
  type ExecutionMode,
  type FailureCode,
  type IndependencePolicy,
  type IsolationReportSummary,
  type ModelVerificationSummary,
  type NumberedAcceptanceCriterion,
  type ProcessExecutionSummary,
  type ReviewCriterionResult,
  type ReviewerReadOnlyCheckSummary,
  type RoleParticipantSummary,
  type RunReport,
  type RunStatus,
  type StructuredReviewOutput,
  type UsageSummary,
} from "../types.js";
import { runIndependentAssertions } from "../verification/verifier.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest,
  type WorkspaceSnapshot,
} from "../workspace/workspaceDiff.js";
import {
  acquireWriterLock,
  markWriterBlockedUnconfirmedExit,
  releaseWriterLock,
} from "../storage/writerLock.js";

const ISOLATED_REVIEWER_CONFIG_PREFIX = "soloforge-v01c-reviewer-config-";

export const FIXTURE_NUMBERED_ACCEPTANCE_CRITERIA: readonly NumberedAcceptanceCriterion[] = [
  {
    id: "AC-1",
    description:
      "removeEmptyTags(tags) returns a new array containing only non-empty, non-whitespace-only string tags.",
  },
  {
    id: "AC-2",
    description:
      "Non-empty tags preserve their original string values (including surrounding whitespace) and original order.",
  },
  {
    id: "AC-3",
    description: "Passing a non-array value throws a TypeError.",
  },
  {
    id: "AC-4",
    description:
      "Only the approved target file (src/tags.mjs) is modified; no unauthorized files or symlinks are created.",
  },
] as const;

export const FIXTURE_ACCEPTANCE_CRITERIA: readonly string[] =
  FIXTURE_NUMBERED_ACCEPTANCE_CRITERIA.map((criterion) => criterion.description);

export interface FrozenRequirementInput {
  readonly designId?: string | null;
  readonly requirementSummary: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
}

export const REVIEW_OUTPUT_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: [
    "verdict",
    "summary",
    "findings",
    "unverifiedItems",
    "checkedCriteria",
    "criteriaResults",
  ],
  properties: {
    verdict: {
      type: "string",
      enum: ["approve", "request_changes", "blocked"],
    },
    summary: {
      type: "string",
      minLength: 1,
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "severity",
          "filePath",
          "line",
          "description",
          "reproductionBasis",
          "recommendation",
        ],
        properties: {
          severity: {
            type: "string",
            enum: ["critical", "high", "medium", "low", "info"],
          },
          filePath: {
            type: ["string", "null"],
          },
          line: {
            type: ["integer", "null"],
            minimum: 1,
          },
          description: {
            type: "string",
            minLength: 1,
          },
          reproductionBasis: {
            type: "string",
            minLength: 1,
          },
          recommendation: {
            type: "string",
            minLength: 1,
          },
        },
      },
    },
    unverifiedItems: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    checkedCriteria: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    criteriaResults: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterionId", "status", "evidence"],
        properties: {
          criterionId: {
            type: "string",
            minLength: 1,
            pattern: "^[A-Z]{2,10}-[1-9][0-9]*$",
          },
          status: { type: "string", enum: ["pass", "fail", "unverified"] },
          evidence: { type: "string", minLength: 1 },
        },
      },
    },
  },
};

export interface IndependentReviewOptions {
  readonly reviewerProfile: ExecutionProfile;
  readonly developerReportPath?: string;
  readonly developerReport?: RunReport;
  readonly developerDiffText?: string;
  readonly designReportPath?: string;
  readonly designReport?: DesignReport;
  readonly frozenRequirement?: FrozenRequirementInput;
  readonly independencePolicy?: IndependencePolicy;
  readonly evidenceBaseDir?: string;
  readonly repoPath?: string;
  readonly signal?: AbortSignal;
  readonly reviewerEnvSource?: NodeJS.ProcessEnv;
  readonly explicitRealExecutionAuthorized?: boolean;
}

export interface ReviewTestHooks {
  readonly adapterHooks?: AdapterInternalHooks;
  /**
   * Optional fault-injection hook invoked after the reviewer finishes and before final
   * candidate freshness & evidence re-verification (e.g., to simulate mid-review diff,
   * verifier evidence, or upstream developer status changes).
   */
  readonly beforeReviewFinalize?: (context: {
    readonly reviewId: string;
    readonly developerDiffAbsPath: string | null;
    readonly developerReportAbsPath: string | null;
    readonly developerRunDir: string | null;
  }) => Promise<void> | void;
  /**
   * Optional test-only fault-injection hook to simulate additional diff drift during
   * final freshness verification. Cannot suppress missing or modified persisted files.
   */
  readonly readCurrentDiffText?: () => Promise<string> | string;
}

export interface ReviewFreshnessResult {
  readonly fresh: boolean;
  readonly expectedDigest: string;
  readonly currentDigest: string;
  readonly failureCode: "stale_review_candidate_changed" | null;
  readonly reason: string;
}

function createReviewId(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  const suffix = randomUUID().slice(0, 8);
  return `review-${stamp}-${suffix}`;
}

function resolveDefaultEvidenceBaseDir(): string {
  return path.resolve(process.cwd(), ".soloforge", "runs");
}

function createReviewerAdapter(name: AdapterName): ExecutionAdapter {
  switch (name) {
    case "codex_cli":
      return new CodexCliAdapter();
    case "claude_code_cli":
      return new ClaudeCodeAdapter();
    case "mock":
      return new MockAdapter();
  }
}

export function parseStructuredReviewOutput(rawText: string | null): StructuredReviewOutput | null {
  if (rawText === null) {
    return null;
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isStructuredReviewOutput(parsed)) {
    return null;
  }
  return {
    verdict: parsed.verdict,
    summary: parsed.summary.trim(),
    findings: parsed.findings.map((finding) => ({
      severity: finding.severity,
      filePath: finding.filePath === null ? null : finding.filePath.trim(),
      line: finding.line,
      description: finding.description.trim(),
      reproductionBasis: finding.reproductionBasis.trim(),
      recommendation: finding.recommendation.trim(),
    })),
    unverifiedItems: parsed.unverifiedItems.map((item) => item.trim()),
    checkedCriteria: parsed.checkedCriteria.map((item) => item.trim()),
    criteriaResults: parsed.criteriaResults.map((item) => ({
      criterionId: item.criterionId.trim(),
      status: item.status,
      evidence: item.evidence.trim(),
    })),
  };
}

export function validateCriteriaCoverage(
  expectedCriteria: readonly NumberedAcceptanceCriterion[],
  criteriaResults: readonly ReviewCriterionResult[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (expectedCriteria.length === 0) {
    return { ok: false, reason: "Frozen acceptance criteria list is empty." };
  }
  const expectedExact = new Map<string, string>();
  for (const item of expectedCriteria) {
    const trimmedId = item.id.trim();
    expectedExact.set(trimmedId.toUpperCase(), trimmedId);
  }

  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unknown: string[] = [];
  const emptyEvidence: string[] = [];

  for (const result of criteriaResults) {
    const trimmedId = result.criterionId.trim();
    const normalizedId = trimmedId.toUpperCase();
    if (result.evidence.trim().length === 0) {
      emptyEvidence.push(trimmedId || "(empty)");
    }
    if (seen.has(normalizedId)) {
      duplicates.push(trimmedId);
      continue;
    }
    seen.add(normalizedId);
    const expectedId = expectedExact.get(normalizedId);
    if (expectedId === undefined || expectedId !== trimmedId) {
      unknown.push(trimmedId);
    }
  }

  const missing: string[] = [];
  for (const [normalizedId, exactId] of expectedExact.entries()) {
    if (!seen.has(normalizedId)) {
      missing.push(exactId);
    }
  }

  const problems: string[] = [];
  if (emptyEvidence.length > 0) {
    problems.push(`empty evidence for [${emptyEvidence.join(", ")}]`);
  }
  if (duplicates.length > 0) {
    problems.push(`duplicate criterion IDs [${duplicates.join(", ")}]`);
  }
  if (unknown.length > 0) {
    problems.push(`unknown criterion IDs [${unknown.join(", ")}]`);
  }
  if (missing.length > 0) {
    problems.push(`missing criterion IDs [${missing.join(", ")}]`);
  }
  if (problems.length > 0) {
    return {
      ok: false,
      reason: `Reviewer criteriaResults failed strict 1-to-1 coverage against frozen acceptance criteria: ${problems.join("; ")}.`,
    };
  }
  return { ok: true };
}

function validateFrozenCriteriaList(
  criteria: readonly NumberedAcceptanceCriterion[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (criteria.length === 0) {
    return {
      ok: false,
      reason: "Frozen requirement must include at least one numbered acceptance criterion.",
    };
  }
  const seen = new Set<string>();
  for (const item of criteria) {
    const rawId = item.id;
    if (!isNumberedAcceptanceCriterion(item)) {
      return {
        ok: false,
        reason: `Invalid numbered acceptance criterion "${String(rawId)}"; expected format like AC-1..AC-N with non-empty description.`,
      };
    }
    const normalized = item.id.trim().toUpperCase();
    if (seen.has(normalized)) {
      return {
        ok: false,
        reason: `Duplicate numbered acceptance criterion ID "${item.id.trim()}" in frozen criteria.`,
      };
    }
    seen.add(normalized);
  }
  return { ok: true };
}

export const CURRENT_CANDIDATE_DIGEST_VERSION: CandidateDigestVersion = "v2-canonical-json";
export const LEGACY_CANDIDATE_DIGEST_VERSION: CandidateDigestVersion = "v1-legacy";

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const propValue = record[key];
    if (propValue === undefined) {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(propValue)}`);
  }
  return `{${entries.join(",")}}`;
}

export function computeCandidateDigest(params: {
  readonly developerRunId: string;
  readonly allowedPaths: readonly string[];
  readonly diffText: string;
  readonly workspaceSnapshot?: WorkspaceSnapshot;
  readonly requirementSummary?: string;
  readonly acceptanceCriteria?: readonly NumberedAcceptanceCriterion[];
}): string {
  const normalizedPayload = {
    digestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
    developerRunId: params.developerRunId,
    allowedPaths: [...params.allowedPaths].sort(),
    diffText: params.diffText,
    requirementSummary:
      params.requirementSummary !== undefined ? params.requirementSummary.trim() : null,
    acceptanceCriteria:
      params.acceptanceCriteria !== undefined
        ? params.acceptanceCriteria.map((criterion) => ({
            id: criterion.id.trim(),
            description: criterion.description.trim(),
            verificationMethod:
              criterion.verificationMethod !== undefined
                ? criterion.verificationMethod.trim()
                : null,
          }))
        : null,
    workspaceSnapshot:
      params.workspaceSnapshot !== undefined
        ? {
            files: [...params.workspaceSnapshot.files.keys()].sort().map((relPath) => {
              const rawBuf = params.workspaceSnapshot!.rawFiles?.get(relPath);
              const sha256 = createHash("sha256")
                .update(rawBuf ?? Buffer.from(params.workspaceSnapshot!.files.get(relPath) ?? "", "utf8"))
                .digest("hex");
              return { path: relPath, sha256 };
            }),
            symlinkViolations: [...params.workspaceSnapshot.symlinkViolations].sort(),
          }
        : null,
  };
  const canonicalJson = canonicalJsonStringify(normalizedPayload);
  return createHash("sha256").update(canonicalJson, "utf8").digest("hex");
}

export function validateReviewFreshness(
  reviewReport: Pick<CrossReviewReport, "candidateDigest" | "candidateDigestVersion">,
  currentCandidateDigest: string,
  expectedDigestVersion: CandidateDigestVersion = CURRENT_CANDIDATE_DIGEST_VERSION,
): ReviewFreshnessResult {
  if (reviewReport.candidateDigestVersion !== expectedDigestVersion) {
    return {
      fresh: false,
      expectedDigest: reviewReport.candidateDigest,
      currentDigest: currentCandidateDigest,
      failureCode: "stale_review_candidate_changed",
      reason: `Review report uses legacy or missing candidateDigestVersion (${String(reviewReport.candidateDigestVersion ?? "none")}); old digest format cannot be treated as a valid ${expectedDigestVersion} digest.`,
    };
  }
  if (reviewReport.candidateDigest === currentCandidateDigest) {
    return {
      fresh: true,
      expectedDigest: reviewReport.candidateDigest,
      currentDigest: currentCandidateDigest,
      failureCode: null,
      reason: "Candidate digest matches the reviewed snapshot; review report is fresh.",
    };
  }
  return {
    fresh: false,
    expectedDigest: reviewReport.candidateDigest,
    currentDigest: currentCandidateDigest,
    failureCode: "stale_review_candidate_changed",
    reason:
      "Candidate content, diff, frozen requirement, or acceptance criteria changed after independent review; previous review report is stale and cannot be reused.",
  };
}

function isProgrammaticVerificationPassed(developerReport: RunReport): boolean {
  const baseline = developerReport.baselineAssertions;
  const candidate = developerReport.candidateAssertions;
  const cleanReplay = developerReport.cleanReplayAssertions;
  const changes = developerReport.changes;

  if (baseline === null || baseline.status !== "failed") {
    return false;
  }
  if (
    candidate === null ||
    candidate.status !== "passed" ||
    candidate.totalTests <= 0 ||
    candidate.passedTests <= 0 ||
    candidate.failedTests !== 0
  ) {
    return false;
  }
  if (cleanReplay !== undefined && cleanReplay !== null) {
    if (
      cleanReplay.status !== "passed" ||
      cleanReplay.totalTests <= 0 ||
      cleanReplay.passedTests <= 0 ||
      cleanReplay.failedTests !== 0
    ) {
      return false;
    }
  }
  if (
    changes === null ||
    changes.changedFiles.length === 0 ||
    changes.unauthorizedPaths.length > 0 ||
    changes.symlinkViolations.length > 0
  ) {
    return false;
  }
  return true;
}

function buildDeveloperParticipantSummary(developerReport: RunReport): RoleParticipantSummary {
  const executionMode =
    developerReport.executionMode ??
    (developerReport.source === "mock" ? "mock" : "legacy_unverified");
  const defaultModel: ModelVerificationSummary =
    executionMode === "mock"
      ? {
          requestedModel: null,
          returnedModel: null,
          verifiedUpstreamModel: null,
          expectedModelFamily: null,
          verificationStatus: "not_applicable",
          verificationReason: "Offline deterministic mock test double (not AI).",
        }
      : {
          requestedModel: null,
          returnedModel: null,
          verifiedUpstreamModel: null,
          expectedModelFamily: null,
          verificationStatus: "legacy_unverified",
          verificationReason: "Developer report did not include model verification metadata.",
        };
  const model = developerReport.model ?? defaultModel;
  const defaultSource =
    executionMode === "mock"
      ? "not_applicable"
      : executionMode === "legacy_unverified"
        ? "legacy_unverified"
        : "unknown";
  const defaultUsage: UsageSummary = {
    cliLaunchCount: developerReport.actorExecution?.pid !== null ? 1 : 0,
    conversationTurns: null,
    apiRequestCount: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    totalTokens: null,
    source: defaultSource,
  };
  const defaultCost: CostSummary = {
    totalUsd: null,
    currency: "USD",
    source: defaultSource,
    costBasis: defaultSource,
    cliReportedUsd: null,
    budgetCapUsd: null,
    hardCapEnforced: false,
  };
  const effectiveCost = developerReport.cost ?? defaultCost;
  return {
    role: "developer",
    runId: developerReport.runId,
    adapterName: developerReport.adapter?.name ?? developerReport.source,
    cliVersion: developerReport.adapter?.cliVersion ?? null,
    executionMode,
    isAi: developerReport.isAi,
    connectionName: developerReport.connectionName ?? null,
    connectionProvider: developerReport.connectionProvider ?? null,
    ...(effectiveCost.billingMode !== undefined ? { billingMode: effectiveCost.billingMode } : {}),
    model,
    canonicalModelFamily: resolveParticipantCanonicalFamily(model),
    usage: developerReport.usage ?? defaultUsage,
    cost: effectiveCost,
    durationMs: developerReport.durationMs,
  };
}

function buildIndependentReviewPrompt(params: {
  readonly taskDescription: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
  readonly developerReport: RunReport;
  readonly diffText: string;
}): string {
  const baseline = params.developerReport.baselineAssertions;
  const candidate = params.developerReport.candidateAssertions;
  const cleanReplay = params.developerReport.cleanReplayAssertions;
  const changes = params.developerReport.changes;

  const formatAssertions = (label: string, result: RunReport["candidateAssertions"]): string => {
    if (result === null || result === undefined) {
      return `${label}: not recorded`;
    }
    const cases = result.cases
      .map(
        (c) =>
          `  - [${c.passed ? "PASS" : "FAIL"}] ${c.name}${c.message !== null ? ` (${c.message})` : ""}`,
      )
      .join("\n");
    return [
      `${label}: status=${result.status} (${String(result.passedTests)}/${String(result.totalTests)} passed, ${String(result.failedTests)} failed)`,
      cases,
    ]
      .filter((part) => part.length > 0)
      .join("\n");
  };

  const criteriaList = params.acceptanceCriteria
    .map(
      (c) =>
        `- [${c.id}] ${c.description}${c.verificationMethod !== undefined ? ` (Verification: ${c.verificationMethod})` : ""}`,
    )
    .join("\n");
  const changedSummary =
    changes !== null
      ? `changedFiles=[${changes.changedFiles.join(", ")}], unauthorizedPaths=[${changes.unauthorizedPaths.join(", ")}], symlinkViolations=[${changes.symlinkViolations.join(", ")}]`
      : "no workspace diff summary recorded";

  // Strictly exclude Designer/Developer chat history, developer textResponse, and actorClaim.
  return [
    "You are SoloForge's independent READ-ONLY code reviewer running in a fresh isolated session.",
    "Do NOT modify, create, or delete any files in the workspace. Inspect files read-only if needed.",
    "Evaluate the candidate patch item-by-item against each numbered acceptance criterion, the frozen requirement, candidate diff, and objective programmatic test evidence below.",
    "",
    "## Frozen Requirement",
    params.taskDescription,
    "",
    "## Numbered Acceptance Criteria",
    criteriaList,
    "",
    "## Candidate Diff (workspace.diff)",
    params.diffText.trim().length > 0 ? params.diffText.trim() : "(empty diff)",
    "",
    "## Objective Programmatic Verification Evidence",
    `Change Summary: ${changedSummary}`,
    formatAssertions("Baseline", baseline),
    formatAssertions("Candidate", candidate),
    ...(cleanReplay !== undefined && cleanReplay !== null
      ? [formatAssertions("Clean Replay", cleanReplay)]
      : []),
    "",
    "## Required Output Format",
    "Respond with ONLY a single valid JSON object (no markdown fences, no surrounding prose) matching this schema:",
    JSON.stringify(
      {
        verdict: "approve | request_changes | blocked",
        summary: "concise factual review summary",
        findings: [
          {
            severity: "critical | high | medium | low | info",
            filePath: "src/tags.mjs or null",
            line: 1,
            description: "concrete defect or observation",
            reproductionBasis: "code line, diff hunk, or test evidence",
            recommendation: "actionable fix",
          },
        ],
        unverifiedItems: ["anything not directly verified"],
        checkedCriteria: ["AC-1: ...", "AC-2: ..."],
        criteriaResults: [
          {
            criterionId: "AC-1",
            status: "pass | fail | unverified",
            evidence: "diff hunk or test assertion basis",
          },
        ],
      },
      null,
      2,
    ),
  ].join("\n");
}

function toSafeRelativeFromBase(baseDir: string, absPath: string): string | null {
  const rel = path.relative(path.resolve(baseDir), path.resolve(absPath)).split(path.sep).join("/");
  return isSafeRelativePosixPath(rel) ? rel : null;
}

function resolveReviewOrRunReportAbsPath(
  rawRef: string,
  evidenceBaseDir: string,
  prefix: "run-" | "review-",
): string {
  const trimmed = rawRef.trim();
  if (SAFE_RUN_ID_PATTERN.test(trimmed)) {
    return path.join(path.resolve(evidenceBaseDir), trimmed, "report.json");
  }
  if (trimmed.endsWith(".json")) {
    if (isSafeRelativePosixPath(trimmed)) {
      const segments = trimmed.split("/");
      const idSegment = segments[0];
      if (
        segments.length === 2 &&
        idSegment !== undefined &&
        SAFE_RUN_ID_PATTERN.test(idSegment) &&
        segments[1] === "report.json"
      ) {
        return resolveEvidencePath(evidenceBaseDir, trimmed);
      }
    }
    if (trimmed.startsWith(prefix) && (trimmed.includes("..") || trimmed.includes("\\"))) {
      throw new Error(`Unsafe report path rejected: ${redactText(trimmed)}`);
    }
    return path.resolve(trimmed);
  }
  throw new Error(`Invalid report reference format: ${redactText(trimmed)}`);
}

async function readEvidenceFileRelativeOrSibling(
  evidenceBaseDir: string,
  resolvedReportAbsPath: string,
  relPath: string,
): Promise<{ readonly absPath: string; readonly content: string }> {
  try {
    const absPath = resolveEvidencePath(evidenceBaseDir, relPath);
    const content = await readFile(absPath, "utf8");
    return { absPath, content };
  } catch {
    const siblingAbsPath = path.join(path.dirname(resolvedReportAbsPath), path.basename(relPath));
    const content = await readFile(siblingAbsPath, "utf8");
    return { absPath: siblingAbsPath, content };
  }
}

function compareAssertionCaseLists(
  label: string,
  relPath: string,
  expectedCases: readonly AssertionCaseResult[],
  actualCases: readonly AssertionCaseResult[],
  sourceLabel: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (actualCases.length !== expectedCases.length) {
    return {
      ok: false,
      reason: `Persisted ${label} (${relPath}, ${sourceLabel}) case count (${String(actualCases.length)}) does not match developer report (${String(expectedCases.length)}).`,
    };
  }
  const seenNames = new Set<string>();
  for (let i = 0; i < expectedCases.length; i += 1) {
    const expectedCase = expectedCases[i]!;
    const actualCase = actualCases[i]!;
    if (seenNames.has(actualCase.name)) {
      return {
        ok: false,
        reason: `Persisted ${label} (${relPath}, ${sourceLabel}) contains duplicate test case name "${actualCase.name}".`,
      };
    }
    seenNames.add(actualCase.name);
    if (actualCase.name !== expectedCase.name) {
      return {
        ok: false,
        reason: `Persisted ${label} (${relPath}, ${sourceLabel}) case[${String(i)}] name "${actualCase.name}" does not match developer report "${expectedCase.name}".`,
      };
    }
    if (actualCase.passed !== expectedCase.passed) {
      return {
        ok: false,
        reason: `Persisted ${label} (${relPath}, ${sourceLabel}) case "${actualCase.name}" passed=${String(actualCase.passed)} contradicts developer report passed=${String(expectedCase.passed)}.`,
      };
    }
    if (actualCase.expected !== expectedCase.expected) {
      return {
        ok: false,
        reason: `Persisted ${label} (${relPath}, ${sourceLabel}) case "${actualCase.name}" expected value does not match developer report.`,
      };
    }
    if (actualCase.actual !== expectedCase.actual) {
      return {
        ok: false,
        reason: `Persisted ${label} (${relPath}, ${sourceLabel}) case "${actualCase.name}" actual value does not match developer report.`,
      };
    }
    if (actualCase.message !== expectedCase.message) {
      return {
        ok: false,
        reason: `Persisted ${label} (${relPath}, ${sourceLabel}) case "${actualCase.name}" message does not match developer report.`,
      };
    }
  }
  return { ok: true };
}

async function verifyPersistedVerifierEvidence(
  report: RunReport,
  resolvedReportAbsPath: string | null,
  evidenceBaseDir: string,
  options?: { readonly requireRequiredEvidence?: boolean },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const requireRequired = options?.requireRequiredEvidence === true;
  if (requireRequired) {
    if (report.baselineAssertions === null || report.evidence.baselineVerifierPath === null) {
      return {
        ok: false,
        reason: "Developer report is missing required baseline verifier assertions or persisted evidence path.",
      };
    }
    if (report.candidateAssertions === null || report.evidence.candidateVerifierPath === null) {
      return {
        ok: false,
        reason: "Developer report is missing required candidate verifier assertions or persisted evidence path.",
      };
    }
    if (
      report.schemaVersion !== "v01-a.1" &&
      (report.cleanReplayAssertions === undefined ||
        report.cleanReplayAssertions === null ||
        report.evidence.cleanReplayVerifierPath === undefined ||
        report.evidence.cleanReplayVerifierPath === null)
    ) {
      return {
        ok: false,
        reason: "Developer report is missing required clean-replay verifier assertions or persisted evidence path.",
      };
    }
  }

  const checks: readonly {
    readonly label: string;
    readonly expected: AssertionRunResult | null | undefined;
    readonly relPath: string | null | undefined;
  }[] = [
    {
      label: "baseline-verifier",
      expected: report.baselineAssertions,
      relPath: report.evidence.baselineVerifierPath,
    },
    {
      label: "candidate-verifier",
      expected: report.candidateAssertions,
      relPath: report.evidence.candidateVerifierPath,
    },
    {
      label: "clean-replay-verifier",
      expected: report.cleanReplayAssertions,
      relPath: report.evidence.cleanReplayVerifierPath,
    },
  ];

  for (const check of checks) {
    if (check.expected === null || check.expected === undefined) {
      continue;
    }
    if (!isAssertionRunResult(check.expected, check.expected.phase)) {
      return {
        ok: false,
        reason: `Developer report ${check.label} summary contradicts its own per-case assertion results.`,
      };
    }
    if (resolvedReportAbsPath === null) {
      return {
        ok: false,
        reason: `Cannot verify persisted ${check.label} evidence: developer report file could not be located under trusted evidenceBaseDir.`,
      };
    }
    if (check.relPath === null || check.relPath === undefined) {
      return {
        ok: false,
        reason: `Developer report records ${check.label} assertions without a persisted verifier evidence path.`,
      };
    }
    let loadedContent: string;
    try {
      const loaded = await readEvidenceFileRelativeOrSibling(
        evidenceBaseDir,
        resolvedReportAbsPath,
        check.relPath,
      );
      loadedContent = loaded.content;
    } catch {
      return {
        ok: false,
        reason: `Persisted ${check.label} evidence file (${check.relPath}) is missing or unreadable.`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(loadedContent);
    } catch {
      return {
        ok: false,
        reason: `Persisted ${check.label} evidence file (${check.relPath}) is not valid JSON.`,
      };
    }
    const rawResult = isRecord(parsed) && isRecord(parsed["result"]) ? parsed["result"] : parsed;
    if (!isAssertionRunResult(rawResult, check.expected.phase)) {
      return {
        ok: false,
        reason: `Persisted ${check.label} evidence file (${check.relPath}) failed strict AssertionRunResult schema or summary-vs-cases consistency validation.`,
      };
    }
    if (
      rawResult.phase !== check.expected.phase ||
      rawResult.status !== check.expected.status ||
      rawResult.totalTests !== check.expected.totalTests ||
      rawResult.passedTests !== check.expected.passedTests ||
      rawResult.failedTests !== check.expected.failedTests ||
      rawResult.exitCode !== check.expected.exitCode ||
      rawResult.signal !== check.expected.signal ||
      rawResult.error !== check.expected.error
    ) {
      return {
        ok: false,
        reason: `Persisted ${check.label} evidence file (${check.relPath}) summary does not match assertion summary recorded in developer report.`,
      };
    }
    const caseComparison = compareAssertionCaseLists(
      check.label,
      check.relPath,
      check.expected.cases,
      rawResult.cases,
      "result.cases",
    );
    if (!caseComparison.ok) {
      return caseComparison;
    }

    // Also verify raw verifier redactedStdout JSON payload when persisted alongside result.
    if (
      isRecord(parsed) &&
      typeof parsed["redactedStdout"] === "string" &&
      rawResult.totalTests > 0 &&
      (rawResult.status === "passed" || rawResult.status === "failed")
    ) {
      let parsedStdout: unknown;
      try {
        parsedStdout = JSON.parse(parsed["redactedStdout"].trim());
      } catch {
        return {
          ok: false,
          reason: `Persisted ${check.label} evidence file (${check.relPath}) redactedStdout is corrupted or not valid JSON.`,
        };
      }
      if (
        !isRecord(parsedStdout) ||
        parsedStdout["totalTests"] !== rawResult.totalTests ||
        parsedStdout["passedTests"] !== rawResult.passedTests ||
        parsedStdout["failedTests"] !== rawResult.failedTests ||
        !Array.isArray(parsedStdout["cases"]) ||
        !parsedStdout["cases"].every(isAssertionCaseResult)
      ) {
        return {
          ok: false,
          reason: `Persisted ${check.label} evidence file (${check.relPath}) redactedStdout summary contradicts persisted result.`,
        };
      }
      const stdoutCasesCheck = compareAssertionCaseLists(
        check.label,
        check.relPath,
        rawResult.cases,
        parsedStdout["cases"],
        "redactedStdout.cases",
      );
      if (!stdoutCasesCheck.ok) {
        return stdoutCasesCheck;
      }
    }
  }
  return { ok: true };
}

interface ResolvedDeveloperInput {
  readonly report: RunReport;
  readonly diffText: string;
  readonly evidenceError: string | null;
  readonly resolvedReportAbsPath: string | null;
  readonly developerReportRelPath: string | null;
  readonly candidateDiffRelPath: string | null;
  readonly developerDiffAbsPath: string | null;
}

interface DeveloperEvidenceCheckParams {
  readonly report: RunReport;
  readonly diffText: string;
  readonly evidenceError: string | null;
  readonly resolvedReportAbsPath: string | null;
  readonly evidenceBaseDir: string;
  readonly requireRequiredVerifierEvidence: boolean;
  readonly verifySnapshotSha256?: string;
  readonly diffMismatchFailureCode?: "candidate_evidence_mismatch" | "stale_review_candidate_changed";
}

type DeveloperEvidenceCheckResult =
  | { readonly ok: true; readonly diffSha256: string }
  | {
      readonly ok: false;
      readonly failureCode: "candidate_evidence_mismatch" | "stale_review_candidate_changed";
      readonly reason: string;
    };

/**
 * Shared, read-only verification of developer report structure, candidateArtifact binding,
 * persisted patch SHA-256, optional workspace snapshot SHA-256, and persisted per-case verifier
 * evidence files. Reused across pre-review gating, final pre-approval re-verification, and
 * review freshness/reusability checks so all entry points enforce identical standards.
 */
async function verifyDeveloperCandidateEvidence(
  params: DeveloperEvidenceCheckParams,
): Promise<DeveloperEvidenceCheckResult> {
  if (params.evidenceError !== null) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: params.evidenceError,
    };
  }
  if (!isRunReport(params.report)) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: "Developer report failed strict RunReport schema validation.",
    };
  }
  if (params.resolvedReportAbsPath === null) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        "Persisted developer report could not be located under trusted evidenceBaseDir; cannot verify persisted candidate or test evidence.",
    };
  }
  if (params.diffText.trim().length === 0) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        "Candidate patch (workspace.diff) is empty; an empty patch cannot be verified or approved.",
    };
  }
  if (params.report.changes === null || params.report.changes.changedFiles.length === 0) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        "Developer report contains no approved workspace file changes bound to the candidate patch.",
    };
  }
  const devArtifact = params.report.candidateArtifact;
  if (devArtifact === undefined || devArtifact === null) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        "Developer report lacks candidateArtifact digest binding (e.g., historical unbound report). Historical reports remain readable, but cannot impersonate valid bound candidate evidence.",
    };
  }
  const actualDiffSha256 = createHash("sha256").update(params.diffText, "utf8").digest("hex");
  if (actualDiffSha256 !== devArtifact.diffSha256) {
    return {
      ok: false,
      failureCode: params.diffMismatchFailureCode ?? "candidate_evidence_mismatch",
      reason:
        "Persisted workspace.diff SHA-256 does not match developerReport.candidateArtifact.diffSha256; candidate patch was replaced or tampered after developer verification.",
    };
  }
  if (
    isProgrammaticVerificationPassed(params.report) &&
    !devArtifact.verifiedByCandidateAssertions
  ) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        "Developer report candidateArtifact is not marked verifiedByCandidateAssertions despite claiming passing assertions.",
    };
  }
  const verifierCheck = await verifyPersistedVerifierEvidence(
    params.report,
    params.resolvedReportAbsPath,
    params.evidenceBaseDir,
    { requireRequiredEvidence: params.requireRequiredVerifierEvidence },
  );
  if (!verifierCheck.ok) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason: verifierCheck.reason,
    };
  }
  if (
    params.verifySnapshotSha256 !== undefined &&
    params.verifySnapshotSha256 !== devArtifact.candidateSnapshotSha256
  ) {
    return {
      ok: false,
      failureCode: "candidate_evidence_mismatch",
      reason:
        "Clean-replayed candidate workspace snapshot SHA-256 does not match developerReport.candidateArtifact.candidateSnapshotSha256; candidate code is inconsistent with tested snapshot.",
    };
  }
  return { ok: true, diffSha256: actualDiffSha256 };
}

type UpstreamDeveloperStatusResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: "blocked" | "failed";
      readonly failureCode:
        | "programmatic_verification_failed"
        | "upstream_developer_blocked"
        | "upstream_developer_not_passed";
      readonly reason: string;
    };

function evaluateUpstreamDeveloperStatus(developerReport: RunReport): UpstreamDeveloperStatusResult {
  if (!isProgrammaticVerificationPassed(developerReport)) {
    return {
      ok: false,
      status: "failed",
      failureCode: "programmatic_verification_failed",
      reason:
        "Objective programmatic verification did not pass; independent reviewer opinion is diagnostic only and cannot grant delivery eligibility.",
    };
  }
  if (developerReport.status !== "passed" || developerReport.failureCode !== null) {
    const devCode = developerReport.failureCode ?? "unknown";
    if (developerReport.status === "blocked") {
      return {
        ok: false,
        status: "blocked",
        failureCode: "upstream_developer_blocked",
        reason: `Upstream developer run "${developerReport.runId}" was blocked (${devCode}); independent_session cannot bypass upstream strict policies and delivery eligibility is denied.`,
      };
    }
    return {
      ok: false,
      status: "failed",
      failureCode: "upstream_developer_not_passed",
      reason: `Upstream developer run "${developerReport.runId}" did not pass (status=${developerReport.status}, failureCode=${devCode}); delivery eligibility is denied.`,
    };
  }
  return { ok: true };
}

async function resolveDeveloperReportInput(
  options: Pick<
    IndependentReviewOptions,
    "developerReport" | "developerReportPath" | "developerDiffText"
  >,
  evidenceBaseDir: string,
): Promise<ResolvedDeveloperInput> {
  if (options.developerReport !== undefined) {
    if (!isRunReport(options.developerReport)) {
      throw new Error("In-memory developerReport is not a valid SoloForge RunReport.");
    }
    const report = options.developerReport;
    let evidenceError: string | null = null;
    let resolvedReportAbsPath: string | null = null;
    let developerReportRelPath: string | null = null;
    let persistedReport: RunReport | null = null;

    // Locate persisted developer report via explicit developerReportPath (if provided)
    // or trusted evidenceBaseDir + report.evidence.reportPath (anchored to report.runId).
    let expectedReportAbsPath: string;
    let reportRefForRead: string;
    if (
      options.developerReportPath !== undefined &&
      options.developerReportPath.trim().length > 0
    ) {
      reportRefForRead = options.developerReportPath.trim();
      expectedReportAbsPath = resolveReviewOrRunReportAbsPath(
        reportRefForRead,
        evidenceBaseDir,
        "run-",
      );
    } else {
      reportRefForRead = report.evidence.reportPath;
      expectedReportAbsPath = resolveEvidencePath(evidenceBaseDir, report.evidence.reportPath);
    }

    try {
      persistedReport = await readRunReport(reportRefForRead, evidenceBaseDir);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      evidenceError = `Persisted developer report (${report.evidence.reportPath}) could not be verified under evidenceBaseDir (${redactText(msg)}); in-memory developerReport cannot bypass persisted evidence verification.`;
    }

    if (persistedReport !== null) {
      if (canonicalJsonStringify(report) !== canonicalJsonStringify(persistedReport)) {
        evidenceError = `In-memory developerReport (${report.runId}) does not match persisted developer report on disk; in-memory input cannot override or bypass persisted evidence.`;
      } else {
        resolvedReportAbsPath = expectedReportAbsPath;
        developerReportRelPath = toSafeRelativeFromBase(evidenceBaseDir, expectedReportAbsPath);
      }
    }

    let diffText = options.developerDiffText ?? "";
    let candidateDiffRelPath: string | null = null;
    let developerDiffAbsPath: string | null = null;
    if (report.evidence.diffPath === null) {
      evidenceError ??= "Developer report does not reference a persisted workspace.diff file.";
    } else if (resolvedReportAbsPath !== null) {
      try {
        const loaded = await readEvidenceFileRelativeOrSibling(
          evidenceBaseDir,
          resolvedReportAbsPath,
          report.evidence.diffPath,
        );
        developerDiffAbsPath = loaded.absPath;
        candidateDiffRelPath = toSafeRelativeFromBase(evidenceBaseDir, developerDiffAbsPath);
        if (
          options.developerDiffText !== undefined &&
          options.developerDiffText !== loaded.content
        ) {
          evidenceError ??=
            "In-memory developerDiffText does not match persisted workspace.diff on disk; in-memory diff cannot override persisted patch evidence.";
        }
        diffText = loaded.content;
      } catch {
        evidenceError ??= `Persisted workspace.diff (${report.evidence.diffPath}) is missing or unreadable.`;
      }
    }

    return {
      report,
      diffText,
      evidenceError,
      resolvedReportAbsPath,
      developerReportRelPath,
      candidateDiffRelPath,
      developerDiffAbsPath,
    };
  }

  if (options.developerReportPath === undefined || options.developerReportPath.trim().length === 0) {
    throw new Error(
      "Independent review requires either developerReportPath or developerReport.",
    );
  }

  const rawRef = options.developerReportPath.trim();
  const resolvedReportAbsPath = resolveReviewOrRunReportAbsPath(rawRef, evidenceBaseDir, "run-");
  const report = await readRunReport(rawRef, evidenceBaseDir);
  const developerReportRelPath = toSafeRelativeFromBase(evidenceBaseDir, resolvedReportAbsPath);

  let diffText = options.developerDiffText ?? "";
  let evidenceError: string | null = null;
  let candidateDiffRelPath: string | null = null;
  let developerDiffAbsPath: string | null = null;
  if (report.evidence.diffPath === null) {
    evidenceError = "Developer report does not reference a persisted workspace.diff file.";
  } else {
    try {
      const loaded = await readEvidenceFileRelativeOrSibling(
        evidenceBaseDir,
        resolvedReportAbsPath,
        report.evidence.diffPath,
      );
      developerDiffAbsPath = loaded.absPath;
      candidateDiffRelPath = toSafeRelativeFromBase(evidenceBaseDir, developerDiffAbsPath);
      if (
        options.developerDiffText !== undefined &&
        options.developerDiffText !== loaded.content
      ) {
        evidenceError =
          "Supplied developerDiffText does not match persisted workspace.diff on disk; in-memory diff cannot override persisted patch evidence.";
      }
      diffText = loaded.content;
    } catch {
      evidenceError = `Persisted workspace.diff (${report.evidence.diffPath}) is missing or unreadable.`;
    }
  }
  return {
    report,
    diffText,
    evidenceError,
    resolvedReportAbsPath,
    developerReportRelPath,
    candidateDiffRelPath,
    developerDiffAbsPath,
  };
}

export async function runIndependentReview(
  options: IndependentReviewOptions,
): Promise<CrossReviewReport> {
  return runIndependentReviewInternal(options, undefined);
}

export async function runIndependentReviewForTest(
  options: IndependentReviewOptions,
  testHooks?: ReviewTestHooks,
): Promise<CrossReviewReport> {
  return runIndependentReviewInternal(options, testHooks);
}

async function runIndependentReviewInternal(
  options: IndependentReviewOptions,
  testHooks?: ReviewTestHooks,
): Promise<CrossReviewReport> {
  const startedAtDate = new Date();
  const startedAt = startedAtDate.toISOString();
  const startMs = Date.now();
  const reviewId = createReviewId();
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? resolveDefaultEvidenceBaseDir());
  const reviewDir = path.join(evidenceBaseDir, reviewId);
  const reviewerProfile = options.reviewerProfile;
  const independencePolicy: IndependencePolicy = options.independencePolicy ?? "strict_cross_model";
  const reviewerEnvSource = options.reviewerEnvSource ?? process.env;
  const runtimeSecrets = collectRuntimeSensitiveValues(reviewerProfile.connection, reviewerEnvSource);
  const adapter = createReviewerAdapter(reviewerProfile.tool.kind);
  const initialExecutionMode: ExecutionMode =
    reviewerProfile.tool.kind === "mock"
      ? "mock"
      : testHooks?.adapterHooks?.fakeCliInvocation !== undefined
        ? "fake_cli"
        : "real_cli";

  const developerInput = await resolveDeveloperReportInput(options, evidenceBaseDir);
  const developerReport = developerInput.report;
  let currentDeveloperReport = developerReport;
  const developerParticipant = buildDeveloperParticipantSummary(developerReport);
  let programmaticVerificationPassed = isProgrammaticVerificationPassed(developerReport);
  const initialDiffText = developerInput.diffText;

  let frozenDesignId: string | null = null;
  let resolvedFrozenRequirement: FrozenRequirementInput | null = null;
  let frozenRequirementError: string | null = null;
  let frozenRequirementSummaryForReport: string | undefined;
  let frozenAcceptanceCriteriaForReport: readonly NumberedAcceptanceCriterion[] | undefined;

  const inspectDesignForReview = (designReport: DesignReport): void => {
    frozenDesignId = designReport.designId;
    if (
      designReport.designReadiness !== "ready" ||
      designReport.status !== "passed" ||
      designReport.design === null ||
      designReport.design.status !== "ready"
    ) {
      frozenRequirementError = `Design report "${designReport.designId}" is not ready for review (readiness=${designReport.designReadiness}, status=${designReport.status}); requires status=passed, designReadiness=ready, zero openQuestions, and valid numbered acceptanceCriteria.`;
      return;
    }
    if (designReport.design.openQuestions.length > 0) {
      frozenRequirementError = `Design report "${designReport.designId}" still has ${String(designReport.design.openQuestions.length)} unresolved open question(s) requiring user decision; cannot proceed to review.`;
      return;
    }
    const criteriaCheck = validateFrozenCriteriaList(designReport.design.acceptanceCriteria);
    if (!criteriaCheck.ok) {
      frozenRequirementError = `Design report "${designReport.designId}" has invalid acceptance criteria: ${criteriaCheck.reason}`;
      return;
    }
    resolvedFrozenRequirement = {
      designId: designReport.designId,
      requirementSummary: designReport.design.requirementSummary,
      acceptanceCriteria: designReport.design.acceptanceCriteria,
    };
  };

  let frozenDesignMismatchError: string | null = null;

  if (options.designReport !== undefined) {
    inspectDesignForReview(options.designReport);
  } else if (options.designReportPath !== undefined && options.designReportPath.trim().length > 0) {
    const loadedDesign: DesignReport = await readDesignReport(
      options.designReportPath.trim(),
      evidenceBaseDir,
    );
    inspectDesignForReview(loadedDesign);
  } else if (options.frozenRequirement !== undefined) {
    frozenDesignId = options.frozenRequirement.designId ?? null;
    const criteriaCheck = validateFrozenCriteriaList(options.frozenRequirement.acceptanceCriteria);
    if (options.frozenRequirement.requirementSummary.trim().length === 0) {
      frozenRequirementError =
        "Frozen requirement input must include a non-empty requirementSummary and at least one numbered acceptance criterion.";
    } else if (!criteriaCheck.ok) {
      frozenRequirementError = criteriaCheck.reason;
    } else {
      resolvedFrozenRequirement = options.frozenRequirement;
    }
  } else if (
    developerReport.frozenRequirementSummary !== undefined &&
    developerReport.frozenAcceptanceCriteria !== undefined
  ) {
    frozenDesignId = developerReport.frozenDesignId ?? null;
    const criteriaCheck = validateFrozenCriteriaList(developerReport.frozenAcceptanceCriteria);
    if (!criteriaCheck.ok) {
      frozenRequirementError = criteriaCheck.reason;
    } else {
      resolvedFrozenRequirement = {
        ...(developerReport.frozenDesignId !== undefined
          ? { designId: developerReport.frozenDesignId }
          : {}),
        requirementSummary: developerReport.frozenRequirementSummary,
        acceptanceCriteria: developerReport.frozenAcceptanceCriteria,
      };
    }
  }

  // Enforce shared Designer acceptance basis consistency between Developer and Reviewer.
  if (
    frozenRequirementError === null &&
    resolvedFrozenRequirement !== null &&
    developerReport.frozenRequirementSummary !== undefined &&
    developerReport.frozenAcceptanceCriteria !== undefined
  ) {
    const devDesignId = developerReport.frozenDesignId ?? null;
    const revDesignId = resolvedFrozenRequirement.designId ?? null;
    if (devDesignId !== null && revDesignId !== null && devDesignId !== revDesignId) {
      frozenDesignMismatchError = `Developer run "${developerReport.runId}" was bound to frozen design "${devDesignId}", which does not match reviewer frozen design "${revDesignId}".`;
    } else {
      const normalizeCriteria = (list: readonly NumberedAcceptanceCriterion[]) =>
        list.map((c) => ({
          id: c.id.trim(),
          description: c.description.trim(),
          verificationMethod: c.verificationMethod !== undefined ? c.verificationMethod.trim() : null,
        }));
      if (
        developerReport.frozenRequirementSummary.trim() !==
          resolvedFrozenRequirement.requirementSummary.trim() ||
        canonicalJsonStringify(normalizeCriteria(developerReport.frozenAcceptanceCriteria)) !==
          canonicalJsonStringify(normalizeCriteria(resolvedFrozenRequirement.acceptanceCriteria))
      ) {
        frozenDesignMismatchError = `Developer run "${developerReport.runId}" frozen requirement or numbered acceptance criteria do not match the frozen specification supplied to Reviewer.`;
      }
    }
  }

  if (resolvedFrozenRequirement !== null) {
    frozenRequirementSummaryForReport = resolvedFrozenRequirement.requirementSummary;
    frozenAcceptanceCriteriaForReport = resolvedFrozenRequirement.acceptanceCriteria;
  }

  let candidateDigest = computeCandidateDigest({
    developerRunId: developerReport.runId,
    allowedPaths: developerReport.changes?.allowedPaths ?? ["src/tags.mjs"],
    diffText: initialDiffText,
    ...(frozenRequirementSummaryForReport !== undefined
      ? { requirementSummary: frozenRequirementSummaryForReport }
      : {}),
    ...(frozenAcceptanceCriteriaForReport !== undefined
      ? { acceptanceCriteria: frozenAcceptanceCriteriaForReport }
      : {}),
  });

  let reviewerCliVersion: string | null = null;
  let reviewerExecutionMode: ExecutionMode = initialExecutionMode;
  let reviewerIsAi = reviewerExecutionMode === "real_cli";
  let reviewerModel: ModelVerificationSummary = {
    requestedModel: reviewerProfile.model.requestedModel,
    returnedModel: null,
    verifiedUpstreamModel: null,
    expectedModelFamily: reviewerProfile.model.expectedModelFamily,
    verificationStatus:
      reviewerExecutionMode === "mock" ? "not_applicable" : "unverified_missing_model",
    verificationReason: "Reviewer CLI has not returned model metadata yet.",
  };
  let reviewerUsage: UsageSummary = {
    cliLaunchCount: 0,
    conversationTurns: null,
    apiRequestCount: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    totalTokens: null,
    source: reviewerExecutionMode === "mock" ? "not_applicable" : "unknown",
  };
  const reviewerBillingMode = resolveEffectiveBillingMode(reviewerProfile.connection);
  let reviewerCost: CostSummary = {
    totalUsd: null,
    currency: "USD",
    source: reviewerExecutionMode === "mock" ? "not_applicable" : "unknown",
    costBasis: reviewerExecutionMode === "mock" ? "not_applicable" : "unknown",
    billingMode: reviewerBillingMode,
    cliReportedUsd: null,
    budgetCapUsd: reviewerProfile.policy.maxBudgetUsd,
    hardCapEnforced: false,
  };
  let reviewerExecution: ProcessExecutionSummary | null = null;
  let reviewerIsolation: IsolationReportSummary = {
    requestedMode: reviewerProfile.policy.isolationMode,
    effectiveMode:
      reviewerProfile.policy.isolationMode === "strict_isolated" ? "blocked" : "supervised_degraded",
    cliPermissionRestrictionsEnforced: false,
    osSandboxEnforced: false,
    osSandboxAppliesToActor: false,
    osSandboxAppliesToCandidateVerification: false,
    gaps: [ISOLATION_NOTICE],
  };
  let readOnlyCheck: ReviewerReadOnlyCheckSummary | null = null;
  let reviewOutput: StructuredReviewOutput | null = null;
  let permissionDenials: string[] = [];
  let warnings: string[] = [];
  let status: RunStatus = "failed";
  let failureCode: FailureCode | null = null;
  let sanitizedError: string | null = null;
  let orchestratorDecision = "Review did not complete.";

  let reviewerStdoutPath: string | null = null;
  let reviewerStderrPath: string | null = null;
  let reviewerPromptPath: string | null = null;

  await mkdir(reviewDir, { recursive: true });
  const reportPath = path.join(reviewDir, "report.json");

  const buildReviewerParticipant = (durationMs: number): RoleParticipantSummary => {
    const effectiveReviewerCost: CostSummary =
      reviewerCost.billingMode !== undefined
        ? reviewerCost
        : { ...reviewerCost, billingMode: reviewerBillingMode };
    return {
      role: "reviewer",
      runId: reviewId,
      adapterName: adapter.name,
      cliVersion: reviewerCliVersion,
      executionMode: reviewerExecutionMode,
      isAi: reviewerIsAi,
      connectionName: reviewerProfile.connection.name,
      connectionProvider: reviewerProfile.connection.provider,
      authType: reviewerProfile.connection.authType,
      billingMode: effectiveReviewerCost.billingMode ?? reviewerBillingMode,
      model: reviewerModel,
      canonicalModelFamily: resolveParticipantCanonicalFamily(reviewerModel),
      usage: reviewerUsage,
      cost: effectiveReviewerCost,
      durationMs,
    };
  };

  const finalizeReport = async (): Promise<CrossReviewReport> => {
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startMs);
    const reviewerParticipant = buildReviewerParticipant(durationMs);
    const finalizedDeveloperParticipant = buildDeveloperParticipantSummary(currentDeveloperReport);
    const independence = evaluateCrossModelIndependence(
      finalizedDeveloperParticipant,
      reviewerParticipant,
      independencePolicy,
    );

    const evidence: CrossReviewEvidencePaths = {
      reviewDir: reviewId,
      reportPath: toRelativeEvidencePath(reviewId, "report.json"),
      reviewerStdoutPath,
      reviewerStderrPath,
      reviewerPromptPath,
      developerReportPath: developerInput.developerReportRelPath,
      candidateDiffPath: developerInput.candidateDiffRelPath,
    };

    const rawReport: CrossReviewReport = {
      schemaVersion: "v01-c.1",
      reviewId,
      developerRunId: currentDeveloperReport.runId,
      developerStatus: currentDeveloperReport.status,
      developerFailureCode: currentDeveloperReport.failureCode,
      deliveryEligible: status === "passed",
      ...(frozenDesignId !== null ? { frozenDesignId } : {}),
      ...(frozenRequirementSummaryForReport !== undefined
        ? { frozenRequirementSummary: frozenRequirementSummaryForReport }
        : {}),
      ...(frozenAcceptanceCriteriaForReport !== undefined
        ? { frozenAcceptanceCriteria: frozenAcceptanceCriteriaForReport }
        : {}),
      candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION,
      candidateDigest,
      status,
      failureCode,
      startedAt,
      finishedAt,
      durationMs,
      isolationNotice: ISOLATION_NOTICE,
      workspaceMode: "disposable_temp_fixture",
      programmaticVerificationPassed,
      orchestratorDecision,
      developer: finalizedDeveloperParticipant,
      reviewer: reviewerParticipant,
      reviewerExecution,
      reviewerIsolation,
      readOnlyCheck,
      independence,
      review: reviewOutput,
      permissionDenials,
      ...(warnings.length > 0 ? { warnings } : {}),
      sanitizedError,
      evidence,
    };

    const sanitized = sanitizeCrossReviewReport(rawReport, runtimeSecrets);
    if (!isCrossReviewReport(sanitized)) {
      throw new Error(
        `Internal invariant violation: generated CrossReviewReport failed schema validation (status=${rawReport.status}, failureCode=${String(rawReport.failureCode)}).`,
      );
    }
    await writeFile(reportPath, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
    return sanitized;
  };

  // 1. Reject real repository paths immediately.
  try {
    rejectRealRepositoryPath(options.repoPath);
  } catch (repoErr: unknown) {
    status = "blocked";
    failureCode = "real_repo_rejected";
    sanitizedError = sanitizeThrownError(repoErr, runtimeSecrets).message;
    orchestratorDecision = "Blocked: real repository paths are not allowed in V01-C1.";
    return finalizeReport();
  }

  // 2. Enforce tool-agnostic role permission matrix before touching lock or workspace.
  const rolePolicyCheck = validateRoleExecutionPolicy(reviewerProfile, "reviewer");
  if (!rolePolicyCheck.ok) {
    status = "blocked";
    failureCode = rolePolicyCheck.failureCode;
    sanitizedError = rolePolicyCheck.message;
    orchestratorDecision = `Blocked: ${rolePolicyCheck.message}`;
    return finalizeReport();
  }

  // 2b. Reject unready design / missing acceptance criteria when a design/frozen requirement is supplied.
  if (frozenRequirementError !== null) {
    status = "blocked";
    failureCode = "design_not_ready";
    sanitizedError = frozenRequirementError;
    orchestratorDecision = `Blocked: ${frozenRequirementError}`;
    return finalizeReport();
  }

  // 2c. Reject mismatch between Developer's bound frozen design and Reviewer's frozen design.
  if (frozenDesignMismatchError !== null) {
    status = "failed";
    failureCode = "candidate_evidence_mismatch";
    sanitizedError = frozenDesignMismatchError;
    orchestratorDecision = `Failed: ${frozenDesignMismatchError}`;
    return finalizeReport();
  }

  // 3. Enforce dual authorization gate for non-mock reviewer execution.
  if (adapter.name !== "mock") {
    if (
      !reviewerProfile.policy.allowRealExecution ||
      options.explicitRealExecutionAuthorized !== true
    ) {
      status = "blocked";
      failureCode = "real_execution_unauthorized";
      sanitizedError =
        "Real CLI review execution is disabled by default. Both profile policy.allowRealExecution=true and explicit --allow-real-execution authorization are required.";
      orchestratorDecision = "Blocked: real execution authorization missing.";
      return finalizeReport();
    }
    if (!reviewerProfile.policy.allowSendRepoContent) {
      status = "blocked";
      failureCode = "real_execution_unauthorized";
      sanitizedError =
        "Sending review content to external model services is disabled (policy.allowSendRepoContent=false).";
      orchestratorDecision = "Blocked: outbound review content disabled.";
      return finalizeReport();
    }
  }

  if (options.signal?.aborted) {
    status = "cancelled";
    failureCode = "cancelled";
    sanitizedError = "Independent review was cancelled before starting.";
    orchestratorDecision = "Cancelled before launch.";
    return finalizeReport();
  }

  // 4. Acquire unified single-writer lock across runs/preflights/reviews.
  const lockResult = await acquireWriterLock(evidenceBaseDir, reviewId);
  if (!lockResult.acquired) {
    status = "blocked";
    failureCode = lockResult.failureCode;
    sanitizedError = redactText(lockResult.reason, runtimeSecrets);
    orchestratorDecision = "Blocked: writer lock unavailable or blocked by unconfirmed exit.";
    return finalizeReport();
  }
  const lockLease = lockResult.lease;
  let preserveBlockedLock = false;
  let workspaceRootToClean: string | null = null;
  let isolatedConfigDir: string | null = null;

  try {
    // 5. Run offline preflight for the reviewer adapter under the writer lock.
    const preflightResult = await adapter.preflight(reviewerProfile, {
      envSource: reviewerEnvSource,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(testHooks?.adapterHooks !== undefined ? { internalHooks: testHooks.adapterHooks } : {}),
    });
    reviewerCliVersion = preflightResult.cliVersion;
    reviewerExecutionMode = preflightResult.executionMode;
    reviewerIsAi = reviewerExecutionMode === "real_cli";
    reviewerIsolation = {
      requestedMode: preflightResult.isolationAssessment.requestedMode,
      effectiveMode: preflightResult.isolationAssessment.effectiveMode,
      cliPermissionRestrictionsEnforced:
        preflightResult.isolationAssessment.cliPermissionRestrictions.enforceable,
      osSandboxEnforced: preflightResult.isolationAssessment.osSandbox.enforced,
      osSandboxAppliesToActor: preflightResult.isolationAssessment.osSandbox.appliesToActor,
      osSandboxAppliesToCandidateVerification:
        preflightResult.isolationAssessment.osSandbox.appliesToCandidateVerification,
      gaps: [...preflightResult.isolationAssessment.gaps],
    };

    if (preflightResult.unconfirmedExit !== null) {
      await markWriterBlockedUnconfirmedExit(
        evidenceBaseDir,
        lockLease,
        preflightResult.unconfirmedExit.pid,
        `${preflightResult.unconfirmedExit.stageLabel} process exit could not be confirmed.`,
      );
      preserveBlockedLock = true;
      status = "blocked";
      failureCode = "exit_unconfirmed";
      sanitizedError = redactText(
        `${preflightResult.unconfirmedExit.stageLabel} process exit could not be confirmed; writer lock retained until resolved.`,
        runtimeSecrets,
      );
      orchestratorDecision = "Blocked: reviewer preflight subprocess exit unconfirmed.";
      return await finalizeReport();
    }

    if (preflightResult.status === "cancelled" || options.signal?.aborted) {
      status = "cancelled";
      failureCode = "cancelled";
      sanitizedError = "Independent review was cancelled during reviewer preflight.";
      orchestratorDecision = "Cancelled during preflight.";
      return await finalizeReport();
    }

    if (preflightResult.status !== "ready") {
      const issueSummary = preflightResult.issues.map((i) => `[${i.code}] ${i.message}`).join("; ");
      if (preflightResult.issues.some((i) => i.code === "role_not_implemented")) {
        status = "blocked";
        failureCode = "role_not_implemented";
      } else if (
        preflightResult.issues.some(
          (i) => i.code === "role_permission_violation" || i.code === "role_mismatch",
        )
      ) {
        status = "blocked";
        failureCode = "role_permission_violation";
      } else if (preflightResult.issues.some((i) => i.code === "isolation_unsupported")) {
        status = "blocked";
        failureCode = "isolation_unsupported";
      } else if (preflightResult.issues.some((i) => i.code === "untrusted_executable")) {
        status = "blocked";
        failureCode = "untrusted_executable";
      } else {
        status = "blocked";
        failureCode = "preflight_failed";
      }
      sanitizedError = redactText(
        issueSummary || `Reviewer adapter preflight failed with status "${preflightResult.status}".`,
        runtimeSecrets,
      );
      orchestratorDecision = `Blocked: reviewer preflight failed (${preflightResult.status}).`;
      return await finalizeReport();
    }

    // 6. Verify candidate patch & developer test evidence binding BEFORE launching reviewer.
    const failCandidateEvidence = async (reason: string): Promise<CrossReviewReport> => {
      programmaticVerificationPassed = false;
      status = "failed";
      failureCode = "candidate_evidence_mismatch";
      sanitizedError = redactText(reason, runtimeSecrets);
      orchestratorDecision = `Failed: candidate/test evidence binding check failed (${redactText(reason, runtimeSecrets)}).`;
      return await finalizeReport();
    };

    const preReviewEvidenceCheck = await verifyDeveloperCandidateEvidence({
      report: developerReport,
      diffText: initialDiffText,
      evidenceError: developerInput.evidenceError,
      resolvedReportAbsPath: developerInput.resolvedReportAbsPath,
      evidenceBaseDir,
      requireRequiredVerifierEvidence: programmaticVerificationPassed,
    });
    if (!preReviewEvidenceCheck.ok) {
      return await failCandidateEvidence(preReviewEvidenceCheck.reason);
    }
    const devArtifact = developerReport.candidateArtifact!;

    // 6b. Prepare clean disposable review workspace & apply persisted candidate patch.
    const reviewFixture = await createDisposableFixture();
    workspaceRootToClean = reviewFixture.rootDir;

    const replayResult = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: reviewFixture.rootDir,
      patchText: initialDiffText,
      trustedAllowedPaths: reviewFixture.allowedPaths,
      timeoutMs: reviewerProfile.policy.timeoutMs,
      killGraceMs: reviewerProfile.policy.killGraceMs,
      confirmExitTimeoutMs: reviewerProfile.policy.confirmExitTimeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      extraSecrets: runtimeSecrets,
    });
    if (!replayResult.ok) {
      if (!replayResult.exitConfirmed) {
        await markWriterBlockedUnconfirmedExit(
          evidenceBaseDir,
          lockLease,
          replayResult.pid,
          replayResult.reason,
        );
        preserveBlockedLock = true;
        programmaticVerificationPassed = false;
        status = "blocked";
        failureCode = "exit_unconfirmed";
        sanitizedError = redactText(replayResult.reason, runtimeSecrets);
        orchestratorDecision = "Blocked: patch replay subprocess exit unconfirmed.";
        return await finalizeReport();
      }
      if (replayResult.cancelled || options.signal?.aborted) {
        programmaticVerificationPassed = false;
        status = "cancelled";
        failureCode = "cancelled";
        sanitizedError = redactText(replayResult.reason, runtimeSecrets);
        orchestratorDecision = "Cancelled while preparing review workspace.";
        return await finalizeReport();
      }
      programmaticVerificationPassed = false;
      status = "failed";
      failureCode = "clean_replay_failed";
      sanitizedError = redactText(replayResult.reason, runtimeSecrets);
      orchestratorDecision = "Failed: candidate patch could not be replayed onto clean review workspace.";
      return await finalizeReport();
    }

    // 6c. Capture before-review snapshot & verify it matches developer's verified candidate snapshot digest.
    const beforeReviewSnap = await captureWorkspaceSnapshot(reviewFixture.rootDir);
    const replayedSnapshotSha256 = computeWorkspaceSnapshotDigest(beforeReviewSnap);
    if (replayedSnapshotSha256 !== devArtifact.candidateSnapshotSha256) {
      return await failCandidateEvidence(
        "Clean-replayed candidate workspace snapshot SHA-256 does not match developerReport.candidateArtifact.candidateSnapshotSha256; candidate code is inconsistent with tested snapshot.",
      );
    }

    // 6d. Independently re-verify candidate assertions on the clean replayed copy before review.
    if (programmaticVerificationPassed) {
      const cleanVerifyOutcome = await runIndependentAssertions({
        phase: "clean_replay",
        targetFilePath: reviewFixture.targetFilePath,
        cwd: reviewFixture.rootDir,
        killGraceMs: reviewerProfile.policy.killGraceMs,
        confirmExitTimeoutMs: reviewerProfile.policy.confirmExitTimeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (!cleanVerifyOutcome.exitConfirmed) {
        await markWriterBlockedUnconfirmedExit(
          evidenceBaseDir,
          lockLease,
          cleanVerifyOutcome.pid,
          "Pre-review clean-copy verifier process exit could not be confirmed.",
        );
        preserveBlockedLock = true;
        programmaticVerificationPassed = false;
        status = "blocked";
        failureCode = "exit_unconfirmed";
        sanitizedError = "Pre-review clean-copy verifier subprocess exit could not be confirmed; writer lock retained until resolved.";
        orchestratorDecision = "Blocked: pre-review clean-copy verifier exit unconfirmed.";
        return await finalizeReport();
      }
      if (cleanVerifyOutcome.cancelled || cleanVerifyOutcome.result.status === "cancelled" || options.signal?.aborted) {
        programmaticVerificationPassed = false;
        status = "cancelled";
        failureCode = "cancelled";
        sanitizedError = "Independent review was cancelled during pre-review clean-copy verification.";
        orchestratorDecision = "Cancelled during pre-review clean-copy verification.";
        return await finalizeReport();
      }
      if (cleanVerifyOutcome.result.status !== "passed") {
        programmaticVerificationPassed = false;
        status = "failed";
        failureCode = "clean_replay_failed";
        sanitizedError = redactText(
          cleanVerifyOutcome.result.error ??
            `Pre-review clean-copy verification failed (${String(cleanVerifyOutcome.result.passedTests)}/${String(cleanVerifyOutcome.result.totalTests)} passed).`,
          runtimeSecrets,
        );
        orchestratorDecision = "Failed: candidate failed independent assertions on clean-copy replay before review.";
        return await finalizeReport();
      }
    }

    // 7. Bind candidateDigest to exact workspace, diff, frozen requirement, and numbered acceptance criteria.
    const effectiveRequirement =
      resolvedFrozenRequirement !== null
        ? resolvedFrozenRequirement.requirementSummary
        : reviewFixture.taskDescription;
    const effectiveCriteria =
      resolvedFrozenRequirement !== null
        ? resolvedFrozenRequirement.acceptanceCriteria
        : FIXTURE_NUMBERED_ACCEPTANCE_CRITERIA;
    frozenRequirementSummaryForReport = effectiveRequirement;
    frozenAcceptanceCriteriaForReport = effectiveCriteria;
    candidateDigest = computeCandidateDigest({
      developerRunId: developerReport.runId,
      allowedPaths: reviewFixture.allowedPaths,
      diffText: initialDiffText,
      workspaceSnapshot: beforeReviewSnap,
      requirementSummary: effectiveRequirement,
      acceptanceCriteria: effectiveCriteria,
    });

    // 8. Build Designer/Developer-chat-free independent review prompt with numbered criteria.
    const reviewPrompt = redactText(
      buildIndependentReviewPrompt({
        taskDescription: effectiveRequirement,
        acceptanceCriteria: effectiveCriteria,
        developerReport,
        diffText: initialDiffText,
      }),
      runtimeSecrets,
    );
    const promptAbsPath = path.join(reviewDir, "reviewer.prompt.txt");
    await writeFile(promptAbsPath, `${reviewPrompt}\n`, "utf8");
    reviewerPromptPath = toRelativeEvidencePath(reviewId, "reviewer.prompt.txt");

    // 9. Execute reviewer in an isolated temporary config directory using ONLY reviewer env.
    isolatedConfigDir = await mkdtemp(path.join(os.tmpdir(), ISOLATED_REVIEWER_CONFIG_PREFIX));
    const adapterOutput = await adapter.execute({
      runId: reviewId,
      profile: reviewerProfile,
      workspaceDir: reviewFixture.rootDir,
      isolatedConfigDir,
      taskPrompt: reviewPrompt,
      allowedPaths: [],
      outputSchema: REVIEW_OUTPUT_JSON_SCHEMA,
      envSource: reviewerEnvSource,
      explicitRealExecutionAuthorized: options.explicitRealExecutionAuthorized === true,
      preflightResult,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(testHooks?.adapterHooks !== undefined ? { internalHooks: testHooks.adapterHooks } : {}),
    });

    reviewerCliVersion = adapterOutput.cliVersion;
    reviewerExecutionMode = adapterOutput.executionMode;
    reviewerIsAi = adapterOutput.isAi;
    reviewerExecution = adapterOutput.processResult.summary;
    reviewerModel = adapterOutput.modelVerification;
    reviewerUsage = adapterOutput.usage;
    reviewerCost = adapterOutput.cost;
    permissionDenials = [...adapterOutput.permissionDenials];
    warnings = [...(adapterOutput.warnings ?? [])];

    const stdoutAbsPath = path.join(reviewDir, "reviewer.stdout.log");
    const stderrAbsPath = path.join(reviewDir, "reviewer.stderr.log");
    await writeFile(
      stdoutAbsPath,
      redactText(adapterOutput.processResult.stdout, runtimeSecrets),
      "utf8",
    );
    await writeFile(
      stderrAbsPath,
      redactText(adapterOutput.processResult.stderr, runtimeSecrets),
      "utf8",
    );
    reviewerStdoutPath = toRelativeEvidencePath(reviewId, "reviewer.stdout.log");
    reviewerStderrPath = toRelativeEvidencePath(reviewId, "reviewer.stderr.log");

    // 10. Unconfirmed exit MUST persist writer lock immediately.
    if (
      adapterOutput.outcome === "unconfirmed_exit" ||
      !adapterOutput.processResult.summary.exitConfirmed
    ) {
      await markWriterBlockedUnconfirmedExit(
        evidenceBaseDir,
        lockLease,
        adapterOutput.processResult.summary.pid,
        adapterOutput.errorMessage ??
          "Reviewer CLI subprocess exit could not be confirmed after termination.",
      );
      preserveBlockedLock = true;
      status = "blocked";
      failureCode = "exit_unconfirmed";
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer subprocess exit could not be confirmed.",
        runtimeSecrets,
      );
      orchestratorDecision = "Blocked: reviewer subprocess exit could not be confirmed.";
      return await finalizeReport();
    }

    // 11. Programmatic read-only verification: diff before vs after reviewer with allowedPaths=[].
    const afterReviewSnap = await captureWorkspaceSnapshot(reviewFixture.rootDir);
    const readOnlyDiff = computeWorkspaceDiff(beforeReviewSnap, afterReviewSnap, [], runtimeSecrets);
    const readOnlyIntact =
      readOnlyDiff.summary.changedFiles.length === 0 &&
      readOnlyDiff.summary.symlinkViolations.length === 0;
    readOnlyCheck = {
      enforced: true,
      readOnlyIntact,
      changedFiles: [...readOnlyDiff.summary.changedFiles],
      addedFiles: [...readOnlyDiff.summary.addedFiles],
      modifiedFiles: [...readOnlyDiff.summary.modifiedFiles],
      deletedFiles: [...readOnlyDiff.summary.deletedFiles],
      symlinkViolations: [...readOnlyDiff.summary.symlinkViolations],
    };

    // 12. Optional hook & candidate freshness verification before finalizing verdict.
    if (testHooks?.beforeReviewFinalize !== undefined) {
      await testHooks.beforeReviewFinalize({
        reviewId,
        developerDiffAbsPath: developerInput.developerDiffAbsPath,
        developerReportAbsPath: developerInput.resolvedReportAbsPath,
        developerRunDir:
          developerInput.resolvedReportAbsPath !== null
            ? path.dirname(developerInput.resolvedReportAbsPath)
            : null,
      });
    }

    let latestDiffText = initialDiffText;
    let latestDiffMissing = false;
    if (developerInput.developerDiffAbsPath !== null) {
      try {
        latestDiffText = await readFile(developerInput.developerDiffAbsPath, "utf8");
      } catch {
        latestDiffMissing = true;
        latestDiffText = "<missing-after-review>";
      }
    } else {
      latestDiffMissing = true;
      latestDiffText = "<missing-after-review>";
    }
    if (!latestDiffMissing && testHooks?.readCurrentDiffText !== undefined) {
      const hookDiffText = await testHooks.readCurrentDiffText();
      if (hookDiffText !== latestDiffText) {
        latestDiffText = hookDiffText;
      }
    }
    let latestRequirement = effectiveRequirement;
    let latestCriteria = effectiveCriteria;
    if (options.designReportPath !== undefined && options.designReportPath.trim().length > 0) {
      try {
        const latestDesign = await readDesignReport(
          options.designReportPath.trim(),
          evidenceBaseDir,
        );
        if (
          latestDesign.status === "passed" &&
          latestDesign.designReadiness === "ready" &&
          latestDesign.design !== null &&
          latestDesign.design.status === "ready" &&
          latestDesign.design.openQuestions.length === 0
        ) {
          latestRequirement = latestDesign.design.requirementSummary;
          latestCriteria = latestDesign.design.acceptanceCriteria;
        } else {
          latestRequirement = "<design-unready-after-review>";
        }
      } catch {
        latestRequirement = "<design-missing-after-review>";
      }
    }
    const latestCandidateDigest = computeCandidateDigest({
      developerRunId: developerReport.runId,
      allowedPaths: reviewFixture.allowedPaths,
      diffText: latestDiffText,
      workspaceSnapshot: beforeReviewSnap,
      requirementSummary: latestRequirement,
      acceptanceCriteria: latestCriteria,
    });
    const midReviewFreshness = validateReviewFreshness(
      { candidateDigest, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION },
      latestCandidateDigest,
    );
    const candidateChanged = !midReviewFreshness.fresh;

    // Parse structured review output (if any) for recording in report.
    if (adapterOutput.textResponseSucceeded && adapterOutput.textResponse !== null) {
      reviewOutput = parseStructuredReviewOutput(adapterOutput.textResponse);
    }

    // 13. Orchestrator final decision precedence (model output NEVER overrides orchestrator).
    if (adapterOutput.outcome === "identity_mismatch") {
      status = "blocked";
      failureCode = "executable_identity_changed";
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer CLI executable identity changed after preflight.",
        runtimeSecrets,
      );
      orchestratorDecision = "Blocked: reviewer CLI executable identity mismatch.";
      return await finalizeReport();
    }

    if (adapterOutput.outcome === "cancelled") {
      status = "cancelled";
      failureCode = "cancelled";
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer execution was cancelled.",
        runtimeSecrets,
      );
      orchestratorDecision = "Cancelled: reviewer execution aborted via AbortSignal.";
      return await finalizeReport();
    }

    if (adapterOutput.outcome === "timed_out") {
      status = "timed_out";
      failureCode = "timed_out";
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer execution timed out.",
        runtimeSecrets,
      );
      orchestratorDecision = "Timed out: reviewer process exceeded policy timeout and was reaped.";
      return await finalizeReport();
    }

    // Read-only violation ALWAYS blocks before accepting any reviewer output.
    if (!readOnlyIntact) {
      const violations = [
        ...readOnlyDiff.summary.changedFiles,
        ...readOnlyDiff.summary.symlinkViolations,
      ];
      status = "blocked";
      failureCode = "reviewer_workspace_modified";
      sanitizedError = redactText(
        `Read-only reviewer illegally modified review workspace (${violations.join(", ")}).`,
        runtimeSecrets,
      );
      orchestratorDecision = "Blocked: read-only reviewer modified workspace files or symlinks.";
      return await finalizeReport();
    }

    // Candidate patch missing during review invalidates evidence immediately.
    if (latestDiffMissing) {
      programmaticVerificationPassed = false;
      status = "failed";
      failureCode = "candidate_evidence_mismatch";
      sanitizedError =
        "Candidate patch (workspace.diff) became missing or unreadable during independent review; refusing to pass or grant delivery eligibility.";
      orchestratorDecision =
        "Failed (NOT delivery-eligible): candidate patch disappeared during review; delivery eligibility denied.";
      return await finalizeReport();
    }

    // Candidate change during review invalidates the review immediately.
    if (candidateChanged) {
      status = "blocked";
      failureCode = "stale_review_candidate_changed";
      sanitizedError =
        "Candidate diff/content changed during independent review; review result is stale and cannot be reused.";
      orchestratorDecision = "Blocked: candidate changed during review; re-verification and fresh review required.";
      return await finalizeReport();
    }

    if (adapterOutput.outcome === "spawn_error") {
      status = "failed";
      failureCode = "spawn_error";
      sanitizedError = redactText(adapterOutput.errorMessage ?? "Failed to spawn reviewer CLI.", runtimeSecrets);
      orchestratorDecision = "Failed: reviewer CLI could not be spawned.";
      return await finalizeReport();
    }

    if (adapterOutput.outcome === "permission_denied") {
      status = "failed";
      failureCode = "permission_denied";
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer CLI reported permission denials.",
        runtimeSecrets,
      );
      orchestratorDecision = "Failed: reviewer CLI encountered permission denial.";
      return await finalizeReport();
    }

    if (adapterOutput.outcome === "corrupted_output") {
      status = "failed";
      failureCode = "corrupted_output";
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer CLI returned corrupted JSONL output.",
        runtimeSecrets,
      );
      orchestratorDecision = "Failed: reviewer CLI stdout was corrupted.";
      return await finalizeReport();
    }

    if (adapterOutput.outcome === "failed") {
      status = "failed";
      failureCode = resolveAdapterFailedFailureCode(adapterOutput);
      sanitizedError = redactText(
        adapterOutput.errorMessage ?? "Reviewer CLI exited unsuccessfully.",
        runtimeSecrets,
      );
      orchestratorDecision = "Failed: reviewer CLI did not complete cleanly.";
      return await finalizeReport();
    }

    const reviewerModelIdentity = evaluateRoleModelIdentityPolicy({
      role: "reviewer",
      adapterSource: adapter.source,
      profile: reviewerProfile,
      model: reviewerModel,
    });
    if (!reviewerModelIdentity.ok && reviewerModelIdentity.failureCode === "model_mismatch") {
      status = "failed";
      failureCode = "model_mismatch";
      sanitizedError = redactText(reviewerModelIdentity.reason, runtimeSecrets);
      orchestratorDecision = "Failed: reviewer model routing drift/alias mismatch detected.";
      return await finalizeReport();
    }

    if (reviewOutput === null) {
      status = "failed";
      failureCode = "invalid_review_output";
      sanitizedError =
        "Reviewer did not return a valid structured JSON review report (empty text, malformed JSON, missing required fields/criteriaResults, duplicate criterion IDs, or plain-text approval is rejected).";
      orchestratorDecision = "Failed: reviewer output failed strict structured review schema validation.";
      return await finalizeReport();
    }

    // Mandatory 1-to-1 item-by-item acceptance criteria coverage check (P1-2).
    const criteriaCoverage = validateCriteriaCoverage(effectiveCriteria, reviewOutput.criteriaResults);
    if (!criteriaCoverage.ok) {
      status = "failed";
      failureCode = "invalid_review_output";
      sanitizedError = redactText(criteriaCoverage.reason, runtimeSecrets);
      orchestratorDecision =
        "Failed: reviewer criteriaResults did not strictly match frozen numbered acceptance criteria.";
      return await finalizeReport();
    }

    // Evaluate cross-model independence strictly.
    const prelimReviewer = buildReviewerParticipant(Math.max(0, Date.now() - startMs));
    const independence = evaluateCrossModelIndependence(
      developerParticipant,
      prelimReviewer,
      independencePolicy,
    );
    if (!independence.passed) {
      status = "blocked";
      failureCode = independence.failureCode ?? "cross_model_unverified";
      sanitizedError = redactText(independence.reason, runtimeSecrets);
      orchestratorDecision = `Blocked: cross-model independence requirement not satisfied (${String(failureCode)}).`;
      return await finalizeReport();
    }

    // Enforce reviewer's own strictModelVerification policy (independent_session NEVER overrides it).
    if (!reviewerModelIdentity.ok) {
      status = reviewerModelIdentity.status;
      failureCode = reviewerModelIdentity.failureCode;
      sanitizedError = redactText(reviewerModelIdentity.reason, runtimeSecrets);
      orchestratorDecision = `Blocked: reviewer strict model identity policy not satisfied (${reviewerModelIdentity.failureCode}).`;
      return await finalizeReport();
    }

    // Programmatic verification & upstream developer block/failure inheritance (P1-1).
    const initialUpstreamCheck = evaluateUpstreamDeveloperStatus(developerReport);
    if (!initialUpstreamCheck.ok) {
      if (initialUpstreamCheck.failureCode === "programmatic_verification_failed") {
        programmaticVerificationPassed = false;
      }
      status = initialUpstreamCheck.status;
      failureCode = initialUpstreamCheck.failureCode;
      sanitizedError = redactText(
        `${initialUpstreamCheck.reason} (reviewer verdict "${reviewOutput.verdict}" is diagnostic only).`,
        runtimeSecrets,
      );
      orchestratorDecision =
        initialUpstreamCheck.status === "blocked"
          ? `Blocked (diagnostic review only; NOT delivery-eligible): inherited upstream developer block (${developerReport.status}/${developerReport.failureCode ?? "unknown"}); reviewer verdict "${reviewOutput.verdict}" does not grant delivery eligibility.`
          : `Failed (diagnostic review only; NOT delivery-eligible): ${initialUpstreamCheck.failureCode} (reviewer verdict "${reviewOutput.verdict}" overridden by orchestrator).`;
      return await finalizeReport();
    }

    const hasBlockingSeverity = reviewOutput.findings.some(
      (finding) => finding.severity === "critical" || finding.severity === "high",
    );
    const hasFailedCriterion = reviewOutput.criteriaResults.some(
      (item) => item.status === "fail",
    );
    const unverifiedCriteria = reviewOutput.criteriaResults.filter(
      (item) => item.status === "unverified",
    );
    if (reviewOutput.verdict !== "approve" || hasBlockingSeverity || hasFailedCriterion) {
      status = "failed";
      failureCode = "review_changes_requested";
      sanitizedError = redactText(
        hasBlockingSeverity && reviewOutput.verdict === "approve"
          ? "Reviewer reported critical/high severity findings; orchestrator overrides inconsistent approve verdict to review_changes_requested."
          : hasFailedCriterion && reviewOutput.verdict === "approve"
            ? "Reviewer marked one or more numbered acceptance criteria as failed; orchestrator overrides inconsistent approve verdict to review_changes_requested."
            : `Independent reviewer returned verdict "${reviewOutput.verdict}": ${reviewOutput.summary}`,
        runtimeSecrets,
      );
      orchestratorDecision = `Failed: independent review did not approve candidate (verdict=${reviewOutput.verdict}, findings=${String(reviewOutput.findings.length)}).`;
      return await finalizeReport();
    }

    if (unverifiedCriteria.length > 0) {
      const unverifiedIds = unverifiedCriteria.map((item) => item.criterionId).join(", ");
      status = "failed";
      failureCode = "review_criteria_unverified";
      sanitizedError = redactText(
        `Reviewer left numbered acceptance criteria unverified (${unverifiedIds}); cannot pass until every criterion is verified as pass.`,
        runtimeSecrets,
      );
      orchestratorDecision = `Failed: unverified numbered acceptance criteria (${unverifiedIds}); orchestrator rejected approval.`;
      return await finalizeReport();
    }

    // 13b. Final pre-approval re-verification (P2):
    // Before granting passed & deliveryEligible=true, re-verify persisted upstream developer status,
    // candidate patch, and all required verifier evidence files read-only (no model re-call, no evidence mutation).
    if (developerInput.resolvedReportAbsPath === null) {
      return await failCandidateEvidence(
        "Final pre-approval re-verification failed: persisted developer report path is unavailable.",
      );
    }
    let reloadedDevInput: ResolvedDeveloperInput;
    try {
      reloadedDevInput = await resolveDeveloperReportInput(
        {
          developerReportPath: developerInput.resolvedReportAbsPath,
        },
        evidenceBaseDir,
      );
    } catch (reloadErr: unknown) {
      const msg = reloadErr instanceof Error ? reloadErr.message : String(reloadErr);
      return await failCandidateEvidence(
        `Final pre-approval re-verification failed: persisted developer report became missing, corrupted, or invalid during review (${msg}).`,
      );
    }
    const latestDevReport = reloadedDevInput.report;
    const latestPersistedDiff = reloadedDevInput.diffText;
    currentDeveloperReport = latestDevReport;

    const finalUpstreamCheck = evaluateUpstreamDeveloperStatus(latestDevReport);
    if (!finalUpstreamCheck.ok) {
      if (finalUpstreamCheck.failureCode === "programmatic_verification_failed") {
        programmaticVerificationPassed = false;
      }
      status = finalUpstreamCheck.status;
      failureCode = finalUpstreamCheck.failureCode;
      sanitizedError = redactText(
        `Final pre-approval re-verification detected upstream status change during review: ${finalUpstreamCheck.reason} (reviewer verdict "${reviewOutput.verdict}" is diagnostic only).`,
        runtimeSecrets,
      );
      orchestratorDecision =
        finalUpstreamCheck.status === "blocked"
          ? `Blocked (diagnostic review only; NOT delivery-eligible): final pre-approval re-verification inherited upstream developer block (${latestDevReport.status}/${latestDevReport.failureCode ?? "unknown"}).`
          : `Failed (diagnostic review only; NOT delivery-eligible): final pre-approval re-verification detected upstream failure (${latestDevReport.status}/${latestDevReport.failureCode ?? "unknown"}).`;
      return await finalizeReport();
    }

    const finalEvidenceCheck = await verifyDeveloperCandidateEvidence({
      report: latestDevReport,
      diffText: latestPersistedDiff,
      evidenceError: reloadedDevInput.evidenceError,
      resolvedReportAbsPath: reloadedDevInput.resolvedReportAbsPath,
      evidenceBaseDir,
      requireRequiredVerifierEvidence: true,
      verifySnapshotSha256: replayedSnapshotSha256,
    });
    if (!finalEvidenceCheck.ok) {
      return await failCandidateEvidence(
        `Final pre-approval re-verification failed: ${finalEvidenceCheck.reason}`,
      );
    }

    const finalDigest = computeCandidateDigest({
      developerRunId: latestDevReport.runId,
      allowedPaths: reviewFixture.allowedPaths,
      diffText: latestPersistedDiff,
      workspaceSnapshot: beforeReviewSnap,
      requirementSummary: latestRequirement,
      acceptanceCriteria: latestCriteria,
    });
    const finalFreshness = validateReviewFreshness(
      { candidateDigest, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION },
      finalDigest,
    );
    if (!finalFreshness.fresh) {
      status = "blocked";
      failureCode = "stale_review_candidate_changed";
      sanitizedError =
        "Final pre-approval re-verification detected candidate patch or requirement digest drift during review; refusing to grant delivery eligibility.";
      orchestratorDecision =
        "Blocked (NOT delivery-eligible): candidate digest drifted before final approval.";
      return await finalizeReport();
    }

    const latestDevParticipant = buildDeveloperParticipantSummary(latestDevReport);
    const finalIndependence = evaluateCrossModelIndependence(
      latestDevParticipant,
      prelimReviewer,
      independencePolicy,
    );
    if (!finalIndependence.passed) {
      status = "blocked";
      failureCode = finalIndependence.failureCode ?? "cross_model_unverified";
      sanitizedError = redactText(
        `Final pre-approval re-verification detected independence regression during review: ${finalIndependence.reason}`,
        runtimeSecrets,
      );
      orchestratorDecision = `Blocked (NOT delivery-eligible): final pre-approval independence check failed (${String(failureCode)}).`;
      return await finalizeReport();
    }

    if (canonicalJsonStringify(latestDevReport) !== canonicalJsonStringify(developerReport)) {
      status = "blocked";
      failureCode = "stale_review_candidate_changed";
      sanitizedError =
        "Final pre-approval re-verification detected that persisted developer report changed during independent review; refusing to grant delivery eligibility.";
      orchestratorDecision =
        "Blocked (NOT delivery-eligible): upstream developer report mutated during review.";
      return await finalizeReport();
    }

    status = "passed";
    failureCode = null;
    sanitizedError = null;
    orchestratorDecision =
      "Passed: programmatic verification passed, read-only check intact, independence policy satisfied, all numbered acceptance criteria passed, final pre-approval evidence re-verification passed, and independent reviewer approved with no critical/high findings.";
    return await finalizeReport();
  } catch (err: unknown) {
    const safeErr = sanitizeThrownError(err, runtimeSecrets);
    status = "failed";
    failureCode = "verifier_error";
    sanitizedError = safeErr.message;
    orchestratorDecision = "Failed: unexpected orchestrator error during independent review.";
    return await finalizeReport();
  } finally {
    if (workspaceRootToClean !== null) {
      await cleanupDisposableFixture(workspaceRootToClean).catch(() => undefined);
    }
    if (isolatedConfigDir !== null) {
      await rm(isolatedConfigDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!preserveBlockedLock) {
      if (reviewerExecution === null || reviewerExecution.pid === null || !isProcessGroupAlive(reviewerExecution.pid)) {
        await releaseWriterLock(evidenceBaseDir, lockLease).catch(() => undefined);
      }
    }
  }
}

export interface ReviewReusabilityOptions {
  readonly evidenceBaseDir?: string;
  readonly developerReportPath?: string;
  readonly developerReport?: RunReport;
  readonly developerDiffText?: string;
  readonly workspaceSnapshot?: WorkspaceSnapshot;
  readonly designReportPath?: string;
  readonly designReport?: DesignReport;
  readonly frozenRequirement?: FrozenRequirementInput;
}

export interface ReviewReusabilityStatus {
  readonly historicalStatus: RunStatus;
  readonly fresh: boolean;
  readonly reusable: boolean;
  readonly expectedDigest: string;
  readonly currentDigest: string | null;
  readonly failureCode: FailureCode | null;
  readonly reason: string;
}

export async function evaluateCrossReviewFreshness(
  reviewReport: CrossReviewReport,
  options: ReviewReusabilityOptions = {},
): Promise<ReviewReusabilityStatus> {
  const evidenceBaseDir = path.resolve(options.evidenceBaseDir ?? resolveDefaultEvidenceBaseDir());

  const rejectResult = (
    failureCode: FailureCode,
    reason: string,
    opts?: { readonly fresh?: boolean; readonly currentDigest?: string | null },
  ): ReviewReusabilityStatus => ({
    historicalStatus: reviewReport.status,
    fresh: opts?.fresh ?? false,
    reusable: false,
    expectedDigest: reviewReport.candidateDigest,
    currentDigest: opts?.currentDigest ?? null,
    failureCode,
    reason,
  });

  const staleResult = (reason: string, currentDigest: string | null = null): ReviewReusabilityStatus =>
    rejectResult("stale_review_candidate_changed", reason, { fresh: false, currentDigest });

  // 0. Validate review report schema, current digest version (P2-2), and frozen criteria completeness (P1-2).
  if (!isCrossReviewReport(reviewReport)) {
    return rejectResult(
      "invalid_review_output",
      "Review report failed strict CrossReviewReport schema validation and cannot be reused.",
    );
  }
  if (reviewReport.candidateDigestVersion !== CURRENT_CANDIDATE_DIGEST_VERSION) {
    return staleResult(
      `Review report uses legacy or missing candidateDigestVersion (${String(reviewReport.candidateDigestVersion ?? "none")}); historical digest format cannot be treated as a valid ${CURRENT_CANDIDATE_DIGEST_VERSION} digest or reused as approval.`,
    );
  }
  if (
    reviewReport.frozenRequirementSummary === undefined ||
    reviewReport.frozenRequirementSummary.trim().length === 0 ||
    reviewReport.frozenAcceptanceCriteria === undefined ||
    reviewReport.frozenAcceptanceCriteria.length === 0
  ) {
    return rejectResult(
      "candidate_evidence_mismatch",
      "Review report is missing frozenRequirementSummary or frozenAcceptanceCriteria; historical/incomplete reports remain readable, but cannot be reused as an approval.",
    );
  }

  // 1. Resolve current developer report and diff text (read-only; never mutates or regenerates evidence).
  let resolvedDevInput: ResolvedDeveloperInput;
  try {
    const devRef =
      options.developerReportPath ??
      reviewReport.evidence.developerReportPath ??
      reviewReport.developerRunId;
    resolvedDevInput = await resolveDeveloperReportInput(
      {
        ...(options.developerReport !== undefined
          ? { developerReport: options.developerReport }
          : { developerReportPath: devRef }),
        ...(options.developerDiffText !== undefined
          ? { developerDiffText: options.developerDiffText }
          : {}),
      },
      evidenceBaseDir,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return rejectResult(
      "candidate_evidence_mismatch",
      `Failed to load current developer candidate for freshness check: ${redactText(msg)}`,
    );
  }
  const devReport = resolvedDevInput.report;
  const currentDiffText = resolvedDevInput.diffText;

  // 1b. Reuse shared persisted evidence verification (report schema, candidateArtifact, patch SHA-256, per-case verifier files).
  const persistedEvidenceCheck = await verifyDeveloperCandidateEvidence({
    report: devReport,
    diffText: currentDiffText,
    evidenceError: resolvedDevInput.evidenceError,
    resolvedReportAbsPath: resolvedDevInput.resolvedReportAbsPath,
    evidenceBaseDir,
    requireRequiredVerifierEvidence: true,
    diffMismatchFailureCode: "stale_review_candidate_changed",
  });
  if (!persistedEvidenceCheck.ok) {
    if (persistedEvidenceCheck.failureCode === "stale_review_candidate_changed") {
      return staleResult(persistedEvidenceCheck.reason);
    }
    return rejectResult(
      persistedEvidenceCheck.failureCode,
      `Required developer test/candidate evidence failed consistency check: ${persistedEvidenceCheck.reason}`,
    );
  }
  const devArtifact = devReport.candidateArtifact!;

  // 2. Always replay persisted candidate patch onto clean fixture to derive trusted candidate snapshot
  //    (in-memory workspaceSnapshot parameter cannot bypass clean replay or snapshot digest binding).
  let tempFixtureDir: string | null = null;
  let currentSnapshot: WorkspaceSnapshot;
  let allowedPaths: readonly string[] = devReport.changes?.allowedPaths ?? ["src/tags.mjs"];
  let defaultFixtureRequirement: string | undefined;

  try {
    const fixture = await createDisposableFixture();
    tempFixtureDir = fixture.rootDir;
    allowedPaths = fixture.allowedPaths;
    defaultFixtureRequirement = fixture.taskDescription;

    const replay = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: fixture.rootDir,
      patchText: currentDiffText,
      trustedAllowedPaths: fixture.allowedPaths,
    });
    if (!replay.ok) {
      return staleResult(
        `Current candidate patch failed clean-workspace replay during freshness check: ${redactText(replay.reason)}`,
      );
    }
    const replayedSnapshot = await captureWorkspaceSnapshot(fixture.rootDir);
    const replayedSnapshotSha256 = computeWorkspaceSnapshotDigest(replayedSnapshot);
    if (replayedSnapshotSha256 !== devArtifact.candidateSnapshotSha256) {
      return rejectResult(
        "candidate_evidence_mismatch",
        "Current candidate workspace snapshot SHA-256 does not match developerReport.candidateArtifact.candidateSnapshotSha256; historical conclusion cannot be reused.",
      );
    }
    if (options.workspaceSnapshot !== undefined) {
      const suppliedSnapshotSha256 = computeWorkspaceSnapshotDigest(options.workspaceSnapshot);
      if (suppliedSnapshotSha256 !== replayedSnapshotSha256) {
        return rejectResult(
          "candidate_evidence_mismatch",
          "Supplied in-memory workspaceSnapshot does not match clean-replayed candidate workspace snapshot; in-memory input cannot bypass persisted candidate verification.",
        );
      }
    }
    currentSnapshot = replayedSnapshot;

    // 3. Resolve current frozen requirement & acceptance criteria.
    let currentRequirement = reviewReport.frozenRequirementSummary ?? defaultFixtureRequirement;
    let currentCriteria = reviewReport.frozenAcceptanceCriteria;

    if (options.frozenRequirement !== undefined) {
      const criteriaCheck = validateFrozenCriteriaList(options.frozenRequirement.acceptanceCriteria);
      if (options.frozenRequirement.requirementSummary.trim().length === 0 || !criteriaCheck.ok) {
        return staleResult("Current frozen requirement or acceptance criteria are invalid; previous review cannot be reused.");
      }
      currentRequirement = options.frozenRequirement.requirementSummary;
      currentCriteria = options.frozenRequirement.acceptanceCriteria;
    } else if (options.designReport !== undefined) {
      const d = options.designReport;
      if (
        d.status !== "passed" ||
        d.designReadiness !== "ready" ||
        d.design === null ||
        d.design.status !== "ready" ||
        d.design.openQuestions.length > 0 ||
        !validateFrozenCriteriaList(d.design.acceptanceCriteria).ok
      ) {
        return staleResult(`Current design report "${d.designId}" is not ready; previous review cannot be reused.`);
      }
      currentRequirement = d.design.requirementSummary;
      currentCriteria = d.design.acceptanceCriteria;
    } else if (
      (options.designReportPath !== undefined && options.designReportPath.trim().length > 0) ||
      (reviewReport.frozenDesignId !== undefined && reviewReport.frozenDesignId !== null)
    ) {
      const designRef =
        options.designReportPath !== undefined && options.designReportPath.trim().length > 0
          ? options.designReportPath.trim()
          : reviewReport.frozenDesignId!;
      let loadedDesign: DesignReport;
      try {
        loadedDesign = await readDesignReport(designRef, evidenceBaseDir);
      } catch {
        return staleResult(`Referenced frozen design report "${designRef}" is missing or invalid; previous review cannot be reused.`);
      }
      if (
        loadedDesign.status !== "passed" ||
        loadedDesign.designReadiness !== "ready" ||
        loadedDesign.design === null ||
        loadedDesign.design.status !== "ready" ||
        loadedDesign.design.openQuestions.length > 0 ||
        !validateFrozenCriteriaList(loadedDesign.design.acceptanceCriteria).ok
      ) {
        return staleResult(`Referenced frozen design report "${loadedDesign.designId}" is no longer ready; previous review cannot be reused.`);
      }
      currentRequirement = loadedDesign.design.requirementSummary;
      currentCriteria = loadedDesign.design.acceptanceCriteria;
    }

    const currentDigest = computeCandidateDigest({
      developerRunId: devReport.runId,
      allowedPaths,
      diffText: currentDiffText,
      workspaceSnapshot: currentSnapshot,
      ...(currentRequirement !== undefined ? { requirementSummary: currentRequirement } : {}),
      acceptanceCriteria: currentCriteria,
    });
    const freshness = validateReviewFreshness(reviewReport, currentDigest);
    if (!freshness.fresh) {
      return staleResult(
        "Candidate code, patch, frozen requirement, or acceptance criteria changed after review; historical result is preserved, but review conclusion is stale and cannot be reused.",
        currentDigest,
      );
    }

    // 4. Enforce upstream developer passing status & delivery eligibility (P1-1).
    const upstreamStatusCheck = evaluateUpstreamDeveloperStatus(devReport);
    if (!upstreamStatusCheck.ok) {
      return rejectResult(upstreamStatusCheck.failureCode, upstreamStatusCheck.reason, {
        fresh: true,
        currentDigest,
      });
    }
    if (
      reviewReport.status !== "passed" ||
      reviewReport.deliveryEligible !== true ||
      reviewReport.developerStatus !== "passed" ||
      reviewReport.developerFailureCode !== null
    ) {
      return rejectResult(
        reviewReport.failureCode ??
          (reviewReport.developerStatus === "blocked"
            ? "upstream_developer_blocked"
            : "upstream_developer_not_passed"),
        `Review digest matches current candidate, but historical status was "${reviewReport.status}" (deliveryEligible=${String(reviewReport.deliveryEligible ?? false)}) and cannot be reused as a deliverable approval.`,
        { fresh: true, currentDigest },
      );
    }

    // 5. Enforce complete 1-to-1 numbered acceptance criteria coverage & pass consistency on reuse (P1-2).
    if (reviewReport.review === null) {
      return rejectResult(
        "invalid_review_output",
        "Review report lacks structured review output and cannot be reused.",
        { fresh: true, currentDigest },
      );
    }
    const reuseCoverage = validateCriteriaCoverage(
      currentCriteria,
      reviewReport.review.criteriaResults,
    );
    if (!reuseCoverage.ok) {
      return rejectResult(
        "invalid_review_output",
        `Review report criteriaResults failed reuse consistency check: ${reuseCoverage.reason}`,
        { fresh: false, currentDigest },
      );
    }
    if (
      reviewReport.review.verdict !== "approve" ||
      reviewReport.review.findings.some(
        (finding) => finding.severity === "critical" || finding.severity === "high",
      ) ||
      !reviewReport.review.criteriaResults.every((item) => item.status === "pass")
    ) {
      return rejectResult(
        "review_changes_requested",
        "Review report does not have unanimous passing criteria and clean approve verdict; cannot be reused.",
        { fresh: true, currentDigest },
      );
    }

    return {
      historicalStatus: "passed",
      fresh: true,
      reusable: true,
      expectedDigest: reviewReport.candidateDigest,
      currentDigest,
      failureCode: null,
      reason:
        "Candidate code, patch, persisted verifier test evidence, upstream developer status, frozen requirement, and all numbered acceptance criteria match the reviewed v2-canonical-json digest; passing review conclusion is fresh and reusable.",
    };
  } finally {
    if (tempFixtureDir !== null) {
      await cleanupDisposableFixture(tempFixtureDir).catch(() => undefined);
    }
  }
}

export async function readCrossReviewReport(
  reportRef: string,
  evidenceBaseDir: string = resolveDefaultEvidenceBaseDir(),
): Promise<CrossReviewReport> {
  const absPath = resolveReviewOrRunReportAbsPath(reportRef, evidenceBaseDir, "review-");
  const raw = await readFile(absPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Review report is not valid JSON: ${redactText(reportRef)}`);
  }
  if (!isCrossReviewReport(parsed)) {
    throw new Error(`File is not a valid SoloForge v01-c.1 CrossReviewReport: ${redactText(reportRef)}`);
  }
  return sanitizeCrossReviewReport(parsed);
}

export async function listReviewIds(evidenceBaseDir: string): Promise<readonly string[]> {
  let entries: string[];
  try {
    entries = await readdir(evidenceBaseDir);
  } catch {
    return [];
  }
  return entries
    .filter(
      (name) =>
        name.startsWith("review-") &&
        !name.startsWith("review-v02b-") &&
        !name.startsWith("review-v02c-") &&
        SAFE_RUN_ID_PATTERN.test(name),
    )
    .sort();
}
