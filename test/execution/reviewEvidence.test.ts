import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  computeCandidateDigest, CURRENT_CANDIDATE_DIGEST_VERSION, evaluateCrossReviewFreshness,
  LEGACY_CANDIDATE_DIGEST_VERSION, readCrossReviewReport, runIndependentReview,
  runIndependentReviewForTest, validateReviewFreshness,
} from "../../src/roles/reviewRunner.js";
import { runAgentTaskForTest, runOfflineTask } from "../../src/orchestration/runner.js";
import { isCrossReviewReport, type CrossReviewReport, type RunReport } from "../../src/types.js";

import { runCliCommand } from "../helpers/cli.js";
import {
  FAKE_CLAUDE_SCRIPT, FAKE_CODEX_SCRIPT, makeFakeClaudeDeveloperProfile,
  makeFakeCodexReviewerProfile,
} from "../helpers/reviewFixture.js";

describe("V01-C1 Codex CLI Adapter, Read-Only Review & Cross-Model Independence", () => {
  it("R2 P1-1 Regression: inherits upstream developer block/failure status, distinguishes diagnostic review opinion from delivery eligibility, and prevents independent_session from bypassing upstream strict policies", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_DEV_SECRET: "FAKE_SECRET_R2_P1_1_DEV_11111",
      };
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R2_P1_1_REV_22222",
      };
      const relaxedReviewer = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const approveHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_MODE: "approve" },
          },
        },
      };

      // 1. Developer tests & clean replay ALL passed, BUT developer was blocked by strict model_unverified
      const blockedDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: true }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: devEnv,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(blockedDev.status, "blocked");
      assert.equal(blockedDev.failureCode, "model_unverified");
      assert.equal(blockedDev.candidateAssertions?.status, "passed");
      assert.equal(blockedDev.cleanReplayAssertions?.status, "passed");

      // Even under independent_session, Reviewer MUST NOT produce passed/delivery-eligible/reusable conclusion
      const reviewOfBlockedDev = await runIndependentReviewForTest(
        {
          reviewerProfile: relaxedReviewer,
          developerReportPath: blockedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(reviewOfBlockedDev.programmaticVerificationPassed, true);
      assert.equal(reviewOfBlockedDev.review?.verdict, "approve");
      assert.equal(reviewOfBlockedDev.developerStatus, "blocked");
      assert.equal(reviewOfBlockedDev.developerFailureCode, "model_unverified");
      assert.equal(reviewOfBlockedDev.deliveryEligible, false);
      assert.equal(reviewOfBlockedDev.status, "blocked");
      assert.equal(reviewOfBlockedDev.failureCode, "upstream_developer_blocked");
      assert.match(reviewOfBlockedDev.orchestratorDecision, /diagnostic review only; NOT delivery-eligible/i);
      assert.equal(isCrossReviewReport(reviewOfBlockedDev), true);

      const blockedReusability = await evaluateCrossReviewFreshness(reviewOfBlockedDev, {
        evidenceBaseDir,
      });
      assert.equal(blockedReusability.reusable, false);
      assert.equal(blockedReusability.failureCode, "upstream_developer_blocked");

      // 2. Developer tests & clean replay passed, BUT developer failed with invalid_text_response
      const failedTextDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: false }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: devEnv,
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_blank_text" },
          },
        },
      );
      assert.equal(failedTextDev.status, "failed");
      assert.equal(failedTextDev.failureCode, "invalid_text_response");
      assert.equal(failedTextDev.candidateAssertions?.status, "passed");

      const reviewOfFailedTextDev = await runIndependentReviewForTest(
        {
          reviewerProfile: relaxedReviewer,
          developerReportPath: failedTextDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(reviewOfFailedTextDev.review?.verdict, "approve");
      assert.equal(reviewOfFailedTextDev.developerStatus, "failed");
      assert.equal(reviewOfFailedTextDev.developerFailureCode, "invalid_text_response");
      assert.equal(reviewOfFailedTextDev.deliveryEligible, false);
      assert.equal(reviewOfFailedTextDev.status, "failed");
      assert.equal(reviewOfFailedTextDev.failureCode, "upstream_developer_not_passed");
      assert.equal(isCrossReviewReport(reviewOfFailedTextDev), true);

      const failedReusability = await evaluateCrossReviewFreshness(reviewOfFailedTextDev, {
        evidenceBaseDir,
      });
      assert.equal(failedReusability.reusable, false);
      assert.equal(failedReusability.failureCode, "upstream_developer_not_passed");

      // 3. Contradictory report claiming passed/deliveryEligible while developerStatus=blocked -> rejected
      const validDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const validReview = await runIndependentReviewForTest(
        {
          reviewerProfile: relaxedReviewer,
          developerReportPath: validDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(validReview.status, "passed");
      assert.equal(validReview.developerStatus, "passed");
      assert.equal(validReview.developerFailureCode, null);
      assert.equal(validReview.deliveryEligible, true);
      const validReuse = await evaluateCrossReviewFreshness(validReview, { evidenceBaseDir });
      assert.equal(validReuse.reusable, true);

      assert.equal(
        isCrossReviewReport({
          ...validReview,
          developerStatus: "blocked",
          developerFailureCode: "model_unverified",
        }),
        false,
      );
      assert.equal(
        isCrossReviewReport({
          ...reviewOfBlockedDev,
          deliveryEligible: true,
        }),
        false,
      );
    });
  });

  it("R2 P1-2 Regression: mandates complete frozen requirement and criteria on current passing reports, rejects stripping frozenAcceptanceCriteria with a single criterionResult, and allows read-only compatibility on historical reports without marking them reusable", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const passedReview = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R2_P1_2_REV_33333",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve" },
            },
          },
        },
      );
      assert.equal(passedReview.status, "passed");
      assert.equal(passedReview.candidateDigestVersion, CURRENT_CANDIDATE_DIGEST_VERSION);
      assert.ok(passedReview.frozenRequirementSummary !== undefined);
      assert.equal(passedReview.frozenAcceptanceCriteria?.length, 4);
      assert.equal(passedReview.review?.criteriaResults.length, 4);

      // Counterexample 1 (explicitly required): delete frozenAcceptanceCriteria and leave ONLY one criterionResult
      const strippedCriteriaRecord = { ...passedReview } as Record<string, unknown>;
      delete strippedCriteriaRecord["frozenAcceptanceCriteria"];
      strippedCriteriaRecord["review"] = {
        ...passedReview.review!,
        checkedCriteria: ["AC-1"],
        criteriaResults: [passedReview.review!.criteriaResults[0]!],
      };
      assert.equal(isCrossReviewReport(strippedCriteriaRecord), false);

      const tamperedId = "review-20261218-230000-stripped";
      const tamperedDir = path.join(evidenceBaseDir, tamperedId);
      await mkdir(tamperedDir, { recursive: true });
      await writeFile(
        path.join(tamperedDir, "report.json"),
        `${JSON.stringify(
          {
            ...strippedCriteriaRecord,
            reviewId: tamperedId,
            reviewer: { ...passedReview.reviewer, runId: tamperedId },
            evidence: {
              ...passedReview.evidence,
              reviewDir: tamperedId,
              reportPath: `${tamperedId}/report.json`,
              reviewerStdoutPath: `${tamperedId}/reviewer.stdout.log`,
              reviewerStderrPath: `${tamperedId}/reviewer.stderr.log`,
              reviewerPromptPath: `${tamperedId}/reviewer.prompt.txt`,
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await assert.rejects(() => readCrossReviewReport(tamperedId, evidenceBaseDir));

      // Counterexample 2: delete BOTH frozenAcceptanceCriteria and frozenRequirementSummary on a v2 report
      const strippedBothRecord = { ...strippedCriteriaRecord };
      delete strippedBothRecord["frozenRequirementSummary"];
      assert.equal(isCrossReviewReport(strippedBothRecord), false);

      // Counterexample 3: keep frozenAcceptanceCriteria (4 items) but truncate criteriaResults to 1 item
      assert.equal(
        isCrossReviewReport({
          ...passedReview,
          review: {
            ...passedReview.review!,
            criteriaResults: [passedReview.review!.criteriaResults[0]!],
          },
        }),
        false,
      );

      // Historical compatibility: legacy pre-v2 report lacking candidateDigestVersion, deliveryEligible,
      // frozenRequirementSummary, and frozenAcceptanceCriteria (with only 1 criterionResult) remains readable,
      // but MUST NEVER be treated as a reusable approval.
      const legacyId = "review-20261218-230001-legacy01";
      const legacyDir = path.join(evidenceBaseDir, legacyId);
      await mkdir(legacyDir, { recursive: true });
      const legacyReportObj: Record<string, unknown> = { ...passedReview };
      delete legacyReportObj["candidateDigestVersion"];
      delete legacyReportObj["deliveryEligible"];
      delete legacyReportObj["developerStatus"];
      delete legacyReportObj["developerFailureCode"];
      delete legacyReportObj["frozenRequirementSummary"];
      delete legacyReportObj["frozenAcceptanceCriteria"];
      legacyReportObj["reviewId"] = legacyId;
      legacyReportObj["reviewer"] = { ...passedReview.reviewer, runId: legacyId };
      legacyReportObj["review"] = {
        ...passedReview.review!,
        checkedCriteria: ["AC-1"],
        criteriaResults: [passedReview.review!.criteriaResults[0]!],
      };
      legacyReportObj["evidence"] = {
        ...passedReview.evidence,
        reviewDir: legacyId,
        reportPath: `${legacyId}/report.json`,
        reviewerStdoutPath: `${legacyId}/reviewer.stdout.log`,
        reviewerStderrPath: `${legacyId}/reviewer.stderr.log`,
        reviewerPromptPath: `${legacyId}/reviewer.prompt.txt`,
      };
      await writeFile(path.join(legacyDir, "report.json"), `${JSON.stringify(legacyReportObj, null, 2)}\n`, "utf8");

      assert.equal(isCrossReviewReport(legacyReportObj), true);
      const rereadLegacy = await readCrossReviewReport(legacyId, evidenceBaseDir);
      assert.equal(rereadLegacy.status, "passed");
      assert.equal(rereadLegacy.frozenAcceptanceCriteria, undefined);

      const legacyReusability = await evaluateCrossReviewFreshness(rereadLegacy, { evidenceBaseDir });
      assert.equal(legacyReusability.historicalStatus, "passed");
      assert.equal(legacyReusability.fresh, false);
      assert.equal(legacyReusability.reusable, false);

      const cliLegacyCheck = await runCliCommand([
        "report",
        legacyId,
        "--check-freshness",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliLegacyCheck.exitCode, 1);
      const parsedLegacyCli = JSON.parse(cliLegacyCheck.stdout) as {
        report: CrossReviewReport;
        reusability: { historicalStatus: string; fresh: boolean; reusable: boolean };
      };
      assert.equal(parsedLegacyCli.report.status, "passed");
      assert.equal(parsedLegacyCli.reusability.reusable, false);
    });
  });

  it("R2 P2-1 Regression: enforces per-case verifier evidence consistency (name, passed, expected, actual, message, summary, redactedStdout) during review and freshness checks without modifying or regenerating evidence", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R2_P2_1_REV_44444",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const sentinelFile = path.join(tempRoot, "r2-p2-1-must-not-spawn.json");

      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(devReport.status, "passed");

      const passedReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve" },
            },
          },
        },
      );
      assert.equal(passedReview.status, "passed");
      const initialReuse = await evaluateCrossReviewFreshness(passedReview, { evidenceBaseDir });
      assert.equal(initialReuse.reusable, true);

      const candidateVerifierAbsPath = path.join(evidenceBaseDir, devReport.evidence.candidateVerifierPath!);
      const baselineVerifierAbsPath = path.join(evidenceBaseDir, devReport.evidence.baselineVerifierPath!);
      const originalCandidateVerifierRaw = await readFile(candidateVerifierAbsPath, "utf8");

      const assertTamperRejected = async (label: string, mutatedRaw: string): Promise<void> => {
        await writeFile(candidateVerifierAbsPath, mutatedRaw, "utf8");
        const reviewRes = await runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReportPath: devReport.runId,
            independencePolicy: "independent_session",
            evidenceBaseDir,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
          },
          {
            adapterHooks: {
              fakeCliInvocation: {
                executable: process.execPath,
                prefixArgs: [FAKE_CODEX_SCRIPT],
                extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_CAPTURE_FILE: sentinelFile },
              },
            },
          },
        );
        assert.equal(reviewRes.status, "failed", `${label}: review must fail`);
        assert.equal(
          reviewRes.failureCode,
          "candidate_evidence_mismatch",
          `${label}: review must fail with candidate_evidence_mismatch`,
        );
        assert.equal(reviewRes.reviewerExecution, null, `${label}: reviewer must not launch`);

        const reuseRes = await evaluateCrossReviewFreshness(passedReview, { evidenceBaseDir });
        assert.equal(reuseRes.reusable, false, `${label}: freshness reuse must be blocked`);
        assert.equal(
          reuseRes.failureCode,
          "candidate_evidence_mismatch",
          `${label}: freshness must report candidate_evidence_mismatch`,
        );
        // Freshness check must NOT overwrite or regenerate the tampered evidence file
        assert.equal(await readFile(candidateVerifierAbsPath, "utf8"), mutatedRaw);
      };

      // 1. Tamper per-case actual value while preserving summary counts (4/4)
      const tamperedExpected = JSON.parse(originalCandidateVerifierRaw) as {
        result: { cases: Array<Record<string, unknown>> };
        redactedStdout: string;
      };
      tamperedExpected.result.cases[0]!["actual"] = "[\"TAMPERED\"]";
      await assertTamperRejected("case actual mismatch", JSON.stringify(tamperedExpected, null, 2));

      // 2. Tamper per-case identifier (name) while preserving summary counts
      const tamperedName = JSON.parse(originalCandidateVerifierRaw) as {
        result: { cases: Array<Record<string, unknown>> };
      };
      tamperedName.result.cases[0]!["name"] = "renamed_case_id";
      await assertTamperRejected("case name mismatch", JSON.stringify(tamperedName, null, 2));

      // 3. Per-case passed=false contradicts summary passedTests=4, failedTests=0
      const tamperedPassFlag = JSON.parse(originalCandidateVerifierRaw) as {
        result: { cases: Array<Record<string, unknown>> };
      };
      tamperedPassFlag.result.cases[0]!["passed"] = false;
      await assertTamperRejected(
        "case passed contradicts summary",
        JSON.stringify(tamperedPassFlag, null, 2),
      );

      // 4. Tamper redactedStdout payload while keeping result intact
      const tamperedStdout = JSON.parse(originalCandidateVerifierRaw) as {
        redactedStdout: string;
      };
      const parsedStdout = JSON.parse(tamperedStdout.redactedStdout) as {
        cases: Array<Record<string, unknown>>;
      };
      parsedStdout.cases[0]!["expected"] = "[\"FORGED_STDOUT\"]";
      tamperedStdout.redactedStdout = `${JSON.stringify(parsedStdout)}\n`;
      await assertTamperRejected(
        "redactedStdout case mismatch",
        JSON.stringify(tamperedStdout, null, 2),
      );

      // 5. Corrupted (non-JSON) verifier evidence file
      await assertTamperRejected("corrupted verifier JSON", "{corrupted-json");

      // 6. Restore candidate-verifier.json and delete baseline-verifier.json -> freshness refuses reuse and does NOT recreate file
      await writeFile(candidateVerifierAbsPath, originalCandidateVerifierRaw, "utf8");
      await rm(baselineVerifierAbsPath);
      const missingBaselineReuse = await evaluateCrossReviewFreshness(passedReview, {
        evidenceBaseDir,
      });
      assert.equal(missingBaselineReuse.reusable, false);
      assert.equal(missingBaselineReuse.failureCode, "candidate_evidence_mismatch");
      await assert.rejects(() => access(baselineVerifierAbsPath), /ENOENT/);
      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("R2 P2-2 Regression: computes deterministic canonical structured candidate digest, distinguishes delimiter/description/verificationMethod/optional-field boundaries, and rejects legacy v1 digests as valid v2 digests", async () => {
    const baseDiff = "diff --git a/src/tags.mjs b/src/tags.mjs\n+export const ok = true;\n";

    // 1. Deterministic regardless of allowedPaths order
    const dOrderA = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs", "src/index.mjs"],
      diffText: baseDiff,
      requirementSummary: "Filter empty tags.",
      acceptanceCriteria: [
        { id: "AC-1", description: "Filters empty tags", verificationMethod: "Independent assertions" },
      ],
    });
    const dOrderB = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/index.mjs", "src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Filter empty tags.",
      acceptanceCriteria: [
        { id: "AC-1", description: "Filters empty tags", verificationMethod: "Independent assertions" },
      ],
    });
    assert.equal(dOrderA, dOrderB);
    assert.match(dOrderA, /^[a-f0-9]{64}$/);

    // 2. No colon-delimiter collision between description and verificationMethod
    const dColonInDesc = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "foo:bar" }],
    });
    const dSplitMethod = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "foo", verificationMethod: "bar" }],
    });
    assert.notEqual(dColonInDesc, dSplitMethod);

    // 3. No newline/field-boundary collision between diffText and requirementSummary
    const dDiffInject = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: "a\nreq:injected",
    });
    const dSeparateReq = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: "a",
      requirementSummary: "injected",
    });
    assert.notEqual(dDiffInject, dSeparateReq);

    // 4. Optional field semantics & verificationMethod/description changes all produce distinct digests
    const dMethodUndefined = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "Desc" }],
    });
    const dMethodEmpty = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [{ id: "AC-1", description: "Desc", verificationMethod: "" }],
    });
    const dMethodTests = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [
        { id: "AC-1", description: "Desc", verificationMethod: "Independent assertions" },
      ],
    });
    const dMethodDiffScan = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [
        { id: "AC-1", description: "Desc", verificationMethod: "Workspace diff scan" },
      ],
    });
    const dDescChanged = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "Req",
      acceptanceCriteria: [
        { id: "AC-1", description: "Desc updated", verificationMethod: "Independent assertions" },
      ],
    });
    assert.equal(
      new Set([dMethodUndefined, dMethodEmpty, dMethodTests, dMethodDiffScan, dDescChanged]).size,
      5,
    );

    const dReqUndefined = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
    });
    const dReqEmpty = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      requirementSummary: "",
    });
    const dAcEmpty = computeCandidateDigest({
      developerRunId: "run-20261218-230000-00000001",
      allowedPaths: ["src/tags.mjs"],
      diffText: baseDiff,
      acceptanceCriteria: [],
    });
    assert.equal(new Set([dReqUndefined, dReqEmpty, dAcEmpty]).size, 3);

    // 5. Digest format versioning: legacy v1 string-concatenation digest MUST differ from v2 and MUST NOT validate as v2
    const legacyV1Digest = createHash("sha256")
      .update("developerRunId:run-20261218-230000-00000001\n")
      .update("allowedPaths:src/tags.mjs\n")
      .update("diff:\n")
      .update(baseDiff)
      .update("\n")
      .update("req:Req\n")
      .update("ac:AC-1:Desc:Independent assertions\n")
      .digest("hex");
    assert.notEqual(dMethodTests, legacyV1Digest);

    const v1Freshness = validateReviewFreshness(
      { candidateDigest: legacyV1Digest, candidateDigestVersion: LEGACY_CANDIDATE_DIGEST_VERSION },
      legacyV1Digest,
    );
    assert.equal(v1Freshness.fresh, false);
    assert.equal(v1Freshness.failureCode, "stale_review_candidate_changed");

    const missingVersionFreshness = validateReviewFreshness(
      { candidateDigest: dMethodTests },
      dMethodTests,
    );
    assert.equal(missingVersionFreshness.fresh, false);
    assert.equal(missingVersionFreshness.failureCode, "stale_review_candidate_changed");

    const v2Freshness = validateReviewFreshness(
      { candidateDigest: dMethodTests, candidateDigestVersion: CURRENT_CANDIDATE_DIGEST_VERSION },
      dMethodTests,
    );
    assert.equal(v2Freshness.fresh, true);
    assert.equal(v2Freshness.failureCode, null);
  });

  it("R3 P1 Regression: unifies persisted evidence verification across developerReportPath and in-memory developerReport + developerDiffText entries, rejects missing evidenceBaseDir and parameter-bypass attempts", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R3_P1_REV_11111",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const sentinelFile = path.join(tempRoot, "r3-p1-must-not-spawn.json");
      const approveHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_MODE: "approve" },
          },
        },
      };
      const noSpawnHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_CAPTURE_FILE: sentinelFile },
          },
        },
      };

      // Produce a valid persisted developer run
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      assert.equal(devReport.status, "passed");
      const diffAbsPath = path.join(evidenceBaseDir, devReport.evidence.diffPath!);
      const diffText = await readFile(diffAbsPath, "utf8");

      // 1. Positive: File-path entry passes with deliveryEligible=true and reusable=true
      const pathReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devReport.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(pathReview.status, "passed");
      assert.equal(pathReview.deliveryEligible, true);
      const pathReuse = await evaluateCrossReviewFreshness(pathReview, {
        evidenceBaseDir,
        developerReportPath: devReport.runId,
      });
      assert.equal(pathReuse.fresh, true);
      assert.equal(pathReuse.reusable, true);

      // 2. Positive: In-memory developerReport + developerDiffText with valid persisted evidenceBaseDir
      //    runs identical persisted verification and passes with deliveryEligible=true and reusable=true
      const memReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devReport,
          developerDiffText: diffText,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        approveHooks,
      );
      assert.equal(memReview.status, "passed");
      assert.equal(memReview.deliveryEligible, true);
      assert.equal(memReview.evidence.developerReportPath, devReport.evidence.reportPath);
      assert.equal(memReview.evidence.candidateDiffPath, devReport.evidence.diffPath);
      const memReuse = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir,
        developerReport: devReport,
        developerDiffText: diffText,
      });
      assert.equal(memReuse.fresh, true);
      assert.equal(memReuse.reusable, true);

      // 3. Negative: Missing evidenceBaseDir for BOTH file-path and in-memory entries -> never deliveryEligible or reusable
      const missingBaseForFreshness = path.join(tempRoot, "nonexistent-evidence-freshness");
      const missingFreshMem = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir: missingBaseForFreshness,
        developerReport: devReport,
        developerDiffText: diffText,
      });
      assert.equal(missingFreshMem.fresh, false);
      assert.equal(missingFreshMem.reusable, false);
      assert.equal(missingFreshMem.failureCode, "candidate_evidence_mismatch");

      const missingFreshPath = await evaluateCrossReviewFreshness(pathReview, {
        evidenceBaseDir: missingBaseForFreshness,
        developerReportPath: devReport.runId,
      });
      assert.equal(missingFreshPath.fresh, false);
      assert.equal(missingFreshPath.reusable, false);
      assert.equal(missingFreshPath.failureCode, "candidate_evidence_mismatch");
      await assert.rejects(() => access(missingBaseForFreshness), /ENOENT/);

      const missingBaseForPathReview = path.join(tempRoot, "nonexistent-evidence-path-review");
      await assert.rejects(() =>
        runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReportPath: devReport.runId,
            independencePolicy: "independent_session",
            evidenceBaseDir: missingBaseForPathReview,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
          },
          noSpawnHooks,
        ),
      );
      await assert.rejects(() => access(missingBaseForPathReview), /ENOENT/);

      const missingBaseForMemReview = path.join(tempRoot, "nonexistent-evidence-mem-review");
      const missingMemReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devReport,
          developerDiffText: diffText,
          independencePolicy: "independent_session",
          evidenceBaseDir: missingBaseForMemReview,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        noSpawnHooks,
      );
      assert.equal(missingMemReview.status, "failed");
      assert.equal(missingMemReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(missingMemReview.deliveryEligible, false);
      assert.equal(missingMemReview.reviewerExecution, null);

      // 4. Negative: In-memory developerReport + developerDiffText MUST NOT skip persisted verifier check
      const candidateVerifierAbsPath = path.join(
        evidenceBaseDir,
        devReport.evidence.candidateVerifierPath!,
      );
      const originalCandidateVerifier = await readFile(candidateVerifierAbsPath, "utf8");
      const tamperedVerifier = JSON.parse(originalCandidateVerifier) as {
        result: { cases: Array<Record<string, unknown>> };
      };
      tamperedVerifier.result.cases[0]!["actual"] = "[\"TAMPERED_IN_MEM_BYPASS_TEST\"]";
      await writeFile(candidateVerifierAbsPath, JSON.stringify(tamperedVerifier, null, 2), "utf8");
      try {
        const memTamperedReview = await runIndependentReviewForTest(
          {
            reviewerProfile,
            developerReport: devReport,
            developerDiffText: diffText,
            independencePolicy: "independent_session",
            evidenceBaseDir,
            explicitRealExecutionAuthorized: true,
            reviewerEnvSource: reviewerEnv,
          },
          noSpawnHooks,
        );
        assert.equal(memTamperedReview.status, "failed");
        assert.equal(memTamperedReview.failureCode, "candidate_evidence_mismatch");
        assert.equal(memTamperedReview.deliveryEligible, false);
        assert.equal(memTamperedReview.reviewerExecution, null);

        const memTamperedReuse = await evaluateCrossReviewFreshness(memReview, {
          evidenceBaseDir,
          developerReport: devReport,
          developerDiffText: diffText,
        });
        assert.equal(memTamperedReuse.reusable, false);
        assert.equal(memTamperedReuse.failureCode, "candidate_evidence_mismatch");
      } finally {
        await writeFile(candidateVerifierAbsPath, originalCandidateVerifier, "utf8");
      }

      // 5. Negative: Parameter-bypass attempts (forged in-memory report, mismatched developerDiffText,
      //    invalid RunReport schema, forged workspaceSnapshot, formal runIndependentReview)
      const mismatchedDiffReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devReport,
          developerDiffText: `${diffText}\n# forged in-memory diff\n`,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        noSpawnHooks,
      );
      assert.equal(mismatchedDiffReview.status, "failed");
      assert.equal(mismatchedDiffReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(mismatchedDiffReview.deliveryEligible, false);
      assert.equal(mismatchedDiffReview.reviewerExecution, null);

      const blockedDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: true }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_DEV_SECRET: "FAKE_SECRET_R3_P1_DEV_22222",
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(blockedDev.status, "blocked");
      const forgedInMemoryPassed: RunReport = {
        ...blockedDev,
        status: "passed",
        failureCode: null,
        sanitizedError: null,
      };
      const forgedMemReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: forgedInMemoryPassed,
          developerDiffText: await readFile(path.join(evidenceBaseDir, blockedDev.evidence.diffPath!), "utf8"),
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        noSpawnHooks,
      );
      assert.equal(forgedMemReview.status, "failed");
      assert.equal(forgedMemReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(forgedMemReview.deliveryEligible, false);
      assert.equal(forgedMemReview.reviewerExecution, null);

      // Invalid RunReport schema passed in-memory is rejected identically to invalid JSON file
      const invalidInMemoryReport = { ...devReport, status: "passed", candidateAssertions: null } as unknown as RunReport;
      await assert.rejects(
        () =>
          runIndependentReview({
            reviewerProfile,
            developerReport: invalidInMemoryReport,
            developerDiffText: diffText,
            evidenceBaseDir,
            explicitRealExecutionAuthorized: false,
          }),
        /not a valid SoloForge RunReport/i,
      );
      const invalidFreshness = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir,
        developerReport: invalidInMemoryReport,
        developerDiffText: diffText,
      });
      assert.equal(invalidFreshness.reusable, false);
      assert.equal(invalidFreshness.failureCode, "candidate_evidence_mismatch");

      // Forged workspaceSnapshot passed to evaluateCrossReviewFreshness cannot bypass clean replay
      const forgedSnapReuse = await evaluateCrossReviewFreshness(memReview, {
        evidenceBaseDir,
        developerReport: devReport,
        developerDiffText: diffText,
        workspaceSnapshot: {
          rootRealPath: tempRoot,
          files: new Map([["src/tags.mjs", "export function removeEmptyTags() { return []; }\n"]]),
          symlinkViolations: [],
        },
      });
      assert.equal(forgedSnapReuse.reusable, false);
      assert.equal(forgedSnapReuse.failureCode, "candidate_evidence_mismatch");

      // Formal runIndependentReview rejects unauthorized execution & never launches reviewer
      const formalBlocked = await runIndependentReview({
        reviewerProfile,
        developerReport: devReport,
        developerDiffText: diffText,
        evidenceBaseDir: path.join(tempRoot, "nonexistent-formal-dir"),
        explicitRealExecutionAuthorized: false,
      });
      assert.equal(formalBlocked.status, "blocked");
      assert.equal(formalBlocked.failureCode, "real_execution_unauthorized");
      assert.equal(formalBlocked.deliveryEligible, false);
      assert.equal(formalBlocked.reviewerExecution, null);

      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("R3 P2 Regression: re-verifies upstream developer status, candidate patch, and persisted verifier evidence before final approval without re-invoking the model or regenerating evidence", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_R3_P2_REV_33333",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const approveAdapterHooks = {
        fakeCliInvocation: {
          executable: process.execPath,
          prefixArgs: [FAKE_CODEX_SCRIPT],
          extraEnv: { FAKE_CODEX_MODE: "approve" },
        },
      };

      // 1. Mid-review verifier evidence loss (candidate-verifier.json deleted during review)
      const devLoss = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const lossVerifierAbsPath = path.join(evidenceBaseDir, devLoss.evidence.candidateVerifierPath!);
      const lossReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devLoss.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async () => {
            await rm(lossVerifierAbsPath);
          },
        },
      );
      assert.equal(lossReview.status, "failed");
      assert.equal(lossReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(lossReview.deliveryEligible, false);
      assert.equal(lossReview.reviewer.usage.cliLaunchCount, 1);
      // Must NOT regenerate deleted evidence
      await assert.rejects(() => access(lossVerifierAbsPath), /ENOENT/);

      // 2. Mid-review verifier test case detail tampering (cases[0].actual changed, counts still 4/4)
      const devCaseTamper = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const tamperVerifierAbsPath = path.join(
        evidenceBaseDir,
        devCaseTamper.evidence.candidateVerifierPath!,
      );
      let mutatedVerifierRaw = "";
      const tamperReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devCaseTamper.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async () => {
            const parsed = JSON.parse(await readFile(tamperVerifierAbsPath, "utf8")) as {
              result: { cases: Array<Record<string, unknown>> };
            };
            parsed.result.cases[0]!["actual"] = "[\"TAMPERED_MID_REVIEW\"]";
            mutatedVerifierRaw = JSON.stringify(parsed, null, 2);
            await writeFile(tamperVerifierAbsPath, mutatedVerifierRaw, "utf8");
          },
        },
      );
      assert.equal(tamperReview.status, "failed");
      assert.equal(tamperReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(tamperReview.deliveryEligible, false);
      assert.equal(tamperReview.reviewer.usage.cliLaunchCount, 1);
      assert.equal(await readFile(tamperVerifierAbsPath, "utf8"), mutatedVerifierRaw);

      // 3. Mid-review candidate patch (workspace.diff) deletion
      const devDiffLoss = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const diffLossAbsPath = path.join(evidenceBaseDir, devDiffLoss.evidence.diffPath!);
      const diffLossReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devDiffLoss.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async () => {
            await rm(diffLossAbsPath);
          },
        },
      );
      assert.equal(diffLossReview.status, "failed");
      assert.equal(diffLossReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(diffLossReview.deliveryEligible, false);
      assert.equal(diffLossReview.reviewer.usage.cliLaunchCount, 1);
      await assert.rejects(() => access(diffLossAbsPath), /ENOENT/);

      // 4. Mid-review upstream developer status change: passed -> blocked (model_unverified)
      const devStatusBlock = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const blockReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devStatusBlock.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async ({ developerReportAbsPath }) => {
            assert.ok(developerReportAbsPath !== null);
            const parsed = JSON.parse(await readFile(developerReportAbsPath, "utf8")) as Record<string, unknown>;
            parsed["status"] = "blocked";
            parsed["failureCode"] = "model_unverified";
            parsed["sanitizedError"] = "Upstream developer run blocked during review.";
            await writeFile(developerReportAbsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          },
        },
      );
      assert.equal(blockReview.status, "blocked");
      assert.equal(blockReview.failureCode, "upstream_developer_blocked");
      assert.equal(blockReview.developerStatus, "blocked");
      assert.equal(blockReview.developerFailureCode, "model_unverified");
      assert.equal(blockReview.deliveryEligible, false);
      assert.equal(blockReview.review?.verdict, "approve");
      assert.equal(blockReview.reviewer.usage.cliLaunchCount, 1);
      assert.equal(isCrossReviewReport(blockReview), true);
      const blockReuse = await evaluateCrossReviewFreshness(blockReview, { evidenceBaseDir });
      assert.equal(blockReuse.reusable, false);

      // 5. Mid-review upstream developer status change: passed -> failed (invalid_text_response)
      const devStatusFail = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const failReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devStatusFail.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async ({ developerReportAbsPath }) => {
            assert.ok(developerReportAbsPath !== null);
            const parsed = JSON.parse(await readFile(developerReportAbsPath, "utf8")) as Record<string, unknown>;
            parsed["status"] = "failed";
            parsed["failureCode"] = "invalid_text_response";
            parsed["sanitizedError"] = "Upstream developer text validation failed.";
            await writeFile(developerReportAbsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          },
        },
      );
      assert.equal(failReview.status, "failed");
      assert.equal(failReview.failureCode, "upstream_developer_not_passed");
      assert.equal(failReview.developerStatus, "failed");
      assert.equal(failReview.developerFailureCode, "invalid_text_response");
      assert.equal(failReview.deliveryEligible, false);
      assert.equal(failReview.reviewer.usage.cliLaunchCount, 1);
      assert.equal(isCrossReviewReport(failReview), true);

      // 6. Mid-review upstream report deletion when invoked via IN-MEMORY developerReport + developerDiffText entry
      const devMemDelete = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const memDiffText = await readFile(
        path.join(evidenceBaseDir, devMemDelete.evidence.diffPath!),
        "utf8",
      );
      const memReportAbsPath = path.join(evidenceBaseDir, devMemDelete.evidence.reportPath);
      const memDeleteReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReport: devMemDelete,
          developerDiffText: memDiffText,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        {
          adapterHooks: approveAdapterHooks,
          beforeReviewFinalize: async ({ developerReportAbsPath }) => {
            assert.equal(developerReportAbsPath, memReportAbsPath);
            await rm(memReportAbsPath);
          },
        },
      );
      assert.equal(memDeleteReview.status, "failed");
      assert.equal(memDeleteReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(memDeleteReview.deliveryEligible, false);
      assert.equal(memDeleteReview.reviewer.usage.cliLaunchCount, 1);
      await assert.rejects(() => access(memReportAbsPath), /ENOENT/);

      // 7. Positive control: normal untouched evidence passes final pre-approval re-verification with single model launch
      const devClean = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const cleanReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: devClean.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        { adapterHooks: approveAdapterHooks },
      );
      assert.equal(cleanReview.status, "passed");
      assert.equal(cleanReview.deliveryEligible, true);
      assert.equal(cleanReview.reviewer.usage.cliLaunchCount, 1);
      const cleanReuse = await evaluateCrossReviewFreshness(cleanReview, { evidenceBaseDir });
      assert.equal(cleanReuse.fresh, true);
      assert.equal(cleanReuse.reusable, true);
    });
  });
});
