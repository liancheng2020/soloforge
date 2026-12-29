import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AdapterExecutionOutput, AdapterInternalHooks, ExecutableIdentity, ExecutableTrustSource,
} from "./adapter.js";
import { isShortModelAlias, resolveEffectiveBillingMode, type ExecutionProfile } from "../config/executionConfig.js";
import { redactText } from "../security/redaction.js";
import {
  isRecord, type AdapterName, type AgentRole, type ExecutionMode, type ModelVerificationSummary,
  type RunSource,
} from "../types.js";

const VERSION_PATTERN = /\b(\d+\.\d+\.\d+)\b/;
const NUMERIC_OR_DATE_SNAPSHOT_PATTERN = /^(?:\d{3,}|\d{8}|v\d+)$/;

const TIER_MODEL_ALIASES: ReadonlySet<string> = new Set([
  "pro",
  "flash",
  "sonnet",
  "opus",
  "haiku",
  "fable",
  "mini",
  "lite",
  "nano",
]);

const SYSTEM_TRUSTED_INSTALL_ROOTS: readonly string[] = [
  "/usr/local",
  "/opt/homebrew",
  "/usr",
  "/opt",
] as const;

const SYSTEM_TRUSTED_BIN_DIRS: readonly string[] = [
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/usr/bin",
] as const;

const USER_TRUSTED_INSTALL_REL_ROOTS: readonly string[] = [
  ".nvm",
  ".fnm",
  ".volta",
  ".asdf",
  ".mise",
  ".nodenv",
  ".n",
  ".npm-global",
  ".npm",
  ".pnpm",
  ".local",
] as const;

export interface TrustedCliSpec {
  readonly displayName: string;
  readonly trustedCommandName: string;
  readonly basenamePattern: RegExp;
  readonly nativeBinaryPattern: RegExp;
  readonly trustedPackageNames: readonly string[];
  readonly trustedCaskroomRelPrefixes: readonly string[];
  readonly extraTrustedBinDirs: readonly string[];
  readonly extraUserInstallRelRoots: readonly string[];
  readonly extraUserBinRelDirs: readonly string[];
}

export type TrustedCliResolution =
  | {
      readonly ok: true;
      readonly executionMode: "fake_cli" | "real_cli";
      readonly executable: string;
      readonly verifiedPath: string;
      readonly identity: ExecutableIdentity;
      readonly prefixArgs: readonly string[];
      readonly extraEnv?: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly executionMode: "fake_cli" | "real_cli";
      readonly reasonCode: "not_installed" | "untrusted_executable";
      readonly message: string;
    };

export interface UpstreamAttestation {
  readonly verifiedUpstreamModel: string;
  readonly requestId: string;
}

const SYNTHETIC_MODEL_PLACEHOLDER_PATTERN = /^<[^>]+>$/;

export function readSafeModelId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    /[\r\n\0]/.test(trimmed) ||
    SYNTHETIC_MODEL_PLACEHOLDER_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

// Only pass transport metadata from the same completed response. Never parse model-generated text.
export function readCompletionProof(records: readonly Record<string, unknown>[], answerModel?: string | null) {
  const ids = new Set<string>();
  const models = new Set<string>();
  if (answerModel) models.add(answerModel);
  let attestation: UpstreamAttestation | null = null;
  const conflict = { conflict: true, attestation: null };
  for (const record of records) {
    for (const key of ["response_model", "model"]) {
      const model = readSafeModelId(record[key]);
      if (model) models.add(model);
    }
    const request = record["request_id"];
    if (request != null) {
      if (typeof request !== "string" || !request.trim() || /[\r\n\0]/.test(request)) return conflict;
      ids.add(request.trim());
    }
    const proof = record["upstream_attestation"];
    if (proof == null) continue;
    if (!isRecord(proof)) return conflict;
    const model = readSafeModelId(proof["verified_upstream_model"]);
    const id = proof["request_id"];
    if (!model || typeof id !== "string" || !id.trim() || /[\r\n\0]/.test(id)) return conflict;
    ids.add(id.trim());
    if (attestation && attestation.verifiedUpstreamModel !== model) return conflict;
    attestation = { verifiedUpstreamModel: model, requestId: id.trim() };
  }
  // A base name and its dated snapshot agree; two different snapshots do not.
  const identifiers = [...models];
  if (ids.size > 1 || identifiers.some(a => identifiers.some(b =>
    !isSameModelOrVersionSnapshot(a, b) && !isSameModelOrVersionSnapshot(b, a)))) return conflict;
  return { conflict: false, attestation };
}

