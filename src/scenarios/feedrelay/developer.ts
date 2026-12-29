import path from "node:path";
import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "../../workspace/pathPolicy.js";
import { computeCandidateDigest } from "../../roles/reviewRunner.js";
import type { RequirementVersionRecord } from "../../storage/stateTypes.js";
import type { V02BMinimalFailureHandoff } from "../../verification/planVerifier.js";
import type { V02CDecisionRecord } from "../../orchestration/fourRole/types.js";
import {
  applyDeliveredPatchToCleanWorkspace,
  captureWorkspaceSnapshot,
  computeWorkspaceDiff,
  computeWorkspaceSnapshotDigest,
} from "../../workspace/workspaceDiff.js";
import {
  sha256,
  createIsolatedBaselineWorkspace,
  cleanupIsolatedWorkspace,
  safeWriteIsolatedFile,
  ISOLATED_WORKSPACE_IGNORE_DIRS,
  type V03CIsolatedProjectConfig,
} from "../../workspace/isolatedWorkspace.js";
import { resolveIsolatedPersistenceMode } from "./intent.js";
import { discoverDeliveryFilterEntry } from "./discovery.js";
import {
  patchVueUncertainFilter,
  buildCompanionTestModule,
  buildUncertainFilterHelperModule,
  type PatchVariant,
} from "./patch.js";

