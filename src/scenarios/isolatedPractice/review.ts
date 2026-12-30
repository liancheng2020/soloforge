import { applyConstraintsToPathPolicy, isPathAllowedByPolicy } from "../../workspace/pathPolicy.js";
import type { CandidateRecord, RequirementVersionRecord } from "../../storage/stateTypes.js";
import type { V02BVerificationReport } from "../../verification/planVerifier.js";
import type {
  V02CDecisionRecord, V02CHardCheckResult, V02CResolvedDecisionConclusion,
} from "../../orchestration/fourRole/types.js";
import type { V03CIsolatedProjectConfig } from "../../workspace/isolatedWorkspace.js";
import { resolveIsolatedPersistenceMode } from "./intent.js";

export interface IsolatedReviewAuditResult {
  readonly approved: boolean;
  readonly disposition: "approve" | "implementation_defect";
  readonly findings: readonly string[];
  readonly criteriaResults: readonly {
    readonly id: string;
    readonly status: "pass" | "fail" | "insufficient_evidence";
    readonly evidence: string;
  }[];
  readonly summary: string;
}

function extractDiffHeaderPaths(diffText: string): readonly string[] {
  const found: string[] = [];
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match !== null) {
      if (match[1] !== undefined && !found.includes(match[1])) found.push(match[1]);
      if (match[2] !== undefined && !found.includes(match[2])) found.push(match[2]);
    }
  }
  return found;
}