export function parseCliVersion(rawOutput: string): string | null {
  const match = VERSION_PATTERN.exec(rawOutput.trim());
  return match?.[1] ?? null;
}

export function compareSemver(left: string, right: string): number {
  const leftParts = left.split(".").map((part) => Number.parseInt(part, 10));
  const rightParts = right.split(".").map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < 3; i += 1) {
    const a = leftParts[i] ?? 0;
    const b = rightParts[i] ?? 0;
    if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

export function hasFlag(helpText: string, ...variants: readonly string[]): boolean {
  return variants.some((flag) => helpText.includes(flag));
}

export function readNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export function readNonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function tokenizeModelName(modelName: string): readonly string[] {
  return modelName
    .trim()
    .toLowerCase()
    .split(/[-_./:@]+/)
    .filter((token) => token.length > 0);
}

/**
 * Maps a concrete model identifier to its canonical model family for cross-model
 * conflict and independence detection.
 */
export function detectCanonicalModelFamily(modelName: string): string | null {
  const lower = modelName.trim().toLowerCase();
  if (lower.length === 0) {
    return null;
  }
  const tokens = tokenizeModelName(lower);
  if (lower.includes("gemini") || lower.includes("gemma")) {
    return "gemini";
  }
  if (lower.includes("claude") || lower.includes("anthropic")) {
    return "claude";
  }
  if (
    lower.includes("gpt") ||
    lower.includes("codex") ||
    lower.includes("chatgpt") ||
    lower.includes("openai") ||
    tokens.some((token) => /^o[134]$/.test(token))
  ) {
    return "openai";
  }
  if (lower.includes("deepseek")) {
    return "deepseek";
  }
  if (lower.includes("qwen")) {
    return "qwen";
  }
  if (lower.includes("llama")) {
    return "llama";
  }
  if (lower.includes("mistral") || lower.includes("mixtral")) {
    return "mistral";
  }
  return null;
}

export function matchesExpectedModelFamily(
  candidateModel: string,
  expectedFamily: string,
): boolean {
  const candidateLower = candidateModel.trim().toLowerCase();
  const expectedLower = expectedFamily.trim().toLowerCase();
  if (expectedLower.length === 0) {
    return true;
  }
  if (candidateLower.includes(expectedLower)) {
    return true;
  }
  if (expectedLower === "openai") {
    return detectCanonicalModelFamily(candidateLower) === "openai";
  }
  return false;
}

/**
 * Returns true ONLY if actualModel is identical to requestedModel, or is a pure numeric/date
 * version snapshot of requestedModel (e.g. gemini-2.5-pro -> gemini-2.5-pro-001,
 * claude-sonnet-4 -> claude-sonnet-4-20250514, gpt-5.3-codex -> gpt-5.3-codex-20260201).
 * Distinct models in the same family (e.g. gemini-2.5-pro vs gemini-2.5-flash,
 * gpt-5.3-codex vs gpt-5-mini) MUST return false.
 */
export function isSameModelOrVersionSnapshot(
  requestedModel: string,
  actualModel: string,
): boolean {
  const req = requestedModel.trim().toLowerCase();
  const act = actualModel.trim().toLowerCase();
  if (req.length === 0 || act.length === 0) {
    return false;
  }
  if (act === req) {
    return true;
  }
  if (act.startsWith(`${req}-`)) {
    const suffix = act.slice(req.length + 1);
    return NUMERIC_OR_DATE_SNAPSHOT_PATTERN.test(suffix);
  }
  return false;
}

export function evaluateModelVerification(
  profile: ExecutionProfile,
  returnedModel: string | null,
  upstreamAttestation: UpstreamAttestation | null,
  executionMode: ExecutionMode = "real_cli",
): ModelVerificationSummary {
  const requestedModel = profile.model.requestedModel;
  const expectedFamily = profile.model.expectedModelFamily;
  const rawTrustedTarget = profile.model.trustedAliasTarget?.trim() ?? null;
  const trustedAliasTarget =
    rawTrustedTarget !== null && rawTrustedTarget.length > 0 && !isShortModelAlias(rawTrustedTarget)
      ? rawTrustedTarget
      : null;
  const requestedIsShortAlias = isShortModelAlias(requestedModel);
  const requestedLower = requestedModel.trim().toLowerCase();

  if (executionMode === "mock") {
    return {
      requestedModel: null,
      returnedModel: null,
      verifiedUpstreamModel: null,
      expectedModelFamily: null,
      verificationStatus: "not_applicable",
      verificationReason: "Offline deterministic mock test double (not AI).",
    };
  }

  if (returnedModel === null && upstreamAttestation === null) {
    return {
      requestedModel,
      returnedModel: null,
      verifiedUpstreamModel: null,
      expectedModelFamily: expectedFamily,
      verificationStatus: "unverified_missing_model",
      verificationReason:
        "CLI output did not report a returned model identifier; actual upstream model cannot be verified.",
    };
  }

  const checkCandidateAgainstRequest = (
    candidateLabel: string,
    candidateModel: string,
    allowAliasEcho: boolean,
  ): ModelVerificationSummary | null => {
    const candidateLower = candidateModel.trim().toLowerCase();

    // If a gateway merely echoed the requested short alias as returnedModel, skip family/target mismatch
    // on that echo alone (the actual upstream attestation will still be strictly checked).
    if (allowAliasEcho && requestedIsShortAlias && candidateLower === requestedLower) {
      return null;
    }

    if (expectedFamily !== null && !matchesExpectedModelFamily(candidateModel, expectedFamily)) {
      return {
        requestedModel,
        returnedModel,
        verifiedUpstreamModel: null,
        expectedModelFamily: expectedFamily,
        verificationStatus: "alias_mismatch",
        verificationReason: `${candidateLabel} "${candidateModel}" does not match expected model family "${expectedFamily}" (requested "${requestedModel}").`,
      };
    }

    const referenceModel = requestedIsShortAlias ? trustedAliasTarget : requestedModel;
    const referenceFamily =
      referenceModel !== null ? detectCanonicalModelFamily(referenceModel) : null;
    const candidateFamily = detectCanonicalModelFamily(candidateModel);
    if (
      referenceFamily !== null &&
      candidateFamily !== null &&
      referenceFamily !== candidateFamily
    ) {
      return {
        requestedModel,
        returnedModel,
        verifiedUpstreamModel: null,
        expectedModelFamily: expectedFamily,
        verificationStatus: "alias_mismatch",
        verificationReason: `Requested model "${requestedModel}" (${referenceFamily}) conflicts with ${candidateLabel} "${candidateModel}" (${candidateFamily}).`,
      };
    }

    if (requestedIsShortAlias) {
      if (trustedAliasTarget !== null) {
        if (!isSameModelOrVersionSnapshot(trustedAliasTarget, candidateModel)) {
          return {
            requestedModel,
            returnedModel,
            verifiedUpstreamModel: null,
            expectedModelFamily: expectedFamily,
            verificationStatus: "alias_mismatch",
            verificationReason: `${candidateLabel} "${candidateModel}" does not match trusted alias target "${trustedAliasTarget}" for requested short alias "${requestedModel}".`,
          };
        }
        return null;
      }
      if (TIER_MODEL_ALIASES.has(requestedLower)) {
        const candidateTokens = tokenizeModelName(candidateModel);
        if (!candidateTokens.includes(requestedLower)) {
          return {
            requestedModel,
            returnedModel,
            verifiedUpstreamModel: null,
            expectedModelFamily: expectedFamily,
            verificationStatus: "alias_mismatch",
            verificationReason: `${candidateLabel} "${candidateModel}" conflicts with requested short alias "${requestedModel}" (missing expected tier token "${requestedLower}").`,
          };
        }
      }
      return null;
    }

    if (!isSameModelOrVersionSnapshot(requestedModel, candidateModel)) {
      return {
        requestedModel,
        returnedModel,
        verifiedUpstreamModel: null,
        expectedModelFamily: expectedFamily,
        verificationStatus: "alias_mismatch",
        verificationReason: `${candidateLabel} "${candidateModel}" does not match requested model "${requestedModel}" (distinct models within the same family are not considered identical).`,
      };
    }

    return null;
  };

  if (returnedModel !== null) {
    const returnedMismatch = checkCandidateAgainstRequest("Returned model", returnedModel, true);
    if (returnedMismatch !== null) {
      return returnedMismatch;
    }
  }

  if (upstreamAttestation !== null) {
    const upstreamMismatch = checkCandidateAgainstRequest(
      "Upstream model",
      upstreamAttestation.verifiedUpstreamModel,
      false,
    );
    if (upstreamMismatch !== null) {
      return upstreamMismatch;
    }
    // Two snapshots can each match the requested base without matching each other.
    const upstream = upstreamAttestation.verifiedUpstreamModel;
    if (returnedModel !== null && !isShortModelAlias(returnedModel) &&
        !isSameModelOrVersionSnapshot(returnedModel, upstream) &&
        !isSameModelOrVersionSnapshot(upstream, returnedModel)) {
      return {
        requestedModel, returnedModel, verifiedUpstreamModel: null, expectedModelFamily: expectedFamily,
        verificationStatus: "alias_mismatch",
        verificationReason: "CLI response and upstream attestation identify different model versions.",
      };
    }
  }

  if (returnedModel === null) {
    return {
      requestedModel,
      returnedModel: null,
      verifiedUpstreamModel: null,
      expectedModelFamily: expectedFamily,
      verificationStatus: "unverified_missing_model",
      verificationReason:
        "CLI output omitted returnedModel; cannot verify model identity reliably.",
    };
  }

  // Short alias without an explicit trusted mapping can NEVER be certified as verified.
  if (requestedIsShortAlias && trustedAliasTarget === null) {
    return {
      requestedModel,
      returnedModel,
      verifiedUpstreamModel: null,
      expectedModelFamily: expectedFamily,
      verificationStatus: "unverified_alias",
      verificationReason: `Requested model "${requestedModel}" is a short alias without an explicit trusted mapping (model.trustedAliasTarget); concrete upstream model cannot be verified.`,
    };
  }

  // Gateway routing check
  if (profile.connection.viaGateway) {
    if (profile.connection.trustsUpstreamModelHeader && upstreamAttestation !== null) {
      if (isShortModelAlias(upstreamAttestation.verifiedUpstreamModel)) {
        return {
          requestedModel,
          returnedModel,
          verifiedUpstreamModel: null,
          expectedModelFamily: expectedFamily,
          verificationStatus: "unverified_alias",
          verificationReason:
            "Upstream attestation reported only a short model alias; concrete upstream model identity is unverified.",
        };
      }
      if (executionMode === "fake_cli") {
        return {
          requestedModel,
          returnedModel,
          verifiedUpstreamModel: null,
          expectedModelFamily: expectedFamily,
          verificationStatus: "simulated_unverified",
          verificationReason: `Fake CLI simulated upstream attestation (${upstreamAttestation.verifiedUpstreamModel}, requestId=${upstreamAttestation.requestId}); simulated runs cannot certify a real upstream model.`,
        };
      }
      return {
        requestedModel,
        returnedModel,
        verifiedUpstreamModel: upstreamAttestation.verifiedUpstreamModel,
        expectedModelFamily: expectedFamily,
        verificationStatus: "verified",
        verificationReason: `Verified real upstream attestation (${upstreamAttestation.verifiedUpstreamModel}, requestId=${upstreamAttestation.requestId}) via trusted gateway.`,
      };
    }
    return {
      requestedModel,
      returnedModel,
      verifiedUpstreamModel: null,
      expectedModelFamily: expectedFamily,
      verificationStatus: "unverified_gateway_echo",
      verificationReason:
        "Connection routes through a compatible gateway without verifiable upstream attestation; gateway echo or model alias is not treated as proof of actual upstream model.",
    };
  }

  // Direct connection check
  if (isShortModelAlias(returnedModel)) {
    return {
      requestedModel,
      returnedModel,
      verifiedUpstreamModel: null,
      expectedModelFamily: expectedFamily,
      verificationStatus: "unverified_alias",
      verificationReason: `Returned model "${returnedModel}" is a short alias; concrete upstream model identity is unverified.`,
    };
  }

  if (executionMode === "fake_cli") {
    return {
      requestedModel,
      returnedModel,
      verifiedUpstreamModel: null,
      expectedModelFamily: expectedFamily,
      verificationStatus: "simulated_unverified",
      verificationReason: `Fake CLI simulated direct model response ("${returnedModel}"); simulated runs cannot certify a real upstream model.`,
    };
  }

  return {
    requestedModel,
    returnedModel,
    verifiedUpstreamModel: returnedModel,
    expectedModelFamily: expectedFamily,
    verificationStatus: "verified",
    verificationReason: `Direct real CLI execution confirmed returned model "${returnedModel}".`,
  };
}

function isPathWithin(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isWorldWritable(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o002) !== 0;
}

async function findGitRepoRoot(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    try {
      await stat(path.join(current, ".git"));
      return await realpath(current).catch(() => current);
    } catch {
      // walk upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("end", () => resolve());
    stream.on("error", (err) => reject(err));
  });
  return hash.digest("hex");
}