export async function runIsolatedPracticeDevelop(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly requirement: RequirementVersionRecord;
  readonly decisions?: readonly V02CDecisionRecord[];
  readonly round: number;
  readonly devRunId: string;
  readonly handoff: V02BMinimalFailureHandoff | null;
  readonly tempWorkspaceParent: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<{
  readonly diffText: string;
  readonly diffSha256: string;
  readonly snapshotSha256: string;
  readonly candidateDigest: string;
  readonly changedFiles: readonly string[];
  readonly unauthorizedPaths: readonly string[];
  readonly symlinkViolations: readonly string[];
  readonly replayError?: { readonly reason: string; readonly exitConfirmed: boolean; readonly cancelled: boolean };
}> {
  const resolvedPersistence = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
  if (resolvedPersistence.kind !== "resolved") {
    throw new Error(
      resolvedPersistence.kind === "unsupported"
        ? resolvedPersistence.reason
        : "Cannot develop isolated candidate without a frozen persistence decision (url_only or local_storage).",
    );
  }
  const persistence = resolvedPersistence.mode;
  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    throw new Error(appliedPolicy.constraintError);
  }
  const requiredAllowedPatterns = appliedPolicy.hasAllowlistConstraint
    ? appliedPolicy.effectiveAllowedPaths
    : undefined;

  const workspaceDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  try {
    const beforeSnapshot = await captureWorkspaceSnapshot(workspaceDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const discovered = await discoverDeliveryFilterEntry(workspaceDir, params.config);
    if (discovered === null) {
      throw new Error(`No editable delivery-list UI entry found within effective allowedPaths for baseline ${params.config.headSha}.`);
    }
    const shouldFixAc3 = params.round > 1 || params.handoff?.failedCriteria.includes("AC-3") === true;
    const entryDir = path.posix.dirname(discovered.entryFile);
    const helperRelPath = entryDir === "." ? "uncertain-filter.ts" : `${entryDir}/uncertain-filter.ts`;
    const companionTestRelPath = "test/uncertain-filter.test.ts";
    const checkEffective = (relPath: string): boolean =>
      isPathAllowedByPolicy(relPath, {
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
      }).allowed;

    const helperAllowed = checkEffective(helperRelPath);
    const testAllowed = checkEffective(companionTestRelPath);
    const useModularHelperAndTest = shouldFixAc3 && helperAllowed && testAllowed;

    let variant: PatchVariant;
    if (persistence === "url_only") {
      variant = !shouldFixAc3
        ? "url_only_a_ac3_bug"
        : useModularHelperAndTest
          ? "url_only_b_module"
          : "url_only_b_inline";
    } else {
      variant = !shouldFixAc3
        ? "local_storage_a_ac3_bug"
        : useModularHelperAndTest
          ? "local_storage_b_module"
          : "local_storage_b_inline";
    }

    if (useModularHelperAndTest) {
      await safeWriteIsolatedFile({
        workspaceDir,
        relPath: helperRelPath,
        content: buildUncertainFilterHelperModule(persistence),
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
        allowOverwrite: false,
        createParentDirs: true,
      });
    }

    const patched = patchVueUncertainFilter(discovered.content, variant);
    await safeWriteIsolatedFile({
      workspaceDir,
      relPath: discovered.entryFile,
      content: patched,
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.config.protectedPaths,
      ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
      allowOverwrite: true,
      createParentDirs: false,
    });

    if (useModularHelperAndTest) {
      // NodeNext resolves the emitted .js specifier to the corresponding TypeScript source.
      const helperImportFromTest = path.posix.relative("test", helperRelPath).replace(/\.ts$/, ".js");
      await safeWriteIsolatedFile({
        workspaceDir,
        relPath: companionTestRelPath,
        content: buildCompanionTestModule(persistence, helperImportFromTest),
        allowedPaths: params.config.allowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
        allowOverwrite: false,
        createParentDirs: true,
      });
    }

    const afterSnapshot = await captureWorkspaceSnapshot(workspaceDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
    const computed = computeWorkspaceDiff(
      beforeSnapshot,
      afterSnapshot,
      appliedPolicy.effectiveAllowedPaths,
      undefined,
      { forbiddenPaths: appliedPolicy.effectiveForbiddenPaths, protectedPaths: params.config.protectedPaths },
    );
    const diffText = computed.diffText;
    const diffSha256 = sha256(diffText);
    const replayDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
    try {
      const replay = await applyDeliveredPatchToCleanWorkspace({
        cleanRootDir: replayDir,
        patchText: diffText,
        afterSnapshot,
        trustedAllowedPaths: appliedPolicy.effectiveAllowedPaths,
        forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
        protectedPaths: params.config.protectedPaths,
        ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      if (!replay.ok) {
        return {
          diffText,
          diffSha256,
          snapshotSha256: "",
          candidateDigest: "",
          changedFiles: computed.summary.changedFiles,
          unauthorizedPaths: computed.summary.unauthorizedPaths,
          symlinkViolations: computed.summary.symlinkViolations,
          replayError: { reason: replay.reason, exitConfirmed: replay.exitConfirmed, cancelled: replay.cancelled },
        };
      }
      const replayedSnap = await captureWorkspaceSnapshot(replayDir, { ignoreDirs: ISOLATED_WORKSPACE_IGNORE_DIRS });
      const snapshotSha256 = computeWorkspaceSnapshotDigest(replayedSnap);
      const candidateDigest = computeCandidateDigest({
        developerRunId: params.devRunId,
        allowedPaths: params.config.allowedPaths,
        diffText,
        workspaceSnapshot: replayedSnap,
        ...(params.requirement.frozenRequirementSummary !== null
          ? { requirementSummary: params.requirement.frozenRequirementSummary }
          : {}),
        acceptanceCriteria: params.requirement.acceptanceCriteria,
      });
      return {
        diffText,
        diffSha256,
        snapshotSha256,
        candidateDigest,
        changedFiles: computed.summary.changedFiles,
        unauthorizedPaths: computed.summary.unauthorizedPaths,
        symlinkViolations: computed.summary.symlinkViolations,
      };
    } finally {
      await cleanupIsolatedWorkspace(replayDir, params.tempWorkspaceParent).catch(() => undefined);
    }
  } finally {
    await cleanupIsolatedWorkspace(workspaceDir, params.tempWorkspaceParent).catch(() => undefined);
  }
}
