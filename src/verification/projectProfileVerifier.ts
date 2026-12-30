import { hasPassingProjectTests, readProjectTestResults, type ProjectTestResults } from "./projectTestResults.js";
import type { TestScope, TestScopeReview } from "./testScope.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  extractPatchTouchedPaths,
  isFrozenBaselineSha,
  runSafeGit,
} from "../delivery/gitPrimitives.js";
import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "../workspace/pathPolicy.js";
import { executeProcess } from "../adapters/processExecutor.js";
import { redactText, redactUnknown, resolveEvidencePath } from "../security/redaction.js";
import type { CandidateRecord } from "../storage/stateTypes.js";
import {
  isNumberedAcceptanceCriterion, isRecord, type FailureCode, type NumberedAcceptanceCriterion,
  type RunStatus,
} from "../types.js";
import {
  deriveV02BMinimalFailureHandoff, parseVerificationCaseResult,
  validateV02BCasesAgainstPlan,
  validateV02BSealedTestPlanContent,
} from "../orchestration/sealedPlan/contracts.js";
import type {
  V02BMinimalFailureHandoff,
  V02BSealedTestPlan,
  V02BTestPlanExpectedCase,
  V02BVerificationCaseResult,
  V02BVerificationReport,
} from "./planVerifier.js";
import { inspectV02CHardChecks } from "../orchestration/fourRole/policies.js";
import type { V02CHardCheckResult } from "../orchestration/fourRole/types.js";
import type { ProjectRecord } from "../workbench/server.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceSnapshotDigest,
} from "../workspace/workspaceDiff.js";

export const V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA = "v05c-profile-verification-evidence.1" as const;
export const V05C_PROJECT_PROFILE_BINDING_SCHEMA = "v05c-project-profile-binding.1" as const;

export const PROFILE_VERIFIER_IGNORE_DIRS: readonly string[] = [
  ".git",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
];

const FORBIDDEN_SHELL_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "env",
  "eval",
]);