export async function buildExecutableIdentity(
  filePath: string,
  trustSource: ExecutableTrustSource,
  secondaryHashInput?: string,
): Promise<ExecutableIdentity> {
  const real = await realpath(filePath);
  const info = await stat(real);
  const fileDigest = await computeFileSha256(real);
  const sha256 =
    secondaryHashInput !== undefined
      ? createHash("sha256").update(`${secondaryHashInput}:${fileDigest}`).digest("hex")
      : fileDigest;
  return {
    realPath: real,
    trustSource,
    sha256,
    sizeBytes: info.size,
    deviceId: info.dev,
    inode: info.ino,
    mtimeMs: Math.trunc(info.mtimeMs),
  };
}

export function verifyExecutableIdentity(
  expected: ExecutableIdentity,
  actual: ExecutableIdentity,
): { readonly match: boolean; readonly reason: string | null } {
  if (expected.realPath !== actual.realPath) {
    return {
      match: false,
      reason: `Executable realPath changed between preflight and execution (${expected.realPath} -> ${actual.realPath}).`,
    };
  }
  if (expected.trustSource !== actual.trustSource) {
    return {
      match: false,
      reason: `Executable trustSource changed between preflight and execution (${expected.trustSource} -> ${actual.trustSource}).`,
    };
  }
  if (
    expected.sha256 !== actual.sha256 ||
    expected.sizeBytes !== actual.sizeBytes ||
    expected.deviceId !== actual.deviceId ||
    expected.inode !== actual.inode ||
    expected.mtimeMs !== actual.mtimeMs
  ) {
    return {
      match: false,
      reason: `Executable file identity/digest changed between preflight and execution for ${actual.realPath}.`,
    };
  }
  return { match: true, reason: null };
}