export function reviewIsolatedPracticeCandidate(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly requirement: RequirementVersionRecord;
  readonly decisions: readonly V02CDecisionRecord[];
  readonly resolvedDecisions?: readonly V02CResolvedDecisionConclusion[];
  readonly candidate: CandidateRecord;
  readonly diffText: string;
  readonly verificationReport: V02BVerificationReport;
  readonly verificationPlanVersion: string;
  readonly hardChecks: readonly V02CHardCheckResult[];
  readonly reviewerSessionId: string;
  readonly independencePolicy: string;
}): IsolatedReviewAuditResult {
  const findings: string[] = [];
  const constraintFindings: string[] = [];
  const decisionFindings: string[] = [];

  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    constraintFindings.push(`Invalid task constraints: ${appliedPolicy.constraintError}`);
  }
  const requiredAllowedPatterns = appliedPolicy.hasAllowlistConstraint
    ? appliedPolicy.effectiveAllowedPaths
    : undefined;

  const allTouchedFiles = [...new Set([...params.candidate.changedFiles, ...extractDiffHeaderPaths(params.diffText)])];
  if (allTouchedFiles.length === 0) {
    constraintFindings.push("Candidate diff contains no modified files.");
  }
  for (const relPath of allTouchedFiles) {
    const check = isPathAllowedByPolicy(relPath, {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: appliedPolicy.effectiveForbiddenPaths,
      protectedPaths: params.config.protectedPaths,
      ...(requiredAllowedPatterns !== undefined ? { requiredAllowedPatterns } : {}),
    });
    if (!check.allowed) {
      constraintFindings.push(`Disallowed file change (${relPath}): ${check.reason}`);
    }
  }

  const failedHardChecks = params.hardChecks.filter((item) => !item.passed);
  for (const hc of failedHardChecks) {
    constraintFindings.push(`Hard check ${hc.id} failed: ${hc.reason}`);
  }

  const persistenceRes = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
  const addedLines = params.diffText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");

  if (persistenceRes.kind !== "resolved") {
    decisionFindings.push(
      persistenceRes.kind === "unsupported"
        ? persistenceRes.reason
        : "Frozen requirement lacks a resolved persistence decision (url_only or local_storage).",
    );
  } else if (persistenceRes.mode === "url_only") {
    const usesUrlSync =
      addedLines.includes("searchParams.set('status', 'unknown')") ||
      addedLines.includes('searchParams.set("status", "unknown")');
    const clearsUrlSync =
      addedLines.includes("searchParams.delete('status')") ||
      addedLines.includes('searchParams.delete("status")');
    const usesLocalStoragePersist =
      /\blocalStorage\s*\.\s*(?:setItem|getItem)\b/.test(addedLines) ||
      /\bwriteUncertainFilterToStorage\b|\breadUncertainFilterFromStorage\b/.test(addedLines);
    if (!usesUrlSync || !clearsUrlSync) {
      decisionFindings.push("Frozen decision url_only requires URL query persistence and URL deletion on clear, which is missing from candidate diff.");
    }
    if (usesLocalStoragePersist) {
      decisionFindings.push("Frozen decision url_only forbids localStorage persistence/resurrection found in candidate diff.");
    }
  } else {
    const writesUrlStatus =
      addedLines.includes("searchParams.set('status', 'unknown')") ||
      addedLines.includes('searchParams.set("status", "unknown")') ||
      /\bhistory\s*\.\s*(?:replaceState|pushState)\b/.test(addedLines);
    const usesLocalStorage =
      /\b(?:localStorage|storage)\s*\.\s*setItem\b/.test(addedLines) &&
      /\b(?:localStorage|storage)\s*\.\s*removeItem\b/.test(addedLines);
    if (writesUrlStatus) {
      decisionFindings.push("Frozen decision local_storage forbids writing filter status to URL or history state.");
    }
    if (!usesLocalStorage) {
      decisionFindings.push("Frozen decision local_storage requires setting and removing browser localStorage on toggle/clear.");
    }
  }

  if (!params.verificationReport.passed || !params.verificationReport.cleanReplayVerified || !params.verificationReport.protectedPathsUntouched) {
    findings.push("Programmatic verification report did not pass clean-copy replay and protection checks.");
  }
  findings.push(...constraintFindings, ...decisionFindings);

  const verCases = new Map(params.verificationReport.cases.map((item) => [item.criterionId, item]));
  const criteriaResults = params.requirement.acceptanceCriteria.map((ac) => {
    const id = ac.id.trim();
    const vc = verCases.get(id);
    if (decisionFindings.length > 0 && (id === "AC-2" || id === "AC-3")) {
      return {
        id,
        status: "fail" as const,
        evidence: `Reviewer diff audit rejected ${id} despite test output: ${decisionFindings.join(" ; ")}`,
      };
    }
    if (constraintFindings.length > 0 && id === "AC-4") {
      return {
        id,
        status: "fail" as const,
        evidence: `Reviewer constraint/scope audit rejected ${id} despite test output: ${constraintFindings.join(" ; ")}`,
      };
    }
    if (vc === undefined || !params.verificationReport.passed || !vc.passed) {
      return {
        id,
        status: "insufficient_evidence" as const,
        evidence: `No passing programmatic evidence for ${id}.`,
      };
    }
    return {
      id,
      status: "pass" as const,
      evidence: `Reviewer audited diff ${params.candidate.diffPath}, frozen decision, constraints, and programmatic case ${vc.caseId} under plan ${params.verificationPlanVersion}: ${vc.actual}`,
    };
  });

  const appliedDecisionSummary = (params.resolvedDecisions ?? []).length > 0
    ? ` Applied resolved decisions: ${(params.resolvedDecisions ?? []).map((item) => `${item.decisionId}=${item.chosenOption}`).join(", ")}.`
    : "";
  const approved = findings.length === 0 && criteriaResults.every((item) => item.status === "pass");
  return {
    approved,
    disposition: approved ? "approve" : "implementation_defect",
    findings,
    criteriaResults,
    summary: approved
      ? `Fresh-session Reviewer (${params.reviewerSessionId}) verified diff, constraints, frozen decision (${persistenceRes.kind === "resolved" ? persistenceRes.mode : "unknown"}), hard checks, and programmatic evidence for candidate ${params.candidate.candidateId} under plan ${params.verificationPlanVersion} (${params.independencePolicy}).${appliedDecisionSummary}`
      : `Fresh-session Reviewer (${params.reviewerSessionId}) rejected candidate ${params.candidate.candidateId} (green tests cannot override violations): ${findings.join(" ; ")}${appliedDecisionSummary}`,
  };
}

export function deriveIsolatedCommitMessage(requirement: string): string {
  if (requirement.includes("结果不确定") && requirement.includes("投递记录")) {
    return "feat: 支持筛选结果不确定的投递记录";
  }
  return `feat: ${requirement.replace(/\s+/g, " ").trim().slice(0, 48)}`;
}