const SHELL_META_REGEX = /[|&;$`><()\r\n\0]/;
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const GIT_SHA40_REGEX = /^[0-9a-f]{40}$/;

export interface ProjectProfileTaskBinding {
  readonly schemaVersion: typeof V05C_PROJECT_PROFILE_BINDING_SCHEMA;
  readonly projectId: string;
  readonly projectName: string;
  readonly rootPath: string;
  readonly baselineSha: string;
  readonly allowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly commands: {
    readonly typecheck: string | null;
    readonly build: string | null;
    readonly test: string | null;
  };
  readonly constraints: string | null;
  readonly requiresProfileEvidence: true;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function isNullableStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function parseProjectProfileBinding(
  configSnapshot: Readonly<Record<string, unknown>> | null | undefined,
): ProjectProfileTaskBinding | null {
  const raw = configSnapshot?.["projectProfile"];
  if (!isRecord(raw)) return null;
  if (raw["schemaVersion"] !== V05C_PROJECT_PROFILE_BINDING_SCHEMA) return null;
  if (raw["requiresProfileEvidence"] !== true) return null;
  const projectId = raw["projectId"];
  const projectName = raw["projectName"];
  const rootPath = raw["rootPath"];
  const baselineSha = raw["baselineSha"];
  const allowedPaths = raw["allowedPaths"];
  const forbiddenPaths = raw["forbiddenPaths"];
  const protectedPaths = raw["protectedPaths"];
  const commands = raw["commands"];
  const constraints = raw["constraints"];
  if (
    typeof projectId !== "string" ||
    projectId.trim().length === 0 ||
    typeof projectName !== "string" ||
    projectName.trim().length === 0 ||
    typeof rootPath !== "string" ||
    rootPath.trim().length === 0 ||
    typeof baselineSha !== "string" ||
    !isFrozenBaselineSha(baselineSha) ||
    !isStringArray(allowedPaths) ||
    allowedPaths.length === 0 ||
    !isNullableStringArray(forbiddenPaths) ||
    !isNullableStringArray(protectedPaths) ||
    !isRecord(commands) ||
    (constraints !== null && constraints !== undefined && typeof constraints !== "string")
  ) {
    return null;
  }
  const typecheck = commands["typecheck"];
  const build = commands["build"];
  const test = commands["test"];
  if (
    (typecheck !== null && typeof typecheck !== "string") ||
    (build !== null && typeof build !== "string") ||
    (test !== null && typeof test !== "string")
  ) {
    return null;
  }
  return {
    schemaVersion: V05C_PROJECT_PROFILE_BINDING_SCHEMA,
    projectId,
    projectName,
    rootPath,
    baselineSha,
    allowedPaths: [...allowedPaths],
    forbiddenPaths: [...forbiddenPaths],
    protectedPaths: [...protectedPaths],
    commands: { typecheck, build, test },
    constraints: typeof constraints === "string" ? constraints : null,
    requiresProfileEvidence: true,
  };
}

// The workbench binding describes R1. Later versions are governed by their own decision history.
export function matchesInitialProfileCriteria(
  snapshot: Readonly<Record<string, unknown>>,
  version: number,
  criteria: readonly NumberedAcceptanceCriterion[],
): boolean {
  const binding = snapshot["v03b1"];
  if (version !== 1 || binding === undefined || snapshot["fixtureKind"] !== "project_profile_offline_drill") return true;
  const fixture = isRecord(binding) ? binding["fixture"] : null;
  if (!isRecord(fixture) || fixture["kind"] !== snapshot["fixtureKind"]) return false;
  const bound = fixture["acceptanceCriteria"];
  if (!Array.isArray(bound) || !bound.length || bound.length !== criteria.length ||
      new Set(criteria.map(item => item.id)).size !== criteria.length) return false;
  return bound.every((item, index) => {
    const actual = criteria[index];
    return isNumberedAcceptanceCriterion(item) && actual !== undefined &&
      item.id === actual.id && item.description === actual.description &&
      item.verificationMethod === actual.verificationMethod;
  });
}

export function isProjectProfileTask(
  task: { readonly configSnapshot: Readonly<Record<string, unknown>> } | null | undefined,
): boolean {
  return parseProjectProfileBinding(task?.configSnapshot) !== null;
}

export interface ParsedProfileCommand {
  readonly executable: string;
  readonly args: readonly string[];
}

export type ParseProfileCommandResult =
  | { readonly ok: true; readonly parsed: ParsedProfileCommand }
  | { readonly ok: false; readonly reason: string };

export function parseSafeProfileCommand(rawCommand: string): ParseProfileCommandResult {
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Project profile command cannot be empty." };
  }
  if (trimmed.length > 512) {
    return { ok: false, reason: "Project profile command exceeds maximum length (512)." };
  }
  if (SHELL_META_REGEX.test(trimmed)) {
    return {
      ok: false,
      reason: "Project profile command contains forbidden shell metacharacters; commands must run without a shell.",
    };
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    return { ok: false, reason: "Project profile command has an unclosed quote." };
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: "Project profile command contains no executable token." };
  }

  const executable = tokens[0]!;
  if (executable.includes("..") || executable.startsWith("-")) {
    return { ok: false, reason: `Unsafe profile command executable: ${executable}` };
  }
  const baseName = path.basename(executable).toLowerCase();
  if (FORBIDDEN_SHELL_EXECUTABLES.has(baseName)) {
    return {
      ok: false,
      reason: `Shell interpreter executable '${baseName}' is forbidden in project profile commands.`,
    };
  }
  return {
    ok: true,
    parsed: {
      executable,
      args: tokens.slice(1),
    },
  };
}

export type ProfileCommandSlot = "typecheck" | "build" | "test";
export type ProfileIntegrityStep = ProfileCommandSlot | "independent_cases";

export interface ProfileCommandExecutionRecord {
  readonly testResults?: ProjectTestResults | null;
  readonly slot: ProfileCommandSlot;
  readonly command: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly passed: boolean;
  readonly postCommandMutation: boolean;
  readonly exitConfirmed: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly error: string | null;
}

export interface ProjectProfileVerificationEvidence {
  readonly schemaVersion: typeof V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA;
  readonly projectId: string;
  readonly projectName: string;
  readonly baselineSha: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly verificationPlanVersion: string;
  readonly verifyId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly verifiedCandidateTreeSha: string | null;
  readonly postCommandMutationDetected: boolean;
  readonly mutatingStep: ProfileIntegrityStep | null;
  readonly mutationDetails: readonly string[];
  readonly passed: boolean;
  readonly profileCommands: readonly ProfileCommandExecutionRecord[];
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly telemetry: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
}

export interface ValidateProfileEvidenceExpected {
  readonly commands: ProjectProfileTaskBinding["commands"];
  readonly taskId: string;
  readonly projectId?: string | undefined;
  readonly baselineSha: string;
  readonly requirementVersion: number;
  readonly verificationPlanVersion?: string | undefined;
  readonly verifyId?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly candidateId?: string | undefined;
  readonly candidateDigest?: string | undefined;
  readonly diffSha256?: string | undefined;
  readonly snapshotSha256?: string | undefined;
  readonly expectedPassed: boolean;
  readonly expectedVerifiedCandidateTreeSha?: string | undefined;
}

export type ValidateProfileEvidenceResult =
  | { readonly ok: true; readonly evidence: ProjectProfileVerificationEvidence }
  | { readonly ok: false; readonly failureCode: FailureCode; readonly reason: string };

const commandSlots = ["typecheck", "build", "test"] as const;

function isValidProfileCommandRecord(value: unknown): value is ProfileCommandExecutionRecord {
  if (!isRecord(value)) return false;
  const slot = value["slot"];
  if (slot !== "typecheck" && slot !== "build" && slot !== "test") return false;
  if (
    typeof value["command"] !== "string" ||
    typeof value["executable"] !== "string" ||
    !Array.isArray(value["args"]) ||
    !value["args"].every((arg) => typeof arg === "string") ||
    typeof value["passed"] !== "boolean" ||
    typeof value["postCommandMutation"] !== "boolean" ||
    typeof value["exitConfirmed"] !== "boolean" ||
    (value["exitCode"] !== null && typeof value["exitCode"] !== "number") ||
    (value["signal"] !== null && typeof value["signal"] !== "string") ||
    typeof value["timedOut"] !== "boolean" ||
    typeof value["durationMs"] !== "number" ||
    (value["error"] !== null && typeof value["error"] !== "string")
  ) {
    return false;
  }
  return true;
}

function isValidHardCheckRecord(value: unknown): value is V02CHardCheckResult {
  if (!isRecord(value)) return false;
  return (
    typeof value["id"] === "string" &&
    value["id"].trim().length > 0 &&
    typeof value["passed"] === "boolean" &&
    typeof value["reason"] === "string"
  );
}

export function validateProfileVerificationEvidenceContent(
  parsed: unknown,
  expected: ValidateProfileEvidenceExpected,
): ValidateProfileEvidenceResult {
  const fail = (failureCode: FailureCode, reason: string): ValidateProfileEvidenceResult => ({
    ok: false,
    failureCode,
    reason,
  });
  if (!isRecord(parsed)) {
    return fail("candidate_evidence_mismatch", "Profile verification evidence JSON must be an object.");
  }
  if (parsed["schemaVersion"] !== V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA) {
    return fail(
      "candidate_evidence_mismatch",
      `Profile verification evidence must use schemaVersion ${V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA}.`,
    );
  }
  const projectId = parsed["projectId"];
  const projectName = parsed["projectName"];
  const baselineSha = parsed["baselineSha"];
  const taskId = parsed["taskId"];
  const requirementVersion = parsed["requirementVersion"];
  const verificationPlanVersion = parsed["verificationPlanVersion"];
  const verifyId = parsed["verifyId"];
  const nodeId = parsed["nodeId"];
  const attemptId = parsed["attemptId"];
  const candidateId = parsed["candidateId"];
  const candidateDigest = parsed["candidateDigest"];
  const diffSha256 = parsed["diffSha256"];
  const snapshotSha256 = parsed["snapshotSha256"];
  const verifiedCandidateTreeSha = parsed["verifiedCandidateTreeSha"];
  const postCommandMutationDetected = parsed["postCommandMutationDetected"];
  const mutatingStep = parsed["mutatingStep"];
  const mutationDetails = parsed["mutationDetails"];
  const passed = parsed["passed"];
  const profileCommands = parsed["profileCommands"];
  const hardChecks = parsed["hardChecks"];
  const telemetry = parsed["telemetry"];
  const createdAt = parsed["createdAt"];

  if (
    typeof projectId !== "string" || projectId.trim().length === 0 ||
    typeof projectName !== "string" || projectName.trim().length === 0 ||
    typeof baselineSha !== "string" || !GIT_SHA40_REGEX.test(baselineSha) ||
    typeof taskId !== "string" || taskId.trim().length === 0 ||
    typeof requirementVersion !== "number" || !Number.isInteger(requirementVersion) || requirementVersion < 1 ||
    typeof verificationPlanVersion !== "string" || verificationPlanVersion.trim().length === 0 ||
    typeof verifyId !== "string" || verifyId.trim().length === 0 ||
    typeof nodeId !== "string" || nodeId.trim().length === 0 ||
    typeof attemptId !== "string" || attemptId.trim().length === 0 ||
    typeof candidateId !== "string" || candidateId.trim().length === 0 ||
    typeof candidateDigest !== "string" || !SHA256_REGEX.test(candidateDigest) ||
    typeof diffSha256 !== "string" || !SHA256_REGEX.test(diffSha256) ||
    typeof snapshotSha256 !== "string" || !SHA256_REGEX.test(snapshotSha256) ||
    (verifiedCandidateTreeSha !== null && (typeof verifiedCandidateTreeSha !== "string" || !GIT_SHA40_REGEX.test(verifiedCandidateTreeSha))) ||
    typeof postCommandMutationDetected !== "boolean" ||
    (mutatingStep !== null && mutatingStep !== "typecheck" && mutatingStep !== "build" && mutatingStep !== "test" && mutatingStep !== "independent_cases") ||
    !Array.isArray(mutationDetails) || !mutationDetails.every((item) => typeof item === "string") ||
    typeof passed !== "boolean" ||
    !Array.isArray(profileCommands) || !profileCommands.every((item) => isValidProfileCommandRecord(item)) ||
    !Array.isArray(hardChecks) || !hardChecks.every((item) => isValidHardCheckRecord(item)) ||
    (telemetry !== null && !isRecord(telemetry)) ||
    typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))
  ) {
    return fail("candidate_evidence_mismatch", "Profile verification evidence has missing or malformed fields.");
  }

  if (taskId !== expected.taskId) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence taskId (${taskId}) does not match ${expected.taskId}.`);
  }
  if (expected.projectId !== undefined && projectId !== expected.projectId) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence projectId (${projectId}) does not match ${expected.projectId}.`);
  }
  if (baselineSha !== expected.baselineSha) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence baselineSha (${baselineSha}) does not match frozen baseline ${expected.baselineSha}.`);
  }
  if (requirementVersion !== expected.requirementVersion) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence requirementVersion (${String(requirementVersion)}) does not match v${String(expected.requirementVersion)}.`);
  }
  if (expected.verificationPlanVersion !== undefined && verificationPlanVersion !== expected.verificationPlanVersion) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence planVersion (${verificationPlanVersion}) does not match ${expected.verificationPlanVersion}.`);
  }
  if (expected.verifyId !== undefined && verifyId !== expected.verifyId) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence verifyId (${verifyId}) does not match ${expected.verifyId}.`);
  }
  if (expected.nodeId !== undefined && nodeId !== expected.nodeId) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence nodeId (${nodeId}) does not match ${expected.nodeId}.`);
  }
  if (expected.attemptId !== undefined && attemptId !== expected.attemptId) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence attemptId (${attemptId}) does not match ${expected.attemptId}.`);
  }
  if (expected.candidateId !== undefined && candidateId !== expected.candidateId) {
    return fail("candidate_evidence_mismatch", `Profile verification evidence candidateId (${candidateId}) does not match ${expected.candidateId}.`);
  }
  if (expected.candidateDigest !== undefined && candidateDigest !== expected.candidateDigest) {
    return fail("candidate_evidence_mismatch", "Profile verification evidence candidateDigest does not match the sealed candidate.");
  }
  if (expected.diffSha256 !== undefined && diffSha256 !== expected.diffSha256) {
    return fail("candidate_evidence_mismatch", "Profile verification evidence diffSha256 does not match the sealed candidate diff.");
  }
  if (expected.snapshotSha256 !== undefined && snapshotSha256 !== expected.snapshotSha256) {
    return fail("candidate_evidence_mismatch", "Profile verification evidence snapshotSha256 does not match the sealed candidate snapshot.");
  }
  if (expected.expectedVerifiedCandidateTreeSha !== undefined && verifiedCandidateTreeSha !== expected.expectedVerifiedCandidateTreeSha) {
    return fail(
      "candidate_evidence_mismatch",
      `Profile verification evidence verifiedCandidateTreeSha (${String(verifiedCandidateTreeSha)}) does not match expected tree SHA (${expected.expectedVerifiedCandidateTreeSha}).`,
    );
  }
  if (passed !== expected.expectedPassed) {
    return fail("candidate_evidence_mismatch", "Profile result disagrees with the verification report.");
  }
  if (passed) {
    if (postCommandMutationDetected || mutatingStep !== null || mutationDetails.length > 0) {
      return fail("clean_replay_failed", "Profile verification evidence recorded workspace mutation during verification.");
    }
    if (verifiedCandidateTreeSha === null) {
      return fail("candidate_evidence_mismatch", "Passing profile verification evidence is missing verifiedCandidateTreeSha.");
    }
    const slots = commandSlots.filter((slot) => expected.commands[slot] !== null);
    if (slots.length === 0 || slots.length !== profileCommands.length) {
      return fail("candidate_evidence_mismatch", "Executed commands do not cover the frozen project profile.");
    }
    for (const [index, slot] of slots.entries()) {
      const cmd = profileCommands[index];
      const raw = expected.commands[slot];
      const plan = raw === null ? null : parseSafeProfileCommand(raw);
      if (!plan?.ok || !isValidProfileCommandRecord(cmd) || cmd.slot !== slot ||
          cmd.command !== raw || cmd.executable !== plan.parsed.executable ||
          !stringArraysEqual(cmd.args, plan.parsed.args)) {
        return fail("candidate_evidence_mismatch", "Profile command differs from frozen slot " + slot);
      }
      // Historical reports remain readable, but an exit code alone cannot grant a new approval.
      if (slot === "test" && !hasPassingProjectTests(cmd.testResults, cmd.args)) {
        return fail("programmatic_verification_failed", "Missing or inconsistent project test results. Run verification again.");
      }
      if (!cmd.passed || cmd.postCommandMutation || !cmd.exitConfirmed || cmd.exitCode !== 0 ||
          cmd.timedOut || cmd.error !== null || cmd.signal !== null ||
          !Number.isFinite(cmd.durationMs) || cmd.durationMs < 0) {
        return fail("programmatic_verification_failed", "Invalid successful command outcome for " + slot);
      }
    }
    if (hardChecks.length === 0 || hardChecks.some((hc) => !hc.passed)) {
      return fail("programmatic_verification_failed", "Passing profile verification evidence has missing or failed hard checks.");
    }
  }

  return {
    ok: true,
    evidence: parsed as unknown as ProjectProfileVerificationEvidence,
  };
}

export interface ProjectProfileOfflineRoleProvider {
  readonly design: (ctx: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly rawRequirement: string;
    readonly binding: ProjectProfileTaskBinding;
  }) =>
    | Promise<{
        readonly requirementSummary: string;
        readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
      }>
    | {
        readonly requirementSummary: string;
        readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
      };
  readonly plan: (ctx: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly rawRequirement: string;
    readonly requirementSummary: string;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    readonly binding: ProjectProfileTaskBinding;
    readonly planRevision: number;
    readonly previousPlanVersion: string | null;
  }) =>
    | Promise<{
        readonly scenarios: readonly string[];
        readonly expectedCases: readonly V02BTestPlanExpectedCase[];
        readonly casesScriptSource: string;
        readonly changeReason?: string;
      }>
    | {
        readonly scenarios: readonly string[];
        readonly expectedCases: readonly V02BTestPlanExpectedCase[];
        readonly casesScriptSource: string;
        readonly changeReason?: string;
      };
  readonly develop: (ctx: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round: number;
    readonly rawRequirement: string;
    readonly requirementSummary: string;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    readonly binding: ProjectProfileTaskBinding;
    readonly workspaceDir: string;
    readonly handoff: V02BMinimalFailureHandoff | null;
  }) => Promise<void> | void;
  readonly review: (ctx: {
    readonly taskId: string;
    readonly requirementVersion: number;
    readonly round: number;
    readonly binding: ProjectProfileTaskBinding;
    readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
    readonly candidate: CandidateRecord;
    readonly diffText: string;
    readonly verificationReport: V02BVerificationReport;
    readonly testScope: TestScope | null;
    readonly profileEvidence: ProjectProfileVerificationEvidence;
    readonly hardChecks: readonly V02CHardCheckResult[];
  }) => Promise<ProjectProfileReview> | ProjectProfileReview;
}

export interface ProjectProfileReview {
  readonly testScopeReview?: TestScopeReview;
  readonly disposition: "approve" | "implementation_defect" | "insufficient_evidence";
  readonly criteriaResults?: readonly {
    readonly id: string;
    readonly status: "pass" | "fail" | "insufficient_evidence";
    readonly evidence: string;
  }[];
  readonly summary?: string;
  readonly suggestedCommitMessage?: string;
}

export interface ProjectProfileRunInput {
  readonly binding: ProjectProfileTaskBinding;
  readonly roleProvider: ProjectProfileOfflineRoleProvider;
  readonly workbenchBinding?: Readonly<Record<string, unknown>>;
  readonly commandTimeoutMs?: number;
  readonly casesTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface ProjectProfileVerificationParams {
  readonly project: Pick<
    ProjectRecord,
    "id" | "name" | "path" | "commands" | "allowedPaths" | "forbiddenPaths"
  > & {
    readonly hardLimits: { readonly protectedPaths: readonly string[] };
  };
  readonly baselineSha: string;
  readonly verifyId: string;
  readonly taskId: string;
  readonly requirementVersion: number;
  readonly requirementDigest: string;
  readonly candidate: CandidateRecord;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly evidenceDir: string;
  readonly testPlanRelPath: string;
  readonly testPlanSha256: string;
  readonly expectedPlanVersion: string;
  readonly expectedCriteriaIds: readonly string[];
  readonly sourceMode?: "mock" | "fake_cli" | "real_cli";
  readonly constraints?: string | null;
  readonly tempWorkspaceParent?: string;
  readonly commandTimeoutMs?: number;
  readonly casesTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly onUnconfirmedExit?: (reason: string) => void;
  readonly beforeCommand?: () => void;
}

export interface ProjectProfileVerificationResult {
  readonly report: V02BVerificationReport;
  readonly reportRelPath: string;
  readonly reportAbsPath: string;
  readonly reportSha256: string;
  readonly profileEvidenceRelPath: string;
  readonly profileEvidenceSha256: string;
  readonly verifiedCandidateTreeSha: string | null;
  readonly profileCommands: readonly ProfileCommandExecutionRecord[];
  readonly postCommandMutationDetected: boolean;
  readonly mutatingStep: ProfileIntegrityStep | null;
  readonly mutationDetails: readonly string[];
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly telemetry: Readonly<Record<string, unknown>> | null;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, idx) => item === b[idx]);
}

interface WorkspaceFileIntegrityEntry {
  readonly sha256: string;
  readonly gitMode: "100644" | "100755";
}

interface WorkspaceIntegritySnapshot {
  readonly files: ReadonlyMap<string, WorkspaceFileIntegrityEntry>;
  readonly symlinkPaths: readonly string[];
}

async function captureWorkspaceIntegritySnapshot(
  rootDir: string,
  ignoreDirs: readonly string[],
): Promise<WorkspaceIntegritySnapshot> {
  const ignoreSet = new Set(ignoreDirs);
  const files = new Map<string, WorkspaceFileIntegrityEntry>();
  const symlinkPaths: string[] = [];

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ignoreSet.has(entry.name)) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const st = await lstat(absChild);
      if (st.isSymbolicLink()) {
        symlinkPaths.push(relChild);
        continue;
      }
      if (st.isDirectory()) {
        await walk(absChild, relChild);
      } else if (st.isFile()) {
        const bytes = await readFile(absChild);
        const gitMode: "100644" | "100755" = (st.mode & 0o111) !== 0 ? "100755" : "100644";
        files.set(relChild, {
          sha256: sha256Buffer(bytes),
          gitMode,
        });
      }
    }
  };

  await walk(rootDir, "");
  return { files, symlinkPaths };
}

function diffWorkspaceIntegritySnapshots(
  before: WorkspaceIntegritySnapshot,
  after: WorkspaceIntegritySnapshot,
): readonly string[] {
  const mutations: string[] = [];
  for (const link of after.symlinkPaths) {
    if (!before.symlinkPaths.includes(link)) {
      mutations.push(`symlink_added:${link}`);
    }
  }
  for (const [relPath, beforeEntry] of before.files.entries()) {
    const afterEntry = after.files.get(relPath);
    if (afterEntry === undefined) {
      mutations.push(`file_deleted:${relPath}`);
      continue;
    }
    if (afterEntry.sha256 !== beforeEntry.sha256) {
      mutations.push(`content_modified:${relPath}`);
    }
    if (afterEntry.gitMode !== beforeEntry.gitMode) {
      mutations.push(`mode_changed:${relPath}(${beforeEntry.gitMode}->${afterEntry.gitMode})`);
    }
  }
  for (const relPath of after.files.keys()) {
    if (!before.files.has(relPath)) {
      mutations.push(`file_added:${relPath}`);
    }
  }
  return mutations;
}

async function computeCandidateTreeShaInCleanRepo(
  cleanRepoDir: string,
  baselineSha: string,
  touchedPaths: readonly string[],
  tempIndexPath: string,
  timeoutMs: number,
): Promise<string> {
  const env = { GIT_INDEX_FILE: tempIndexPath };
  const readTreeRes = await runSafeGit(cleanRepoDir, ["read-tree", baselineSha], {
    timeoutMs,
    env,
  });
  if (!readTreeRes.ok) {
    throw new Error(`git read-tree failed: ${redactText(readTreeRes.stderr.trim())}`);
  }
  if (touchedPaths.length > 0) {
    const addRes = await runSafeGit(
      cleanRepoDir,
      ["add", "--all", "--force", "--", ...touchedPaths],
      { timeoutMs, env },
    );
    if (!addRes.ok) {
      throw new Error(`git add failed: ${redactText(addRes.stderr.trim())}`);
    }
  }
  const writeTreeRes = await runSafeGit(cleanRepoDir, ["write-tree"], { timeoutMs, env });
  if (!writeTreeRes.ok) {
    throw new Error(`git write-tree failed: ${redactText(writeTreeRes.stderr.trim())}`);
  }
  const treeSha = writeTreeRes.stdout.trim();
  if (!GIT_SHA40_REGEX.test(treeSha)) {
    throw new Error(`Invalid candidate tree SHA computed: ${treeSha}`);
  }
  return treeSha;
}

// Only script stdout accepts structured measurements. Sealed reports retain the
// original string contract, so later evidence checks never coerce stored data.
function validMeasurementTree(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every(item => validMeasurementTree(item, depth + 1));
  if (isRecord(value)) {
    return Object.entries(value).every(([key, item]) =>
      key !== "__proto__" && validMeasurementTree(item, depth + 1));
  }
  return value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
}

function measurementText(value: unknown): string | null {
  if (typeof value === "string") return redactText(value);
  if ((!isRecord(value) && !Array.isArray(value)) || !Object.keys(value).length || !validMeasurementTree(value)) {
    return null;
  }
  return JSON.stringify(redactUnknown(value));
}

export function parseIndependentCasesOutput(stdout: string): {
  readonly ok: boolean;
  readonly cases: readonly V02BVerificationCaseResult[];
  readonly telemetry: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
} {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, cases: [], telemetry: null, error: "Independent verification script produced empty stdout." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, cases: [], telemetry: null, error: `Independent verification stdout is not valid JSON: ${msg}` };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["cases"])) {
    return { ok: false, cases: [], telemetry: null, error: "Independent verification JSON must contain a cases array." };
  }
  const cases: V02BVerificationCaseResult[] = [];
  for (const raw of parsed["cases"]) {
    if (!isRecord(raw)) {
      return { ok: false, cases: [], telemetry: null, error: "Independent verification case entry must be an object." };
    }
    const expected = measurementText(raw["expected"]);
    const actual = measurementText(raw["actual"]);
    if (expected === null || actual === null) {
      const field = expected === null ? "expected" : "actual";
      return { ok: false, cases: [], telemetry: null,
        error: `Independent verification case ${cases.length + 1}: ${field} must be a string or non-empty JSON object/array within the nesting limit.` };
    }
    const item = parseVerificationCaseResult({ ...raw, expected, actual });
    if (!item) {
      return { ok: false, cases: [], telemetry: null, error: "Independent verification case entry has malformed fields." };
    }
    cases.push({
      ...item,
      name: redactText(item.name),
      minimalRepro: redactText(item.minimalRepro),
      message: item.message === null ? null : redactText(item.message),
    });
  }
  const rawTelemetry = parsed["telemetry"];
  const telemetry = isRecord(rawTelemetry)
    ? (redactUnknown(rawTelemetry) as Readonly<Record<string, unknown>>)
    : null;
  return { ok: true, cases, telemetry, error: null };
}

export async function runProjectProfileVerification(
  params: ProjectProfileVerificationParams,
): Promise<ProjectProfileVerificationResult> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const verifyRelDir = path.posix.join("verify", params.verifyId);
  const verifyAbsDir = resolveEvidencePath(params.evidenceDir, verifyRelDir);
  await mkdir(verifyAbsDir, { recursive: true });

  const reportRelPath = path.posix.join(verifyRelDir, "report.json");
  const stdoutRelPath = path.posix.join(verifyRelDir, "verifier.stdout.log");
  const stderrRelPath = path.posix.join(verifyRelDir, "verifier.stderr.log");
  const profileEvidenceRelPath = path.posix.join(verifyRelDir, "profile-evidence.json");
  const reportAbsPath = resolveEvidencePath(params.evidenceDir, reportRelPath);
  const stdoutAbsPath = resolveEvidencePath(params.evidenceDir, stdoutRelPath);
  const stderrAbsPath = resolveEvidencePath(params.evidenceDir, stderrRelPath);
  const profileEvidenceAbsPath = resolveEvidencePath(params.evidenceDir, profileEvidenceRelPath);

  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const profileCommands: ProfileCommandExecutionRecord[] = [];
  let verifiedCandidateTreeSha: string | null = null;
  let postCommandMutationDetected = false;
  let mutatingStep: ProfileIntegrityStep | null = null;
  let mutationDetails: readonly string[] = [];
  let telemetry: Readonly<Record<string, unknown>> | null = null;
  let hardChecks: readonly V02CHardCheckResult[] = [];

  const finish = async (outcome: {
    readonly simulatedSubject: boolean;
    readonly verificationPlanVersion: string;
    readonly casesSha256: string;
    readonly status: RunStatus;
    readonly passed: boolean;
    readonly failureCode: FailureCode | null;
    readonly cleanReplayVerified: boolean;
    readonly protectedPathsUntouched: boolean;
    readonly cases: readonly V02BVerificationCaseResult[];
    readonly minimalFailureHandoff: V02BMinimalFailureHandoff | null;
    readonly exitConfirmed: boolean;
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly summary: string;
    readonly sanitizedError: string | null;
  }): Promise<ProjectProfileVerificationResult> => {
    const finishedMs = Math.max(startedMs, Date.now());
    const finishedAt = new Date(finishedMs).toISOString();
    const passedTests = outcome.cases.filter((item) => item.passed).length;
    const failedTests = outcome.cases.length - passedTests;
    const report: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: outcome.simulatedSubject,
      verifyId: params.verifyId,
      taskId: params.taskId,
      requirementVersion: params.requirementVersion,
      round: params.candidate.round,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      developerRunId: params.candidate.sourceRunId,
      nodeId: params.nodeId,
      attemptId: params.attemptId,
      verificationPlanVersion: outcome.verificationPlanVersion,
      testPlanPath: params.testPlanRelPath,
      testPlanSha256: params.testPlanSha256,
      casesSha256: outcome.casesSha256,
      startedAt,
      finishedAt,
      durationMs: finishedMs - startedMs,
      status: outcome.status,
      passed: outcome.passed,
      failureCode: outcome.failureCode,
      cleanReplayVerified: outcome.cleanReplayVerified,
      protectedPathsUntouched: outcome.protectedPathsUntouched,
      totalTests: outcome.cases.length,
      passedTests,
      failedTests,
      cases: outcome.cases,
      minimalFailureHandoff: outcome.minimalFailureHandoff,
      exitConfirmed: outcome.exitConfirmed,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      summary: redactText(outcome.summary),
      sanitizedError: outcome.sanitizedError === null ? null : redactText(outcome.sanitizedError),
      evidence: {
        reportPath: reportRelPath,
        stdoutPath: stdoutRelPath,
        stderrPath: stderrRelPath,
      },
    };
    const reportRaw = `${JSON.stringify(report, null, 2)}\n`;
    const profileEvidencePayload: ProjectProfileVerificationEvidence = {
      schemaVersion: V05C_PROFILE_VERIFICATION_EVIDENCE_SCHEMA,
      projectId: params.project.id,
      projectName: params.project.name,
      baselineSha: params.baselineSha,
      taskId: params.taskId,
      requirementVersion: params.requirementVersion,
      verificationPlanVersion: outcome.verificationPlanVersion,
      verifyId: params.verifyId,
      nodeId: params.nodeId,
      attemptId: params.attemptId,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      verifiedCandidateTreeSha,
      postCommandMutationDetected,
      mutatingStep,
      mutationDetails,
      passed: outcome.passed,
      profileCommands,
      hardChecks,
      telemetry,
      createdAt: finishedAt,
    };
    const profileEvidenceRaw = `${JSON.stringify(redactUnknown(profileEvidencePayload), null, 2)}\n`;
    await Promise.all([
      writeFile(stdoutAbsPath, `${redactText(stdoutLines.join("\n"))}\n`, "utf8"),
      writeFile(stderrAbsPath, `${redactText(stderrLines.join("\n"))}\n`, "utf8"),
      writeFile(reportAbsPath, reportRaw, "utf8"),
      writeFile(profileEvidenceAbsPath, profileEvidenceRaw, "utf8"),
    ]);
    return {
      report,
      reportRelPath,
      reportAbsPath,
      reportSha256: sha256Text(reportRaw),
      profileEvidenceRelPath,
      profileEvidenceSha256: sha256Text(profileEvidenceRaw),
      verifiedCandidateTreeSha,
      profileCommands,
      postCommandMutationDetected,
      mutatingStep,
      mutationDetails,
      hardChecks,
      telemetry,
    };
  };

  if (!isFrozenBaselineSha(params.baselineSha)) {
    stderrLines.push(`Invalid frozen baselineSha: ${params.baselineSha}`);
    return finish({
      simulatedSubject: params.sourceMode !== "real_cli",
      verificationPlanVersion: params.expectedPlanVersion,
      casesSha256: "0".repeat(64),
      status: "failed",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 1,
      signal: null,
      summary: "Verification blocked: baselineSha must be a 40-char frozen commit SHA.",
      sanitizedError: "baselineSha must be a 40-char frozen commit SHA.",
    });
  }

  // 1. Validate sealed test plan and independent cases script
  let plan: V02BSealedTestPlan;
  let casesAbsPath: string;
  try {
    const planAbsPath = resolveEvidencePath(params.evidenceDir, params.testPlanRelPath);
    const planRaw = await readFile(planAbsPath, "utf8");
    if (sha256Text(planRaw) !== params.testPlanSha256) {
      throw new Error("Sealed test plan SHA-256 mismatch.");
    }
    const parsedPlan: unknown = JSON.parse(planRaw);
    if (!isRecord(parsedPlan)) {
      throw new Error("Sealed test plan JSON must be an object.");
    }
    const planCheck = validateV02BSealedTestPlanContent(parsedPlan, {
      sourceMode: params.sourceMode ?? "mock",
      taskId: params.taskId,
      requirementVersion: params.requirementVersion,
      requirementDigest: params.requirementDigest,
      baselineRef: params.baselineSha,
      expectedPlanVersion: params.expectedPlanVersion,
      expectedCriteriaIds: params.expectedCriteriaIds,
      expectedAllowedPaths: params.project.allowedPaths,
      expectedProtectedPaths: params.project.hardLimits.protectedPaths,
    });
    if (!planCheck.ok || planCheck.plan === undefined) {
      throw new Error(planCheck.ok ? "Sealed test plan validation failed." : planCheck.reason);
    }
    plan = planCheck.plan;
    casesAbsPath = resolveEvidencePath(params.evidenceDir, plan.casesScriptPath);
    const casesRaw = await readFile(casesAbsPath, "utf8");
    if (sha256Text(casesRaw) !== plan.casesSha256) {
      throw new Error("Independent cases script SHA-256 mismatch.");
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    stderrLines.push(msg);
    return finish({
      simulatedSubject: params.sourceMode !== "real_cli",
      verificationPlanVersion: params.expectedPlanVersion,
      casesSha256: "0".repeat(64),
      status: "failed",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 1,
      signal: null,
      summary: `Sealed test plan verification failed: ${msg}`,
      sanitizedError: msg,
    });
  }

  // 2. Validate candidate diff integrity and path policy
  let diffText: string;
  let patchTouchedPaths: readonly string[];
  try {
    const diffAbsPath = resolveEvidencePath(params.evidenceDir, params.candidate.diffPath);
    const diffBytes = await readFile(diffAbsPath);
    if (sha256Buffer(diffBytes) !== params.candidate.diffSha256) {
      throw new Error("Candidate diff SHA-256 mismatch.");
    }
    diffText = diffBytes.toString("utf8");
    const extracted = extractPatchTouchedPaths(diffText);
    if (!extracted.ok) {
      throw new Error(extracted.reason);
    }
    patchTouchedPaths = [...extracted.paths].sort();
    const sortedCandidateFiles = [...params.candidate.changedFiles].sort();
    if (!stringArraysEqual(patchTouchedPaths, sortedCandidateFiles)) {
      throw new Error(
        `Candidate diff touched paths (${patchTouchedPaths.join(", ")}) do not match recorded changedFiles (${sortedCandidateFiles.join(", ")}).`,
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    stderrLines.push(msg);
    return finish({
      simulatedSubject: plan.simulated,
      verificationPlanVersion: plan.verificationPlanVersion,
      casesSha256: plan.casesSha256,
      status: "failed",
      passed: false,
      failureCode: "candidate_evidence_mismatch",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 1,
      signal: null,
      summary: `Candidate diff validation failed: ${msg}`,
      sanitizedError: msg,
    });
  }

  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.project.allowedPaths,
      forbiddenPaths: params.project.forbiddenPaths,
      protectedPaths: params.project.hardLimits.protectedPaths,
    },
    params.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    stderrLines.push(appliedPolicy.constraintError);
    return finish({
      simulatedSubject: plan.simulated,
      verificationPlanVersion: plan.verificationPlanVersion,
      casesSha256: plan.casesSha256,
      status: "failed",
      passed: false,
      failureCode: "out_of_bounds_modification",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 1,
      signal: null,
      summary: `Task constraint policy error: ${appliedPolicy.constraintError}`,
      sanitizedError: appliedPolicy.constraintError,
    });
  }
  const disallowedReasons: string[] = [];
  for (const relPath of patchTouchedPaths) {
    const check = isPathAllowedByPolicy(relPath, {
      allowedPaths: params.project.allowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.project.hardLimits.protectedPaths,
      ...(appliedPolicy.hasAllowlistConstraint
        ? { requiredAllowedPatterns: appliedPolicy.effectiveAllowedPaths }
        : {}),
    });
    if (!check.allowed) disallowedReasons.push(check.reason);
  }
  if (patchTouchedPaths.length === 0 || disallowedReasons.length > 0) {
    const reason = disallowedReasons.length > 0
      ? disallowedReasons.join("; ")
      : "Candidate modified no files.";
    stderrLines.push(reason);
    return finish({
      simulatedSubject: plan.simulated,
      verificationPlanVersion: plan.verificationPlanVersion,
      casesSha256: plan.casesSha256,
      status: "failed",
      passed: false,
      failureCode: "out_of_bounds_modification",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 1,
      signal: null,
      summary: `Candidate path policy violation: ${reason}`,
      sanitizedError: reason,
    });
  }

  // 3. Create isolated clean-copy clone at frozen baselineSha and replay candidate diff
  const verifyParent = params.tempWorkspaceParent ?? os.tmpdir();
  await mkdir(verifyParent, { recursive: true });
  const tempRoot = await mkdtemp(path.join(verifyParent, "sf-prof-verify-"));
  const cleanRepoDir = path.join(tempRoot, "clean-repo");
  const isolatedDataDir = path.join(tempRoot, "isolated-data");
  const tempIndexPath = path.join(tempRoot, "verify.index");
  const commandTimeoutMs = params.commandTimeoutMs ?? 60_000;
  const casesTimeoutMs = params.casesTimeoutMs ?? 60_000;

  try {
    await mkdir(isolatedDataDir, { recursive: true });
    const repoRealPath = await realpath(params.project.path);
    const cloneRes = await runSafeGit(
      tempRoot,
      ["clone", "--template=", "--no-hardlinks", "--no-checkout", "--", repoRealPath, cleanRepoDir],
      { timeoutMs: commandTimeoutMs, allowFileProtocol: true },
    );
    if (!cloneRes.ok) {
      throw new Error(`Failed to clone isolated verification workspace: ${redactText(cloneRes.stderr.trim())}`);
    }

    const checkoutRes = await runSafeGit(
      cleanRepoDir,
      ["checkout", "--detach", params.baselineSha],
      { timeoutMs: commandTimeoutMs },
    );
    if (!checkoutRes.ok) {
      throw new Error(`Failed to checkout frozen baseline ${params.baselineSha}: ${redactText(checkoutRes.stderr.trim())}`);
    }

    const baselineSnapshot = await captureWorkspaceSnapshot(cleanRepoDir, {
      ignoreDirs: PROFILE_VERIFIER_IGNORE_DIRS,
    });
    const protectedBaselineHashes = new Map<string, string>();
    for (const [relPath, fileSha256] of baselineSnapshot.files.entries()) {
      const check = isPathAllowedByPolicy(relPath, {
        allowedPaths: ["**"],
        protectedPaths: params.project.hardLimits.protectedPaths,
      });
      if (!check.allowed) {
        protectedBaselineHashes.set(relPath, fileSha256);
      }
    }

    const replayRes = await applyDeliveredPatchToCleanWorkspace({
      cleanRootDir: cleanRepoDir,
      patchText: diffText,
      trustedAllowedPaths: params.project.allowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.project.hardLimits.protectedPaths,
      timeoutMs: commandTimeoutMs,
    });
    if (!replayRes.ok) {
      stderrLines.push(`Clean-copy patch replay failed: ${replayRes.reason}`);
      return await finish({
        simulatedSubject: plan.simulated,
        verificationPlanVersion: plan.verificationPlanVersion,
        casesSha256: plan.casesSha256,
        status: "failed",
        passed: false,
        failureCode: "clean_replay_failed",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: replayRes.exitConfirmed,
        exitCode: 1,
        signal: null,
        summary: `Clean-copy replay failed: ${replayRes.reason}`,
        sanitizedError: replayRes.reason,
      });
    }

    const preCommandSnapshot = await captureWorkspaceSnapshot(cleanRepoDir, {
      ignoreDirs: PROFILE_VERIFIER_IGNORE_DIRS,
    });
    const preCommandSnapshotDigest = computeWorkspaceSnapshotDigest(preCommandSnapshot);
    if (preCommandSnapshotDigest !== params.candidate.snapshotSha256) {
      const reason = `Clean-copy replayed snapshot digest (${preCommandSnapshotDigest}) does not match recorded candidate snapshotSha256 (${params.candidate.snapshotSha256}).`;
      stderrLines.push(reason);
      return await finish({
        simulatedSubject: plan.simulated,
        verificationPlanVersion: plan.verificationPlanVersion,
        casesSha256: plan.casesSha256,
        status: "failed",
        passed: false,
        failureCode: "clean_replay_failed",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: 1,
        signal: null,
        summary: reason,
        sanitizedError: reason,
      });
    }

    const preCommandIntegrity = await captureWorkspaceIntegritySnapshot(
      cleanRepoDir,
      PROFILE_VERIFIER_IGNORE_DIRS,
    );
    if (preCommandIntegrity.symlinkPaths.length > 0) {
      const reason = `Workspace contains forbidden symlink(s) after patch replay: ${preCommandIntegrity.symlinkPaths.join(", ")}`;
      stderrLines.push(reason);
      return await finish({
        simulatedSubject: plan.simulated,
        verificationPlanVersion: plan.verificationPlanVersion,
        casesSha256: plan.casesSha256,
        status: "failed",
        passed: false,
        failureCode: "out_of_bounds_modification",
        cleanReplayVerified: false,
        protectedPathsUntouched: false,
        cases: [],
        minimalFailureHandoff: null,
        exitConfirmed: true,
        exitCode: 1,
        signal: null,
        summary: reason,
        sanitizedError: reason,
      });
    }

    let protectedPathsUntouched = true;
    for (const [relPath, baselineHash] of protectedBaselineHashes.entries()) {
      const afterHash = preCommandSnapshot.files.get(relPath) ?? null;
      if (afterHash !== baselineHash) {
        protectedPathsUntouched = false;
        stderrLines.push(`Protected path modified during replay: ${relPath}`);
      }
    }

    verifiedCandidateTreeSha = await computeCandidateTreeShaInCleanRepo(
      cleanRepoDir,
      params.baselineSha,
      patchTouchedPaths,
      tempIndexPath,
      commandTimeoutMs,
    );

    const verifyWorkspaceUntouched = async (
      step: ProfileIntegrityStep,
    ): Promise<{ readonly ok: boolean; readonly reasons: readonly string[] }> => {
      const currentIntegrity = await captureWorkspaceIntegritySnapshot(
        cleanRepoDir,
        PROFILE_VERIFIER_IGNORE_DIRS,
      );
      const reasons = [...diffWorkspaceIntegritySnapshots(preCommandIntegrity, currentIntegrity)];
      const currentTreeSha = await computeCandidateTreeShaInCleanRepo(
        cleanRepoDir,
        params.baselineSha,
        patchTouchedPaths,
        tempIndexPath,
        commandTimeoutMs,
      );
      if (currentTreeSha !== verifiedCandidateTreeSha) {
        reasons.push(
          `candidate_tree_sha_changed(${String(verifiedCandidateTreeSha)}->${currentTreeSha})`,
        );
      }
      if (reasons.length > 0) {
        postCommandMutationDetected = true;
        mutatingStep = step;
        mutationDetails = reasons;
        for (const [relPath, baselineHash] of protectedBaselineHashes.entries()) {
          const afterEntry = currentIntegrity.files.get(relPath);
          if (afterEntry === undefined || afterEntry.sha256 !== baselineHash) {
            protectedPathsUntouched = false;
          }
        }
        stderrLines.push(
          `Workspace mutation detected immediately after ${step}: ${reasons.join(", ")}`,
        );
        return { ok: false, reasons };
      }
      return { ok: true, reasons: [] };
    };

    // 4. Execute configured project profile commands in isolated environment (no shell)
    //    and verify content + Git file modes IMMEDIATELY after EACH command.
    const isolatedEnv: Record<string, string> = {
      ...(params.extraEnv ?? {}),
      HOME: isolatedDataDir,
      DSH_HOME: isolatedDataDir,
      TMPDIR: isolatedDataDir,
      TEMP: isolatedDataDir,
      TMP: isolatedDataDir,
      XDG_CONFIG_HOME: path.join(isolatedDataDir, ".config"),
      XDG_DATA_HOME: path.join(isolatedDataDir, ".local", "share"),
      XDG_CACHE_HOME: path.join(isolatedDataDir, ".cache"),
      PYTHONDONTWRITEBYTECODE: "1",
    };

    let testDiscoveryError: string | null = null;
    let profileCommandsOk = commandSlots.some((slot) => params.project.commands[slot] !== null);
    let profileCommandError: string | null = profileCommandsOk ? null : "No project profile commands configured.";
    let profileFailureCode: FailureCode | null = null;
    let lastExitConfirmed = true;
    let lastExitCode: number | null = 0;
    let lastSignal: NodeJS.Signals | null = null;

    for (const slot of commandSlots) {
      const rawCmd = params.project.commands[slot];
      if (rawCmd === null) continue;
      const parsed = parseSafeProfileCommand(rawCmd);
      if (!parsed.ok) {
        profileCommandsOk = false;
        profileFailureCode = "programmatic_verification_failed";
        profileCommandError = `Project profile command (${slot}) rejected: ${parsed.reason}`;
        profileCommands.push({
          slot,
          command: rawCmd,
          executable: "",
          args: [],
          passed: false,
          postCommandMutation: false,
          exitConfirmed: true,
          exitCode: 1,
          signal: null,
          timedOut: false,
          durationMs: 0,
          error: parsed.reason,
        });
        stderrLines.push(profileCommandError);
        break;
      }
      params.beforeCommand?.();
      const execRes = await executeProcess({
        executable: parsed.parsed.executable,
        args: parsed.parsed.args,
        cwd: cleanRepoDir,
        env: isolatedEnv,
        timeoutMs: commandTimeoutMs,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
      const cmdPassed =
        execRes.summary.exitConfirmed &&
        !execRes.summary.timedOut &&
        !execRes.summary.cancelled &&
        execRes.summary.exitCode === 0;
      lastExitConfirmed = execRes.summary.exitConfirmed;
      lastExitCode = execRes.summary.exitCode;
      lastSignal = execRes.summary.signal;
      stdoutLines.push(`[profile:${slot}] $ ${rawCmd}`);
      if (execRes.stdout.trim().length > 0) stdoutLines.push(execRes.stdout.trimEnd());
      if (execRes.stderr.trim().length > 0) stderrLines.push(`[profile:${slot}] ${execRes.stderr.trimEnd()}`);

      const integrityCheck = await verifyWorkspaceUntouched(slot);
      const testResults = slot === "test" ? readProjectTestResults(parsed.parsed, execRes) : null;
      if (slot === "test" && cmdPassed && !hasPassingProjectTests(testResults, parsed.parsed.args)) {
        testDiscoveryError = testResults === null
          ? "Project test results are missing, truncated or unsupported."
          : "Project test run did not establish a passing suite (discovered=" + testResults.discovered +
            ", passed=" + testResults.passed + ", skipped=" + testResults.skipped + ").";
      }
      const stepPassed = cmdPassed && integrityCheck.ok && testDiscoveryError === null;
      const stepError = !integrityCheck.ok
        ? `Command mutated candidate workspace (${integrityCheck.reasons.join(", ")})`
        : cmdPassed
          ? testDiscoveryError
          : execRes.summary.timedOut
            ? `Command timed out after ${commandTimeoutMs}ms`
            : `Command exited with code ${String(execRes.summary.exitCode)}`;

      profileCommands.push({
        slot,
        command: rawCmd,
        executable: parsed.parsed.executable,
        args: parsed.parsed.args,
        ...(slot === "test" ? { testResults } : {}),
        passed: stepPassed,
        postCommandMutation: !integrityCheck.ok,
        exitConfirmed: execRes.summary.exitConfirmed,
        exitCode: execRes.summary.exitCode,
        signal: execRes.summary.signal,
        timedOut: execRes.summary.timedOut,
        durationMs: execRes.summary.durationMs,
        error: stepError,
      });
      if (!integrityCheck.ok) {
        profileCommandsOk = false;
        profileFailureCode = "clean_replay_failed";
        profileCommandError = `Project profile ${slot} command mutated workspace files or Git file modes: ${integrityCheck.reasons.join(", ")}`;
        break;
      }
      if (!cmdPassed) {
        profileCommandsOk = false;
        profileFailureCode = execRes.summary.timedOut
          ? "timed_out"
          : !execRes.summary.exitConfirmed
            ? "exit_unconfirmed"
            : "programmatic_verification_failed";
        profileCommandError = `Project profile ${slot} command failed: ${rawCmd} (exit=${String(execRes.summary.exitCode)})`;
        if (!execRes.summary.exitConfirmed) {
          params.onUnconfirmedExit?.(profileCommandError);
        }
        break;
      }
    }

    // 5. Execute sealed independent cases script against the clean replayed workspace
    let cases: readonly V02BVerificationCaseResult[] = [];
    let casesExitConfirmed = lastExitConfirmed;
    let casesExitCode = lastExitCode;
    let casesSignal = lastSignal;
    let casesError: string | null = null;
    let casesFailureCode: FailureCode | null = null;

    if (profileCommandsOk) {
      params.beforeCommand?.();
      const casesRes = await executeProcess({
        executable: process.execPath,
        args: [casesAbsPath, "--workspace", cleanRepoDir, "--data-dir", isolatedDataDir],
        cwd: cleanRepoDir,
        env: {
          ...isolatedEnv,
          SOLOFORGE_CLEAN_REPO_DIR: cleanRepoDir,
          SOLOFORGE_ISOLATED_DATA_DIR: isolatedDataDir,
        },
        timeoutMs: casesTimeoutMs,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
      casesExitConfirmed = casesRes.summary.exitConfirmed;
      casesExitCode = casesRes.summary.exitCode;
      casesSignal = casesRes.summary.signal;
      stdoutLines.push("[independent-cases] executed");
      // Preserve diagnostic output on rejection too. Redact JSON before mixing it with command logs.
      if (casesRes.stdout.trim()) {
        try {
          stdoutLines.push(redactText(casesRes.stdout.trimEnd()));
        } catch {
          stdoutLines.push("[independent-cases] output omitted because redaction failed");
        }
      }
      if (casesRes.stderr.trim().length > 0) stderrLines.push(`[independent-cases] ${casesRes.stderr.trimEnd()}`);

      const postCasesIntegrity = await verifyWorkspaceUntouched("independent_cases");
      if (!postCasesIntegrity.ok) {
        casesFailureCode = "clean_replay_failed";
        casesError = `Independent cases script mutated workspace files or Git file modes: ${postCasesIntegrity.reasons.join(", ")}`;
      } else if (!casesRes.summary.exitConfirmed) {
        casesFailureCode = "exit_unconfirmed";
        casesError = "Independent cases script process exit was not confirmed.";
        params.onUnconfirmedExit?.(casesError);
      } else if (casesRes.summary.timedOut) {
        casesFailureCode = "timed_out";
        casesError = `Independent cases script timed out after ${casesTimeoutMs}ms.`;
      } else if (casesRes.summary.cancelled) {
        casesFailureCode = "cancelled";
        casesError = "Independent cases script was cancelled.";
      } else if (casesRes.summary.outputTruncated) {
        casesFailureCode = "programmatic_verification_failed";
        casesError = "Independent cases script output was truncated.";
      } else {
        const parsedCases = parseIndependentCasesOutput(casesRes.stdout);
        if (!parsedCases.ok) {
          casesFailureCode = "programmatic_verification_failed";
          casesError = parsedCases.error ?? "Independent cases output parsing failed.";
        } else {
          cases = parsedCases.cases;
          telemetry = parsedCases.telemetry;
          const passedCount = cases.filter((item) => item.passed).length;
          const failedCount = cases.length - passedCount;
          const planMatch = validateV02BCasesAgainstPlan(plan, {
            totalTests: cases.length,
            passedTests: passedCount,
            failedTests: failedCount,
            cases,
            exitCode: casesRes.summary.exitCode,
          });
          if (!planMatch.ok) {
            casesFailureCode = planMatch.failureCode === "zero_tests" ? "zero_tests" : "candidate_evidence_mismatch";
            casesError = planMatch.reason;
          } else if (failedCount > 0 || casesRes.summary.exitCode !== 0) {
            casesFailureCode = "assertion_failed";
            casesError = `${String(failedCount)} independent verification case(s) failed.`;
          }
        }
      }
    }

    const cleanReplayVerified = !postCommandMutationDetected;
    const allCasesPassed = cases.length === plan.expectedCases.length && cases.every((item) => item.passed);
    // Still run sealed independent cases on a clean, normally exited workspace.
    if (testDiscoveryError !== null) {
      profileCommandsOk = false;
      profileCommandError = testDiscoveryError;
      profileFailureCode = "programmatic_verification_failed";
    }
    const overallPassed =
      profileCommandsOk &&
      casesError === null &&
      allCasesPassed &&
      cleanReplayVerified &&
      protectedPathsUntouched;

    const effectiveFailureCode: FailureCode | null = overallPassed
      ? null
      : postCommandMutationDetected
        ? "clean_replay_failed"
        : !protectedPathsUntouched
          ? "out_of_bounds_modification"
          : profileFailureCode ?? casesFailureCode ?? "programmatic_verification_failed";

    const status: RunStatus = overallPassed
      ? "passed"
      : effectiveFailureCode === "timed_out"
        ? "timed_out"
        : effectiveFailureCode === "cancelled"
          ? "cancelled"
          : "failed";

    const minimalFailureHandoff =
      !overallPassed && effectiveFailureCode === "assertion_failed"
        ? deriveV02BMinimalFailureHandoff(
            cases,
            params.candidate,
            plan.verificationPlanVersion,
            reportRelPath,
          )
        : null;

    const preliminaryReport: V02BVerificationReport = {
      schemaVersion: "v02b-verification-report.1",
      executionMode: "programmatic",
      verifierIsAgent: false,
      simulatedSubject: plan.simulated,
      verifyId: params.verifyId,
      taskId: params.taskId,
      requirementVersion: params.requirementVersion,
      round: params.candidate.round,
      candidateId: params.candidate.candidateId,
      candidateDigest: params.candidate.candidateDigest,
      diffSha256: params.candidate.diffSha256,
      snapshotSha256: params.candidate.snapshotSha256,
      developerRunId: params.candidate.sourceRunId,
      nodeId: params.nodeId,
      attemptId: params.attemptId,
      verificationPlanVersion: plan.verificationPlanVersion,
      testPlanPath: params.testPlanRelPath,
      testPlanSha256: params.testPlanSha256,
      casesSha256: plan.casesSha256,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      status,
      passed: overallPassed,
      failureCode: effectiveFailureCode,
      cleanReplayVerified,
      protectedPathsUntouched,
      totalTests: cases.length,
      passedTests: cases.filter((item) => item.passed).length,
      failedTests: cases.filter((item) => !item.passed).length,
      cases,
      minimalFailureHandoff,
      exitConfirmed: casesExitConfirmed,
      exitCode: casesExitCode,
      signal: casesSignal,
      summary: "",
      sanitizedError: null,
      evidence: {
        reportPath: reportRelPath,
        stdoutPath: stdoutRelPath,
        stderrPath: stderrRelPath,
      },
    };

    hardChecks = inspectV02CHardChecks({
      candidate: params.candidate,
      diffText,
      verifierReport: preliminaryReport,
      allowedPaths: params.project.allowedPaths,
      forbiddenPaths: params.project.forbiddenPaths,
      protectedPaths: params.project.hardLimits.protectedPaths,
      effectiveAllowedPaths: appliedPolicy.effectiveAllowedPaths,
      effectiveForbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      hasAllowlistConstraint: appliedPolicy.hasAllowlistConstraint,
      constraintError: appliedPolicy.constraintError,
      constraints: appliedPolicy.parsedConstraints.raw,
      isIsolatedProject: true,
    });
    const hardChecksPassed = hardChecks.every((item) => item.passed);
    const finalPassed = overallPassed && hardChecksPassed;
    const finalFailureCode: FailureCode | null = finalPassed
      ? null
      : effectiveFailureCode ?? "programmatic_verification_failed";
    const finalSummary = finalPassed
      ? `Project profile verification passed on clean copy (${String(profileCommands.length)} profile command(s), ${String(cases.length)} independent case(s), tree=${verifiedCandidateTreeSha.slice(0, 12)}).`
      : profileCommandError ??
        casesError ??
        (!hardChecksPassed
          ? `Hard checks failed: ${hardChecks.filter((h) => !h.passed).map((h) => h.id).join(", ")}`
          : "Project profile verification failed.");

    return await finish({
      simulatedSubject: plan.simulated,
      verificationPlanVersion: plan.verificationPlanVersion,
      casesSha256: plan.casesSha256,
      status: finalPassed ? "passed" : status === "passed" ? "failed" : status,
      passed: finalPassed,
      failureCode: finalFailureCode,
      cleanReplayVerified,
      protectedPathsUntouched,
      cases,
      minimalFailureHandoff,
      exitConfirmed: casesExitConfirmed,
      exitCode: casesExitCode,
      signal: casesSignal,
      summary: finalSummary,
      sanitizedError: finalPassed ? null : finalSummary,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    stderrLines.push(msg);
    return await finish({
      simulatedSubject: plan.simulated,
      verificationPlanVersion: plan.verificationPlanVersion,
      casesSha256: plan.casesSha256,
      status: "failed",
      passed: false,
      failureCode: "programmatic_verification_failed",
      cleanReplayVerified: false,
      protectedPathsUntouched: false,
      cases: [],
      minimalFailureHandoff: null,
      exitConfirmed: true,
      exitCode: 1,
      signal: null,
      summary: `Project profile verification environment error: ${msg}`,
      sanitizedError: msg,
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}