async function hasVerifiedPackageMetadata(
  resolvedRealPath: string,
  trustedPackageNames: readonly string[],
): Promise<boolean> {
  if (trustedPackageNames.length === 0) {
    return false;
  }
  const allowed = new Set(trustedPackageNames);
  const dir = path.dirname(resolvedRealPath);
  const candidatePkgPaths = [
    path.resolve(dir, "package.json"),
    path.resolve(dir, "..", "package.json"),
    path.resolve(dir, "..", "..", "package.json"),
    path.resolve(dir, "..", "..", "..", "package.json"),
  ];
  for (const pkgPath of candidatePkgPaths) {
    try {
      const raw = await readFile(pkgPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && typeof parsed["name"] === "string" && allowed.has(parsed["name"])) {
        return true;
      }
    } catch {
      // check next candidate
    }
  }
  return false;
}

async function buildUntrustedDirs(workspaceDir: string | null): Promise<readonly string[]> {
  const rawDirs: string[] = [os.tmpdir(), process.cwd()];
  if (workspaceDir !== null) {
    rawDirs.push(workspaceDir);
  }
  const repoRoot = await findGitRepoRoot(process.cwd());
  if (repoRoot !== null) {
    rawDirs.push(repoRoot);
  }
  const resolvedSet = new Set<string>();
  for (const dir of rawDirs) {
    resolvedSet.add(path.resolve(dir));
    try {
      resolvedSet.add(await realpath(dir));
    } catch {
      // ignore if directory does not exist
    }
  }
  return [...resolvedSet];
}

