import type { RequirementVersionRecord } from "../storage/stateTypes.js";
import type { V02CDecisionRecord } from "../orchestration/fourRole/types.js";
import { resolveIsolatedPersistenceMode } from "./isolatedPractice/intent.js";

// Recheck previously persisted authorizations without loading the browser/runtime adapter.
export function isSupportedFrozenIntent(
  initial: RequirementVersionRecord | null,
  frozen: RequirementVersionRecord,
  decisions: readonly V02CDecisionRecord[],
): boolean {
  if (!initial || initial.taskId !== frozen.taskId || initial.version !== 1 ||
      frozen.rawRequirement.split("\n\n[人工裁决]")[0] !== initial.rawRequirement) return false;
  return resolveIsolatedPersistenceMode(frozen, decisions).kind === "resolved";
}
