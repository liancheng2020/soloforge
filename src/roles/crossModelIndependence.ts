import {
  detectCanonicalModelFamily,
  isSameModelOrVersionSnapshot,
} from "../adapters/adapterCommon.js";
import { isShortModelAlias } from "../config/executionConfig.js";
import type {
  CrossModelIndependenceReport,
  IndependencePolicy,
  ModelVerificationSummary,
  RoleParticipantSummary,
} from "../types.js";

export function resolveObservedModelIdentifier(model: ModelVerificationSummary): string | null {
  if (model.verifiedUpstreamModel !== null && model.verifiedUpstreamModel.trim().length > 0) {
    return model.verifiedUpstreamModel.trim();
  }
  if (model.returnedModel !== null && model.returnedModel.trim().length > 0) {
    return model.returnedModel.trim();
  }
  return null;
}

export function resolveParticipantCanonicalFamily(model: ModelVerificationSummary): string | null {
  const observed = resolveObservedModelIdentifier(model);
  if (observed === null) {
    return null;
  }
  return detectCanonicalModelFamily(observed);
}

function areSameOrSnapshotModels(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (a.length === 0 || b.length === 0) {
    return false;
  }
  if (a === b) {
    return true;
  }
  return isSameModelOrVersionSnapshot(a, b) || isSameModelOrVersionSnapshot(b, a);
}

function isParticipantModelVerified(participant: RoleParticipantSummary): boolean {
  return (
    participant.executionMode === "real_cli" &&
    participant.isAi === true &&
    participant.model.verificationStatus === "verified" &&
    participant.model.verifiedUpstreamModel !== null &&
    participant.model.verifiedUpstreamModel.trim().length > 0 &&
    !isShortModelAlias(participant.model.verifiedUpstreamModel)
  );
}