async function isInTrustedInstallSource(
  spec: TrustedCliSpec,
  resolvedRealPath: string,
  envSource: NodeJS.ProcessEnv,
  untrustedDirs: readonly string[],
): Promise<boolean> {
  const home = os.homedir();
  const trustedRoots: string[] = [...SYSTEM_TRUSTED_INSTALL_ROOTS];
  const trustedBinDirs: string[] = [...SYSTEM_TRUSTED_BIN_DIRS, ...spec.extraTrustedBinDirs];

  if (home.length > 0 && path.isAbsolute(home)) {
    const resolvedHome = await realpath(home).catch(() => path.resolve(home));
    for (const rel of [...USER_TRUSTED_INSTALL_REL_ROOTS, ...spec.extraUserInstallRelRoots]) {
      trustedRoots.push(path.join(resolvedHome, rel));
    }
    for (const rel of [path.join(".local", "bin"), ...spec.extraUserBinRelDirs]) {
      trustedBinDirs.push(path.join(resolvedHome, rel));
    }
  }

  const nvmDir = envSource["NVM_DIR"] ?? process.env["NVM_DIR"];
  if (typeof nvmDir === "string" && nvmDir.trim().length > 0 && path.isAbsolute(nvmDir.trim())) {
    const resolvedNvm = await realpath(nvmDir.trim()).catch(() => path.resolve(nvmDir.trim()));
    if (!untrustedDirs.some((dir) => isPathWithin(dir, resolvedNvm))) {
      trustedRoots.push(resolvedNvm);
    }
  }

  const resolvedRoots = new Set<string>();
  for (const root of trustedRoots) {
    resolvedRoots.add(path.resolve(root));
    try {
      resolvedRoots.add(await realpath(root));
    } catch {
      // root may not exist on this host
    }
  }
  const resolvedBins = new Set<string>();
  for (const binDir of trustedBinDirs) {
    resolvedBins.add(path.resolve(binDir));
    try {
      resolvedBins.add(await realpath(binDir));
    } catch {
      // bin dir may not exist on this host
    }
  }

  const baseName = path.basename(resolvedRealPath);
  if (!spec.basenamePattern.test(baseName)) {
    return false;
  }

  // 1. Verified package inside a recognized system or user toolchain root (e.g. NVM, Homebrew, npm global)
  const insideTrustedRoot = [...resolvedRoots].some((root) => isPathWithin(root, resolvedRealPath));
  if (
    insideTrustedRoot &&
    (await hasVerifiedPackageMetadata(resolvedRealPath, spec.trustedPackageNames))
  ) {
    return true;
  }

  // 2. Recognized Homebrew Caskroom installation (e.g. /usr/local/Caskroom/codex/<ver>/bin/codex)
  if (spec.nativeBinaryPattern.test(baseName) && spec.trustedCaskroomRelPrefixes.length > 0) {
    for (const sysRoot of ["/usr/local", "/opt/homebrew"]) {
      for (const relPrefix of spec.trustedCaskroomRelPrefixes) {
        const caskRoot = path.join(sysRoot, relPrefix);
        const resolvedCaskRoot = await realpath(caskRoot).catch(() => path.resolve(caskRoot));
        if (isPathWithin(resolvedCaskRoot, resolvedRealPath)) {
          return true;
        }
      }
    }
  }

  // 3. Native CLI binary installed directly in a recognized trusted bin directory
  const parentDir = path.dirname(resolvedRealPath);
  if (
    spec.nativeBinaryPattern.test(baseName) &&
    [...resolvedBins].some((binDir) => path.resolve(parentDir) === binDir)
  ) {
    return true;
  }

  return false;
}

