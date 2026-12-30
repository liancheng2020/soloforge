import {
  readRegisteredProjectFromDb, verifyIsolatedSourceRepository, type V03CIsolatedProjectConfig,
} from "../workspace/isolatedWorkspace.js";
import { buildIsolatedStageDecisionOptions, runIsolatedPracticeDesign } from "./isolatedPractice/design.js";
import { resolveIsolatedPersistenceMode } from "./isolatedPractice/intent.js";
import { generateIsolatedPracticeTestPlan } from "./isolatedPractice/testPlan.js";
import { runIsolatedPracticeDevelop } from "./isolatedPractice/developer.js";
import { runIsolatedPracticeVerification } from "./isolatedPractice/verification.js";
import { reviewIsolatedPracticeCandidate, deriveIsolatedCommitMessage } from "./isolatedPractice/review.js";

// Single registration point for the offline isolated-project workflow.
export const isolatedScenario = {
  checkProject(dbPath: string, config: V03CIsolatedProjectConfig, signal: AbortSignal) {
    const registered = readRegisteredProjectFromDb(dbPath, config.projectId);
    return verifyIsolatedSourceRepository(config, signal, registered);
  },
  design: runIsolatedPracticeDesign,
  plan: generateIsolatedPracticeTestPlan,
  develop: runIsolatedPracticeDevelop,
  verify: runIsolatedPracticeVerification,
  review: reviewIsolatedPracticeCandidate,
  suggestCommit: deriveIsolatedCommitMessage,
  resolvePersistence: resolveIsolatedPersistenceMode,
  stageDecisionOptions: buildIsolatedStageDecisionOptions,
};
