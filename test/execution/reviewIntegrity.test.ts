import { withTempDir } from "../helpers/tempDir.js";
import assert from "node:assert/strict";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { runDesignAnalysisForTest } from "../../src/roles/designRunner.js";
import { loadExecutionProfileFromFile, type ExecutionProfile } from "../../src/config/executionConfig.js";
import { MockAdapter } from "../../src/adapters/mockAdapter.js";
import {
  evaluateCrossReviewFreshness, readCrossReviewReport, REVIEW_OUTPUT_JSON_SCHEMA,
  runIndependentReviewForTest,
} from "../../src/roles/reviewRunner.js";
import { readRunReport, runAgentTaskForTest, runOfflineTask } from "../../src/orchestration/runner.js";
import { createDisposableFixture, cleanupDisposableFixture } from "../../src/scenarios/fixture.js";
import { isCrossReviewReport, isDesignReport, type CrossReviewReport, type DesignReport } from "../../src/types.js";

import { runCliCommand } from "../helpers/cli.js";
import {
  FAKE_CLAUDE_SCRIPT, FAKE_CODEX_SCRIPT, CODEX_DESIGNER_EXAMPLE_CONFIG, REVIEW_EXAMPLE_REPORT,
  DESIGN_EXAMPLE_REPORT, makeFakeClaudeDeveloperProfile, makeFakeCodexReviewerProfile,
} from "../helpers/reviewFixture.js";