export function evaluateCrossModelIndependence(
  developer: RoleParticipantSummary,
  reviewer: RoleParticipantSummary,
  policy: IndependencePolicy = "strict_cross_model",
): CrossModelIndependenceReport {
  const differentTools = developer.adapterName !== reviewer.adapterName;
  const differentSessions =
    developer.runId.trim().length > 0 &&
    reviewer.runId.trim().length > 0 &&
    developer.runId !== reviewer.runId;

  const developerModelVerified = isParticipantModelVerified(developer);
  const reviewerModelVerified = isParticipantModelVerified(reviewer);

  const devObserved = resolveObservedModelIdentifier(developer.model);
  const revObserved = resolveObservedModelIdentifier(reviewer.model);

  const developerCanonicalFamily =
    developer.canonicalModelFamily ?? resolveParticipantCanonicalFamily(developer.model);
  const reviewerCanonicalFamily =
    reviewer.canonicalModelFamily ?? resolveParticipantCanonicalFamily(reviewer.model);

  let differentModels: boolean | null = null;
  if (devObserved !== null && revObserved !== null) {
    if (areSameOrSnapshotModels(devObserved, revObserved)) {
      differentModels = false;
    } else if (!isShortModelAlias(devObserved) && !isShortModelAlias(revObserved)) {
      differentModels = true;
    } else {
      // At least one side only exposed a short alias; distinct concrete models cannot be proven.
      differentModels = null;
    }
  }

  let differentModelFamilies: boolean | null = null;
  if (developerCanonicalFamily !== null && reviewerCanonicalFamily !== null) {
    differentModelFamilies =
      developerCanonicalFamily.trim().toLowerCase() !==
      reviewerCanonicalFamily.trim().toLowerCase();
  }

  const base = {
    policy,
    differentTools,
    differentSessions,
    differentModels,
    differentModelFamilies,
    developerModelVerified,
    reviewerModelVerified,
    developerCanonicalFamily,
    reviewerCanonicalFamily,
    autoDowngraded: false as const,
  };

  if (!differentSessions) {
    return {
      ...base,
      passed: false,
      effectiveLevel: "unverified",
      failureCode: "cross_model_unverified",
      reason:
        "Developer and reviewer do not have distinct run/session IDs; independent review requires separate sessions.",
    };
  }

  if (
    developer.model.verificationStatus === "alias_mismatch" ||
    reviewer.model.verificationStatus === "alias_mismatch"
  ) {
    return {
      ...base,
      passed: false,
      effectiveLevel: "unverified",
      failureCode: "cross_model_unverified",
      reason: `Model routing drift/alias mismatch detected (developer=${developer.model.verificationStatus}, reviewer=${reviewer.model.verificationStatus}); cross-model independence cannot be trusted and will not auto-downgrade.`,
    };
  }

  if (policy === "strict_cross_model") {
    if (differentModels === false) {
      return {
        ...base,
        passed: false,
        effectiveLevel: "same_model_conflict",
        failureCode: "same_model_not_independent",
        reason: `Developer (${developer.adapterName}: ${devObserved ?? "unknown"}) and reviewer (${reviewer.adapterName}: ${revObserved ?? "unknown"}) resolved to the same model; different CLI tools running the same model do not satisfy strict cross-model independence.`,
      };
    }

    if (differentModelFamilies === false) {
      return {
        ...base,
        passed: false,
        effectiveLevel: "same_family_conflict",
        failureCode: "same_model_family_not_independent",
        reason: `Developer (${devObserved ?? "unknown"}, family=${developerCanonicalFamily ?? "unknown"}) and reviewer (${revObserved ?? "unknown"}, family=${reviewerCanonicalFamily ?? "unknown"}) belong to the same canonical model family; strict cross-model independence requires distinct model families.`,
      };
    }

    if (!developerModelVerified || !reviewerModelVerified) {
      const unverifiedSides: string[] = [];
      if (!developerModelVerified) {
        unverifiedSides.push(
          `developer(mode=${developer.executionMode}, status=${developer.model.verificationStatus})`,
        );
      }
      if (!reviewerModelVerified) {
        unverifiedSides.push(
          `reviewer(mode=${reviewer.executionMode}, status=${reviewer.model.verificationStatus})`,
        );
      }
      return {
        ...base,
        passed: false,
        effectiveLevel: "unverified",
        failureCode: "cross_model_unverified",
        reason: `Strict cross-model independence requires both developer and reviewer upstream models to be verified; unverified: ${unverifiedSides.join(", ")}. Policy will not auto-downgrade.`,
      };
    }

    if (differentModels !== true || differentModelFamilies !== true) {
      return {
        ...base,
        passed: false,
        effectiveLevel: "unverified",
        failureCode: "cross_model_unverified",
        reason: `Canonical model family could not be verified as distinct for both sides (developerFamily=${developerCanonicalFamily ?? "unknown"}, reviewerFamily=${reviewerCanonicalFamily ?? "unknown"}). Policy will not auto-downgrade.`,
      };
    }

    return {
      ...base,
      passed: true,
      effectiveLevel: "strict_cross_model_verified",
      failureCode: null,
      reason: `Verified strict cross-model independence: developer ${developer.adapterName}/${developer.model.verifiedUpstreamModel} (${developerCanonicalFamily}) vs reviewer ${reviewer.adapterName}/${reviewer.model.verifiedUpstreamModel} (${reviewerCanonicalFamily}) in separate sessions.`,
    };
  }

  // Explicit independent_session policy (never auto-downgraded from strict_cross_model).
  if (
    developerModelVerified &&
    reviewerModelVerified &&
    differentModels === true &&
    differentModelFamilies === true
  ) {
    return {
      ...base,
      passed: true,
      effectiveLevel: "strict_cross_model_verified",
      failureCode: null,
      reason: `Explicit independent_session policy met and verified distinct cross-model families: developer ${developer.model.verifiedUpstreamModel} (${developerCanonicalFamily}) vs reviewer ${reviewer.model.verifiedUpstreamModel} (${reviewerCanonicalFamily}).`,
    };
  }

  return {
    ...base,
    passed: true,
    effectiveLevel: "independent_session_only",
    failureCode: null,
    reason: `Explicit independent_session policy satisfied via separate sessions (differentTools=${String(differentTools)}, developerModelVerified=${String(developerModelVerified)}, reviewerModelVerified=${String(reviewerModelVerified)}); cross-model independence is NOT certified.`,
  };
}