export async function resolveAndVerifyTrustedCli(
  spec: TrustedCliSpec,
  profile: ExecutionProfile,
  workspaceDir: string | null,
  envSource: NodeJS.ProcessEnv,
  hooks?: AdapterInternalHooks,
): Promise<TrustedCliResolution> {
  if (hooks?.simulateMissingExecutable === true) {
    return {
      ok: false,
      executionMode: "real_cli",
      reasonCode: "not_installed",
      message: `${spec.displayName} executable "${spec.trustedCommandName}" was simulated as missing.`,
    };
  }

  if (hooks?.fakeCliInvocation !== undefined) {
    const prefixArgs = hooks.fakeCliInvocation.prefixArgs ?? [];
    const targetForIdentity =
      prefixArgs.length > 0 && prefixArgs[0] !== undefined
        ? prefixArgs[0]
        : hooks.fakeCliInvocation.executable;
    const execReal = await realpath(hooks.fakeCliInvocation.executable).catch(
      () => hooks.fakeCliInvocation!.executable,
    );
    const identity = await buildExecutableIdentity(targetForIdentity, "test_fake_cli", execReal);
    return {
      ok: true,
      executionMode: "fake_cli",
      executable: hooks.fakeCliInvocation.executable,
      verifiedPath: hooks.fakeCliInvocation.executable,
      identity,
      prefixArgs,
      ...(hooks.fakeCliInvocation.extraEnv !== undefined
        ? { extraEnv: hooks.fakeCliInvocation.extraEnv }
        : {}),
    };
  }

  const configuredExec = profile.tool.executable.trim();
  if (configuredExec !== spec.trustedCommandName) {
    return {
      ok: false,
      executionMode: "real_cli",
      reasonCode: "untrusted_executable",
      message: `Refusing to execute untrusted executable "${redactText(configuredExec)}". Only trusted CLI command "${spec.trustedCommandName}" or an explicitly approved tool.approvedExecutablePath is allowed outside internal test hooks.`,
    };
  }

  const untrustedDirs = await buildUntrustedDirs(workspaceDir);

  const verifyFileSafety = async (
    candidatePath: string,
  ): Promise<
    { readonly ok: true; readonly realPath: string } | { readonly ok: false; readonly reason: string }
  > => {
    let resolvedRealPath: string;
    try {
      resolvedRealPath = await realpath(candidatePath);
      const info = await stat(resolvedRealPath);
      if (!info.isFile()) {
        return { ok: false, reason: `Resolved CLI path is not a regular file: ${resolvedRealPath}` };
      }
      await access(resolvedRealPath, fsConstants.X_OK);
      if (isWorldWritable(info.mode)) {
        return {
          ok: false,
          reason: `Refusing to execute world-writable CLI binary: ${resolvedRealPath}`,
        };
      }
      const parentInfo = await stat(path.dirname(resolvedRealPath));
      if (isWorldWritable(parentInfo.mode)) {
        return {
          ok: false,
          reason: `Refusing to execute CLI binary inside world-writable directory: ${path.dirname(resolvedRealPath)}`,
        };
      }
    } catch {
      return { ok: false, reason: `CLI target is not accessible or executable: ${candidatePath}` };
    }

    for (const badDir of untrustedDirs) {
      if (isPathWithin(badDir, resolvedRealPath)) {
        return {
          ok: false,
          reason: `Refusing to execute untrusted CLI binary located inside temporary, workspace, or project directory: ${resolvedRealPath}`,
        };
      }
    }

    const baseName = path.basename(resolvedRealPath);
    if (!spec.basenamePattern.test(baseName)) {
      return {
        ok: false,
        reason: `Refusing to execute binary whose resolved filename "${baseName}" is not a recognized ${spec.displayName} executable.`,
      };
    }

    return { ok: true, realPath: resolvedRealPath };
  };

  // Path A: User explicitly approved a concrete executable path in configuration.
  const approvedPath = profile.tool.approvedExecutablePath?.trim() ?? null;
  if (approvedPath !== null && approvedPath.length > 0) {
    const segments = approvedPath.split(/[\\/]+/);
    if (!path.isAbsolute(approvedPath) || approvedPath.includes("\0") || segments.includes("..")) {
      return {
        ok: false,
        executionMode: "real_cli",
        reasonCode: "untrusted_executable",
        message:
          "Configured tool.approvedExecutablePath must be a clean absolute path without '..' segments.",
      };
    }
    const safety = await verifyFileSafety(approvedPath);
    if (!safety.ok) {
      return {
        ok: false,
        executionMode: "real_cli",
        reasonCode: "untrusted_executable",
        message: safety.reason,
      };
    }
    const identity = await buildExecutableIdentity(safety.realPath, "user_approved_path");
    return {
      ok: true,
      executionMode: "real_cli",
      executable: safety.realPath,
      verifiedPath: safety.realPath,
      identity,
      prefixArgs: [],
    };
  }

  // Path B: Auto-discover from absolute PATH entries, requiring a recognized trusted installation source.
  const pathEnv = envSource["PATH"] ?? process.env["PATH"] ?? "";
  const pathDirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));

  for (const dir of pathDirs) {
    const candidate = path.join(dir, spec.trustedCommandName);
    try {
      await access(candidate, fsConstants.X_OK);
    } catch {
      continue;
    }

    // Fail-closed on the first matching CLI in PATH so PATH hijacking cannot be silently bypassed.
    const safety = await verifyFileSafety(candidate);
    if (!safety.ok) {
      return {
        ok: false,
        executionMode: "real_cli",
        reasonCode: "untrusted_executable",
        message: safety.reason,
      };
    }

    const trustedSource = await isInTrustedInstallSource(
      spec,
      safety.realPath,
      envSource,
      untrustedDirs,
    );
    if (!trustedSource) {
      return {
        ok: false,
        executionMode: "real_cli",
        reasonCode: "untrusted_executable",
        message: `Refusing to auto-execute CLI from unrecognized installation source (${safety.realPath}). Install ${spec.displayName} via a standard trusted source (e.g. NVM/npm/Homebrew/official installer) or explicitly approve the path via tool.approvedExecutablePath.`,
      };
    }

    const identity = await buildExecutableIdentity(safety.realPath, "trusted_install_source");
    return {
      ok: true,
      executionMode: "real_cli",
      executable: safety.realPath,
      verifiedPath: safety.realPath,
      identity,
      prefixArgs: [],
    };
  }

  return {
    ok: false,
    executionMode: "real_cli",
    reasonCode: "not_installed",
    message: `Trusted ${spec.displayName} "${spec.trustedCommandName}" was not found in absolute PATH directories.`,
  };
}