describe("V01-C1 Codex CLI Adapter, Read-Only Review & Cross-Model Independence", () => {
  it("P1-1 Regression: binds verified candidate patch & snapshot digests, rejects empty/tampered/missing/forged evidence, and keeps historical reports readable without impersonating bound evidence", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P1_1_KEY_11111",
      };
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const sentinelFile = path.join(tempRoot, "p1-1-must-not-spawn.json");
      const reviewerHooks = {
        adapterHooks: {
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CODEX_SCRIPT],
            extraEnv: {
              FAKE_CODEX_MODE: "approve",
              FAKE_CODEX_CAPTURE_FILE: sentinelFile,
            },
          },
        },
      };

      // Positive: Developer run persists candidateArtifact digests bound to verified patch & snapshot
      const devReport = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile(),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_DEV_SECRET: "FAKE_SECRET_P1_1_DEV_22222",
          },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(devReport.status, "passed");
      assert.ok(devReport.candidateArtifact !== undefined && devReport.candidateArtifact !== null);
      assert.match(devReport.candidateArtifact.diffSha256, /^[a-f0-9]{64}$/);
      assert.match(devReport.candidateArtifact.candidateSnapshotSha256, /^[a-f0-9]{64}$/);
      assert.equal(devReport.candidateArtifact.verifiedByCandidateAssertions, true);
      assert.equal(devReport.candidateArtifact.verifiedByCleanReplay, true);

      // 1. Negative: Empty workspace.diff -> rejected before reviewer launch
      const emptyDiffDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      await writeFile(path.join(evidenceBaseDir, emptyDiffDev.evidence.diffPath!), "", "utf8");
      const emptyDiffReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: emptyDiffDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(emptyDiffReview.status, "failed");
      assert.equal(emptyDiffReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(emptyDiffReview.reviewerExecution, null);

      // 2. Negative: Replaced/tampered workspace.diff -> SHA-256 mismatch rejected before reviewer launch
      const tamperedDiffDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const origDiff = await readFile(path.join(evidenceBaseDir, tamperedDiffDev.evidence.diffPath!), "utf8");
      await writeFile(
        path.join(evidenceBaseDir, tamperedDiffDev.evidence.diffPath!),
        `${origDiff}\n# tampered after verification\n`,
        "utf8",
      );
      const tamperedDiffReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: tamperedDiffDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(tamperedDiffReview.status, "failed");
      assert.equal(tamperedDiffReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(tamperedDiffReview.reviewerExecution, null);

      // 3. Negative: Missing candidate-verifier.json evidence file -> rejected before reviewer launch
      const missingEvidenceDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      await rm(path.join(evidenceBaseDir, missingEvidenceDev.evidence.candidateVerifierPath!));
      const missingEvidenceReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: missingEvidenceDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(missingEvidenceReview.status, "failed");
      assert.equal(missingEvidenceReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(missingEvidenceReview.reviewerExecution, null);

      // 4. Negative: Forged report.json + workspace.diff swapping a passing candidate for a broken patch
      //    with updated SHA-256 digests -> pre-review clean-copy re-verification catches it!
      const forgedDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const brokenDev = await runOfflineTask({ scenario: "wrong_implementation", evidenceBaseDir });
      const brokenDiff = await readFile(path.join(evidenceBaseDir, brokenDev.evidence.diffPath!), "utf8");
      await writeFile(path.join(evidenceBaseDir, forgedDev.evidence.diffPath!), brokenDiff, "utf8");
      const forgedReportPath = path.join(evidenceBaseDir, forgedDev.evidence.reportPath);
      const forgedReportJson = JSON.parse(await readFile(forgedReportPath, "utf8")) as Record<string, unknown>;
      forgedReportJson["candidateArtifact"] = {
        ...(forgedDev.candidateArtifact!),
        diffSha256: brokenDev.candidateArtifact!.diffSha256,
        candidateSnapshotSha256: brokenDev.candidateArtifact!.candidateSnapshotSha256,
      };
      await writeFile(forgedReportPath, `${JSON.stringify(forgedReportJson, null, 2)}\n`, "utf8");
      const forgedReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: forgedDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(forgedReview.status, "failed");
      assert.equal(forgedReview.failureCode, "clean_replay_failed");
      assert.equal(forgedReview.reviewerExecution, null);

      // 5. Negative: Historical report without candidateArtifact remains readable via readRunReport,
      //    but MUST NOT impersonate bound candidate evidence during review
      const historicalDev = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const historicalReportPath = path.join(evidenceBaseDir, historicalDev.evidence.reportPath);
      const historicalJson = JSON.parse(await readFile(historicalReportPath, "utf8")) as Record<string, unknown>;
      delete historicalJson["candidateArtifact"];
      await writeFile(historicalReportPath, `${JSON.stringify(historicalJson, null, 2)}\n`, "utf8");
      const rereadHistorical = await readRunReport(historicalDev.runId, evidenceBaseDir);
      assert.equal(rereadHistorical.status, "passed");
      assert.equal(rereadHistorical.candidateArtifact, undefined);
      const historicalReview = await runIndependentReviewForTest(
        {
          reviewerProfile,
          developerReportPath: historicalDev.runId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: reviewerEnv,
        },
        reviewerHooks,
      );
      assert.equal(historicalReview.status, "failed");
      assert.equal(historicalReview.failureCode, "candidate_evidence_mismatch");
      assert.equal(historicalReview.reviewerExecution, null);

      // Verify reviewer process was never launched for any rejected pre-review candidate check
      await assert.rejects(() => access(sentinelFile), /ENOENT/);
    });
  });

  it("P1-2 Regression: mandates complete 1-to-1 criteriaResults coverage and rejects missing, partial, duplicate, unknown, blank-evidence, fail, or unverified criteria", async () => {
    await withTempDir(async (tempRoot) => {
      // Schema contract check: criteriaResults MUST be required
      const requiredFields = REVIEW_OUTPUT_JSON_SCHEMA["required"] as readonly string[];
      assert.ok(requiredFields.includes("criteriaResults"));

      const evidenceBaseDir = path.join(tempRoot, "runs");
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const reviewerProfile = makeFakeCodexReviewerProfile({ strictModelVerification: false });
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P1_2_KEY_33333",
      };

      const runMode = async (mode: string) =>
        runIndependentReviewForTest(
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
                extraEnv: { FAKE_CODEX_MODE: mode },
              },
            },
          },
        );

      // Positive: complete 1-to-1 AC-1..AC-4 with pass + non-empty evidence -> passed
      const okReview = await runMode("approve_with_criteria_results");
      assert.equal(okReview.status, "passed");
      assert.equal(okReview.failureCode, null);
      assert.equal(okReview.review?.criteriaResults.length, 4);

      // Negative cases: missing, partial, duplicate, unknown, blank evidence -> invalid_review_output
      for (const badMode of [
        "approve_missing_criteria_results",
        "approve_partial_criteria",
        "approve_duplicate_criteria",
        "approve_unknown_criterion",
        "approve_empty_evidence",
      ]) {
        const res = await runMode(badMode);
        assert.equal(res.status, "failed", `Mode ${badMode} must fail`);
        assert.equal(
          res.failureCode,
          "invalid_review_output",
          `Mode ${badMode} must fail with invalid_review_output`,
        );
      }

      // Negative: any criterion marked fail while verdict=approve -> review_changes_requested
      const failRes = await runMode("approve_with_failed_criterion");
      assert.equal(failRes.status, "failed");
      assert.equal(failRes.failureCode, "review_changes_requested");

      // Negative: any criterion marked unverified while verdict=approve -> review_criteria_unverified
      const unverifiedRes = await runMode("approve_unverified_criterion");
      assert.equal(unverifiedRes.status, "failed");
      assert.equal(unverifiedRes.failureCode, "review_criteria_unverified");
    });
  });

  it("P1-3 Regression: enforces unified model identity policy across Designer, Developer, and Reviewer without letting independent_session override strictModelVerification", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const strictDesignerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: true },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const relaxedDesignerProfile: ExecutionProfile = {
        ...strictDesignerProfile,
        model: { ...strictDesignerProfile.model, strictModelVerification: false },
      };
      const designerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_P1_3_DES_44444",
      };
      const reviewerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P1_3_REV_55555",
      };

      // 1. Designer strictModelVerification=true blocks fake_cli (simulated_unverified) -> model_unverified
      const strictFakeDesigner = await runDesignAnalysisForTest(
        {
          designerProfile: strictDesignerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready", FAKE_CODEX_RETURNED_MODEL: "gpt-5.3-codex" },
            },
          },
        },
      );
      assert.equal(strictFakeDesigner.status, "blocked");
      assert.equal(strictFakeDesigner.designReadiness, "not_ready");
      assert.equal(strictFakeDesigner.failureCode, "model_unverified");
      assert.equal(strictFakeDesigner.designer.executionMode, "fake_cli");
      assert.equal(strictFakeDesigner.designer.model.verificationStatus, "simulated_unverified");

      // 2. Designer alias_mismatch ALWAYS fails with model_mismatch even when strictModelVerification=false
      const mismatchDesigner = await runDesignAnalysisForTest(
        {
          designerProfile: relaxedDesignerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready", FAKE_CODEX_RETURNED_MODEL: "claude-sonnet-4" },
            },
          },
        },
      );
      assert.equal(mismatchDesigner.status, "failed");
      assert.equal(mismatchDesigner.designReadiness, "not_ready");
      assert.equal(mismatchDesigner.failureCode, "model_mismatch");
      assert.equal(mismatchDesigner.designer.model.verificationStatus, "alias_mismatch");

      // 3. Developer strictModelVerification=true blocks fake_cli (simulated_unverified) -> model_unverified
      const strictFakeDev = await runAgentTaskForTest(
        {
          profile: makeFakeClaudeDeveloperProfile({ strictModelVerification: true }),
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
        },
        {
          envSource: { PATH: process.env["PATH"] ?? "", SOLOFORGE_DEV_SECRET: "FAKE_SECRET_P1_3_DEV_66666" },
          fakeCliInvocation: {
            executable: process.execPath,
            prefixArgs: [FAKE_CLAUDE_SCRIPT],
            extraEnv: { FAKE_CLAUDE_MODE: "fix_valid_verified" },
          },
        },
      );
      assert.equal(strictFakeDev.status, "blocked");
      assert.equal(strictFakeDev.failureCode, "model_unverified");
      assert.equal(strictFakeDev.model?.verificationStatus, "simulated_unverified");

      // 4. Reviewer strictModelVerification=true with independent_session MUST STILL block fake_cli -> model_unverified
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const strictFakeReviewer = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: true }),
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
              extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_RETURNED_MODEL: "gpt-5.3-codex" },
            },
          },
        },
      );
      assert.equal(strictFakeReviewer.status, "blocked");
      assert.equal(strictFakeReviewer.failureCode, "model_unverified");
      assert.equal(strictFakeReviewer.reviewer.executionMode, "fake_cli");
      assert.equal(strictFakeReviewer.reviewer.model.verificationStatus, "simulated_unverified");

      // 5. Reviewer alias_mismatch ALWAYS fails with model_mismatch even under independent_session + strict=false
      const mismatchReviewer = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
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
              extraEnv: { FAKE_CODEX_MODE: "approve", FAKE_CODEX_RETURNED_MODEL: "gemini-2.5-pro" },
            },
          },
        },
      );
      assert.equal(mismatchReviewer.status, "failed");
      assert.equal(mismatchReviewer.failureCode, "model_mismatch");
      assert.equal(mismatchReviewer.reviewer.model.verificationStatus, "alias_mismatch");
    });
  });

  it("P2-1 Regression: evaluates review freshness vs historical status across code/patch/requirement/criteria changes and rejects contradictory reports", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const designReport = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_P2_1_DES_77777",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready" },
            },
          },
        },
      );
      assert.equal(designReport.status, "passed");

      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const reviewReport = await runIndependentReviewForTest(
        {
          reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
          developerReportPath: devReport.runId,
          designReportPath: designReport.designId,
          independencePolicy: "independent_session",
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          reviewerEnvSource: {
            PATH: process.env["PATH"] ?? "",
            SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P2_1_REV_88888",
          },
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "approve_with_criteria_results" },
            },
          },
        },
      );
      assert.equal(reviewReport.status, "passed");

      // 1. Positive: Unchanged candidate + frozen design -> fresh & reusable (API + CLI --check-freshness)
      const freshNow = await evaluateCrossReviewFreshness(reviewReport, { evidenceBaseDir });
      assert.equal(freshNow.historicalStatus, "passed");
      assert.equal(freshNow.fresh, true);
      assert.equal(freshNow.reusable, true);
      assert.equal(freshNow.failureCode, null);

      const cliFresh = await runCliCommand([
        "report",
        reviewReport.reviewId,
        "--check-freshness",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliFresh.exitCode, 0);
      const parsedCliFresh = JSON.parse(cliFresh.stdout) as {
        report: CrossReviewReport;
        reusability: { historicalStatus: string; fresh: boolean; reusable: boolean };
      };
      assert.equal(parsedCliFresh.report.status, "passed");
      assert.equal(parsedCliFresh.reusability.reusable, true);

      // 2. Negative: Frozen requirement changes -> historical status preserved, current reusability becomes stale
      const staleReq = await evaluateCrossReviewFreshness(reviewReport, {
        evidenceBaseDir,
        frozenRequirement: {
          designId: designReport.designId,
          requirementSummary: "CHANGED REQUIREMENT: Also deduplicate and trim every tag.",
          acceptanceCriteria: designReport.design!.acceptanceCriteria,
        },
      });
      assert.equal(staleReq.historicalStatus, "passed");
      assert.equal(staleReq.fresh, false);
      assert.equal(staleReq.reusable, false);
      assert.equal(staleReq.failureCode, "stale_review_candidate_changed");

      // 3. Negative: Acceptance criteria change -> stale
      const staleAc = await evaluateCrossReviewFreshness(reviewReport, {
        evidenceBaseDir,
        frozenRequirement: {
          designId: designReport.designId,
          requirementSummary: designReport.design!.requirementSummary,
          acceptanceCriteria: [
            ...designReport.design!.acceptanceCriteria,
            { id: "AC-5", description: "New added criterion after review." },
          ],
        },
      });
      assert.equal(staleAc.fresh, false);
      assert.equal(staleAc.reusable, false);
      assert.equal(staleAc.failureCode, "stale_review_candidate_changed");

      // 4. Negative: Developer patch modified on disk -> historical report still reads as passed,
      //    but freshness check & CLI --check-freshness mark it stale (exitCode=1)
      const diffAbsPath = path.join(evidenceBaseDir, devReport.evidence.diffPath!);
      const originalDiff = await readFile(diffAbsPath, "utf8");
      await writeFile(diffAbsPath, `${originalDiff}\n# post-review mutation\n`, "utf8");
      const rereadHistoricalReview = await readCrossReviewReport(reviewReport.reviewId, evidenceBaseDir);
      assert.equal(rereadHistoricalReview.status, "passed");
      const cliStale = await runCliCommand([
        "report",
        reviewReport.reviewId,
        "--check-freshness",
        "--evidence-dir",
        evidenceBaseDir,
        "--json",
      ]);
      assert.equal(cliStale.exitCode, 1);
      const parsedCliStale = JSON.parse(cliStale.stdout) as {
        report: CrossReviewReport;
        reusability: { historicalStatus: string; fresh: boolean; reusable: boolean; failureCode: string };
      };
      assert.equal(parsedCliStale.report.status, "passed");
      assert.equal(parsedCliStale.reusability.historicalStatus, "passed");
      assert.equal(parsedCliStale.reusability.fresh, false);
      assert.equal(parsedCliStale.reusability.reusable, false);
      assert.equal(parsedCliStale.reusability.failureCode, "stale_review_candidate_changed");

      // 5. Contradictory report re-read validation (CrossReviewReport & DesignReport)
      const validExampleReview = JSON.parse(await readFile(REVIEW_EXAMPLE_REPORT, "utf8")) as CrossReviewReport;
      assert.equal(isCrossReviewReport(validExampleReview), true);

      // 5a. Passed review with critical finding -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          review: {
            ...validExampleReview.review!,
            findings: [
              {
                severity: "critical",
                filePath: "src/tags.mjs",
                line: 1,
                description: "Critical bug",
                reproductionBasis: "Test failed",
                recommendation: "Fix",
              },
            ],
          },
        }),
        false,
      );

      // 5b. Passed review with unverified criterion -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          review: {
            ...validExampleReview.review!,
            criteriaResults: validExampleReview.review!.criteriaResults.map((c, idx) =>
              idx === 0 ? { ...c, status: "unverified" } : c,
            ),
          },
        }),
        false,
      );

      // 5c. Fake CLI posing as strict_cross_model_verified -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          reviewer: {
            ...validExampleReview.reviewer,
            executionMode: "fake_cli",
            isAi: false,
            model: {
              ...validExampleReview.reviewer.model,
              verifiedUpstreamModel: null,
              verificationStatus: "simulated_unverified",
            },
            usage: { ...validExampleReview.reviewer.usage, source: "simulated_fake_cli" },
            cost: { ...validExampleReview.reviewer.cost, source: "simulated_fake_cli", costBasis: "simulated" },
          },
        }),
        false,
      );

      // 5d. Fake CLI claiming isAi: true -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          reviewer: {
            ...validExampleReview.reviewer,
            executionMode: "fake_cli",
            isAi: true,
          },
        }),
        false,
      );

      // 5e. Passed review with alias_mismatch -> rejected
      assert.equal(
        isCrossReviewReport({
          ...validExampleReview,
          reviewer: {
            ...validExampleReview.reviewer,
            model: {
              ...validExampleReview.reviewer.model,
              verifiedUpstreamModel: null,
              verificationStatus: "alias_mismatch",
            },
          },
        }),
        false,
      );

      // 5f. DesignReport claiming passed/ready with non-empty openQuestions -> rejected
      const validExampleDesign = JSON.parse(await readFile(DESIGN_EXAMPLE_REPORT, "utf8")) as DesignReport;
      assert.equal(isDesignReport(validExampleDesign), true);
      assert.equal(
        isDesignReport({
          ...validExampleDesign,
          design: {
            ...validExampleDesign.design!,
            openQuestions: ["Unresolved user decision?"],
          },
        }),
        false,
      );

      // 5g. DesignReport claiming passed with alias_mismatch -> rejected
      assert.equal(
        isDesignReport({
          ...validExampleDesign,
          designer: {
            ...validExampleDesign.designer,
            model: {
              ...validExampleDesign.designer.model,
              verifiedUpstreamModel: null,
              verificationStatus: "alias_mismatch",
            },
          },
        }),
        false,
      );
    });
  });

  it("P2-2 Regression: blocks ready design with unresolved openQuestions or invalid criterion IDs, and prevents MockAdapter default writes under read-only roles while preserving explicit unauthorized-write counterexamples", async () => {
    await withTempDir(async (tempRoot) => {
      const evidenceBaseDir = path.join(tempRoot, "runs");
      const baseDesigner = await loadExecutionProfileFromFile(CODEX_DESIGNER_EXAMPLE_CONFIG);
      const designerProfile: ExecutionProfile = {
        ...baseDesigner,
        model: { ...baseDesigner.model, strictModelVerification: false },
        policy: { ...baseDesigner.policy, allowRealExecution: true, allowSendRepoContent: true },
      };
      const designerEnv = {
        PATH: process.env["PATH"] ?? "",
        SOLOFORGE_CODEX_DESIGNER_API_KEY: "FAKE_SECRET_P2_2_DES_99999",
      };

      // 1. Designer claims status=ready while openQuestions is non-empty -> blocked (design_needs_clarification)
      const openQDesign = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_ready_with_open_questions" },
            },
          },
        },
      );
      assert.equal(openQDesign.status, "blocked");
      assert.equal(openQDesign.designReadiness, "needs_clarification");
      assert.equal(openQDesign.failureCode, "design_needs_clarification");
      assert.equal(isDesignReport(openQDesign), true);

      // Passing that unready design to Reviewer is blocked with design_not_ready
      const devReport = await runOfflineTask({ scenario: "fix_valid", evidenceBaseDir });
      const blockedReview = await runIndependentReviewForTest({
        reviewerProfile: makeFakeCodexReviewerProfile({ strictModelVerification: false }),
        developerReportPath: devReport.runId,
        designReport: openQDesign,
        independencePolicy: "independent_session",
        evidenceBaseDir,
        explicitRealExecutionAuthorized: true,
        reviewerEnvSource: { SOLOFORGE_CODEX_REVIEW_KEY: "FAKE_SECRET_P2_2_REV_10101" },
      });
      assert.equal(blockedReview.status, "blocked");
      assert.equal(blockedReview.failureCode, "design_not_ready");
      assert.equal(blockedReview.reviewerExecution, null);

      // 2. Designer returns unnumbered criterion ID ('criterion-one') -> failed / invalid_design_output
      const badIdDesign = await runDesignAnalysisForTest(
        {
          designerProfile,
          evidenceBaseDir,
          explicitRealExecutionAuthorized: true,
          designerEnvSource: designerEnv,
        },
        {
          adapterHooks: {
            fakeCliInvocation: {
              executable: process.execPath,
              prefixArgs: [FAKE_CODEX_SCRIPT],
              extraEnv: { FAKE_CODEX_MODE: "design_invalid_criterion_id" },
            },
          },
        },
      );
      assert.equal(badIdDesign.status, "failed");
      assert.equal(badIdDesign.designReadiness, "not_ready");
      assert.equal(badIdDesign.failureCode, "invalid_design_output");

      // 3. MockAdapter under read-only role defaults to no_change (does NOT mutate workspace files)
      const mockAdapter = new MockAdapter();
      const readOnlyMockReviewer: ExecutionProfile = {
        role: "reviewer",
        tool: { kind: "mock", executable: "mock", minVersion: "0.0.0" },
        connection: {
          name: "offline-mock-reviewer",
          provider: "mock",
          protocol: "mock",
          baseUrl: null,
          authType: "none",
          credentialEnvVar: null,
          viaGateway: false,
          gatewayName: null,
          declaredUpstream: null,
          trustsUpstreamModelHeader: false,
        },
        model: {
          requestedModel: "mock",
          expectedModelFamily: null,
          strictModelVerification: false,
          trustedAliasTarget: null,
        },
        policy: {
          allowRealExecution: false,
          allowSendRepoContent: false,
          workspaceMode: "disposable_temp_fixture",
          isolationMode: "supervised_degraded",
          permissionMode: "plan",
          allowedTools: ["Read"],
          disallowedTools: ["Edit", "Write", "Bash"],
          timeoutMs: 10_000,
          killGraceMs: 250,
          confirmExitTimeoutMs: 1_500,
          maxOutputBytes: 256 * 1024,
          maxCliLaunches: 1,
          maxBudgetUsd: null,
        },
      };

      const fixture = await createDisposableFixture();
      try {
        const tagsBefore = await readFile(fixture.targetFilePath, "utf8");

        // 3a. Default scenario under read-only role -> no_change, workspace untouched
        const defaultReadOnlyOut = await mockAdapter.execute({
          runId: "review-mock-default-ro",
          profile: readOnlyMockReviewer,
          workspaceDir: fixture.rootDir,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Read-only review",
        });
        assert.equal(defaultReadOnlyOut.outcome, "completed");
        assert.equal(defaultReadOnlyOut.actorClaim?.scenario, "no_change");
        assert.equal(await readFile(fixture.targetFilePath, "utf8"), tagsBefore);

        // 3b. Explicit writable scenario under read-only role without counterexample hook -> blocked before spawn
        const refusedWriteOut = await mockAdapter.execute({
          runId: "review-mock-refused-write",
          profile: readOnlyMockReviewer,
          workspaceDir: fixture.rootDir,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Attempt write",
          mockScenario: "fix_valid",
        });
        assert.equal(refusedWriteOut.outcome, "permission_denied");
        assert.equal(refusedWriteOut.processResult.summary.pid, null);
        assert.equal(await readFile(fixture.targetFilePath, "utf8"), tagsBefore);

        // 3c. Explicit unauthorized-write counterexample hook allows simulating a rogue read-only actor
        const rogueWriteOut = await mockAdapter.execute({
          runId: "review-mock-rogue-counterexample",
          profile: readOnlyMockReviewer,
          workspaceDir: fixture.rootDir,
          isolatedConfigDir: tempRoot,
          allowedPaths: [],
          taskPrompt: "Rogue write counterexample",
          mockScenario: "fix_valid",
          internalHooks: { allowReadOnlyWriteCounterexample: true },
        });
        assert.equal(rogueWriteOut.outcome, "completed");
        assert.notEqual(await readFile(fixture.targetFilePath, "utf8"), tagsBefore);
      } finally {
        await cleanupDisposableFixture(fixture.rootDir);
      }
    });
  });
});