export function buildUnlaunchedAdapterOutput(params: {
  readonly adapterName: AdapterName;
  readonly executionMode: "mock" | "fake_cli" | "real_cli";
  readonly cliVersion: string | null;
  readonly profile: ExecutionProfile;
  readonly outcome: AdapterExecutionOutput["outcome"];
  readonly executable: string;
  readonly message: string;
  readonly runtimeSecrets: readonly string[];
  readonly cancelled?: boolean;
}): AdapterExecutionOutput {
  const safeMessage = redactText(params.message, params.runtimeSecrets);
  const isAi = params.executionMode === "real_cli";
  const isMock = params.executionMode === "mock";
  return {
    adapterName: params.adapterName,
    executionMode: params.executionMode,
    source: params.adapterName,
    isAi,
    cliVersion: params.cliVersion,
    processResult: {
      summary: {
        executable: params.executable,
        pid: null,
        exitCode: null,
        signal: null,
        timedOut: params.outcome === "timed_out",
        cancelled: params.cancelled === true,
        exitConfirmed: true,
        outputTruncated: false,
        durationMs: 0,
        spawnErrorCode: null,
      },
      stdout: "",
      stderr: safeMessage,
    },
    outcome: params.outcome,
    textResponse: null,
    textResponseSucceeded: false,
    actorClaim: null,
    permissionDenials: [],
    modelVerification: {
      requestedModel: isMock ? null : params.profile.model.requestedModel,
      returnedModel: null,
      verifiedUpstreamModel: null,
      expectedModelFamily: isMock ? null : params.profile.model.expectedModelFamily,
      verificationStatus: isMock ? "not_applicable" : "unverified_missing_model",
      verificationReason: safeMessage,
    },
    usage: {
      cliLaunchCount: 0,
      conversationTurns: null,
      apiRequestCount: isMock ? 0 : null,
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      totalTokens: null,
      source: isMock ? "not_applicable" : "unknown",
    },
    cost: {
      totalUsd: null,
      currency: "USD",
      source: isMock ? "not_applicable" : "unknown",
      costBasis: isMock ? "not_applicable" : "unknown",
      billingMode: resolveEffectiveBillingMode(params.profile.connection),
      cliReportedUsd: null,
      budgetCapUsd: params.profile.policy.maxBudgetUsd,
      hardCapEnforced: false,
    },
    errorMessage: safeMessage,
  };
}

export type RoleModelIdentityCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: "failed" | "blocked";
      readonly failureCode: "model_mismatch" | "model_unverified";
      readonly reason: string;
    };

/**
 * Unified model identity enforcement shared across Designer, Developer, and Reviewer:
 * - alias_mismatch ALWAYS fails with model_mismatch regardless of strictModelVerification or independencePolicy.
 * - Under strictModelVerification=true, any non-mock unverified identity (including fake_cli simulated_unverified,
 *   unverified_gateway_echo, unverified_alias, unverified_missing_model) ALWAYS blocks with model_unverified.
 */
export function evaluateRoleModelIdentityPolicy(params: {
  readonly role: AgentRole;
  readonly adapterSource: RunSource;
  readonly profile: ExecutionProfile;
  readonly model: ModelVerificationSummary;
}): RoleModelIdentityCheckResult {
  if (params.model.verificationStatus === "alias_mismatch") {
    return {
      ok: false,
      status: "failed",
      failureCode: "model_mismatch",
      reason: params.model.verificationReason,
    };
  }
  if (
    params.adapterSource !== "mock" &&
    params.profile.model.strictModelVerification &&
    params.model.verificationStatus !== "verified"
  ) {
    return {
      ok: false,
      status: "blocked",
      failureCode: "model_unverified",
      reason: `Strict model verification blocked ${params.role} run (${params.model.verificationStatus}): ${params.model.verificationReason}`,
    };
  }
  return { ok: true };
}

/**
 * Classifies adapter `outcome === "failed"` accurately instead of labeling all failures
 * as `non_zero_exit`:
 * - Non-zero process exit code or abnormal signal termination -> "non_zero_exit"
 * - Process exited 0 but CLI emitted a fatal error event / turn.failed / incomplete stream -> "cli_error_event"
 * - Pre-launch or unlaunched adapter failure (exitCode === null && signal === null) -> "adapter_execution_failed"
 */
export function resolveAdapterFailedFailureCode(
  adapterOutput: Pick<AdapterExecutionOutput, "processResult">,
): "non_zero_exit" | "cli_error_event" | "adapter_execution_failed" {
  const { exitCode, signal } = adapterOutput.processResult.summary;
  if ((exitCode !== null && exitCode !== 0) || signal !== null) {
    return "non_zero_exit";
  }
  if (exitCode === 0) {
    return "cli_error_event";
  }
  return "adapter_execution_failed";
}

export function hasTruthyErrorField(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return true;
}
