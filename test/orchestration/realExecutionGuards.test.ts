import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyExecutionProfileOverrides, createDefaultMockRoleProfile, loadExecutionProfileFromFile,
  validateExecutionProfile,
} from "../../src/config/executionConfig.js";
import { validateRoleExecutionPolicy } from "../../src/roles/rolePermissions.js";
import {
  loadV02RealRoleProfiles, runV02RealPreflightAndDisclosure, v02RealBillingSummary,
} from "../../src/orchestration/realExecution.js";

const CURRENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const EXAMPLE_DIR = path.join(REPO_ROOT, "test", "fixtures", "examples");

describe("V02 real four-role configuration, preflight and disclosure", () => {
  it("desensitized four-role templates validate and load without secrets or changing role bindings", async () => {
    const paths = {
      designer: path.join(EXAMPLE_DIR, "v02-real-designer-codex-openai.example.json"),
      tester: path.join(EXAMPLE_DIR, "v02-real-tester-codex-deepseek.example.json"),
      developer: path.join(EXAMPLE_DIR, "v02-real-developer-claude-gateway.example.json"),
      reviewer: path.join(EXAMPLE_DIR, "v02-real-reviewer-codex-openai.example.json"),
    };
    const profiles = await loadV02RealRoleProfiles(paths);
    for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
      assert.equal(profiles[role].role, role);
      const validation = validateExecutionProfile(profiles[role]);
      assert.equal(validation.valid, true, `${role}: ${validation.valid ? "" : validation.errors.join("; ")}`);
      assert.equal(profiles[role].policy.allowRealExecution, false);
      assert.equal(profiles[role].policy.allowSendRepoContent, false);
      assert.equal(profiles[role].policy.maxCliLaunches, 1);
    }
    assert.equal(profiles.designer.tool.kind, "codex_cli");
    assert.equal(profiles.tester.tool.kind, "codex_cli");
    assert.equal(profiles.developer.tool.kind, "claude_code_cli");
    assert.equal(profiles.reviewer.tool.kind, "codex_cli");
    assert.equal(profiles.designer.model.expectedModelFamily, "openai");
    assert.equal(profiles.tester.model.expectedModelFamily, "deepseek");
    assert.equal(profiles.developer.model.expectedModelFamily, "gemini");
    assert.equal(profiles.reviewer.model.expectedModelFamily, "openai");
    const materialized = JSON.stringify(profiles);
    assert.equal(/sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}/.test(materialized), false);
  });

  it("Tester requires the dedicated V02 opt-in and legacy validation still rejects tester profiles", async () => {
    const designerTemplate = await loadExecutionProfileFromFile(
      path.join(EXAMPLE_DIR, "v02-real-designer-codex-openai.example.json"),
    );
    const testerProfile = {
      ...applyExecutionProfileOverrides(designerTemplate, { timeoutMs: 15_000 }),
      role: "tester" as const,
    };
    assert.equal(validateRoleExecutionPolicy(testerProfile).ok, false);
    assert.equal(validateRoleExecutionPolicy(testerProfile, "designer").ok, false);
    assert.equal(
      validateRoleExecutionPolicy(testerProfile, "tester", { allowV02TesterRole: true }).ok,
      true,
    );
    assert.equal(
      validateRoleExecutionPolicy(testerProfile, undefined, { allowV02TesterRole: true }).ok,
      true,
    );
  });

  it("offline preflight/disclosure covers four roles, billing separation, tester independence and strict-family blockers without launching models", async t => {
    const evidenceBaseDir = await mkdtemp(path.join(tmpdir(), "sf-preflight-"));
    t.after(() => rm(evidenceBaseDir, { recursive: true, force: true }));
    const mockDesigner = createDefaultMockRoleProfile("designer");
    const mockDeveloper = createDefaultMockRoleProfile("developer");
    const mockReviewer = createDefaultMockRoleProfile("reviewer");
    const profiles = {
      designer: mockDesigner,
      tester: { ...mockDesigner, role: "tester" as const, connection: { ...mockDesigner.connection, provider: "mock" as const } },
      developer: mockDeveloper,
      reviewer: mockReviewer,
    };
    const relaxed = await runV02RealPreflightAndDisclosure({
      evidenceBaseDir, maxRoleStarts: 6,
      profiles,
      independencePolicy: "independent_session",
    });
    assert.equal(relaxed.schemaVersion, "v02-real-four-role-plan.1");
    assert.equal(relaxed.offlineOnly, true);
    assert.equal(relaxed.simulated, false);
    assert.equal(relaxed.realExecutionPerformed, false);
    assert.deepEqual(Object.keys(relaxed.roles).sort(), ["designer", "developer", "reviewer", "tester"]);
    assert.equal(relaxed.roles.tester.role, "tester");
    assert.equal(relaxed.roles.tester.preflight.status, "ready");
    assert.equal(relaxed.isolationChecks.allRolePermissionsValid, true);
    assert.equal(relaxed.isolationChecks.testerVerificationAreaOnly, true);
    assert.equal(relaxed.readyForUserApproval, false);
    assert.match(relaxed.blockers.join(" "), /mock/i);
    assert.deepEqual(relaxed.roles.developer.disclosure.fixturePayload.allowedPaths, ["src/deliveryFilter.mjs"]);
    assert.doesNotMatch(JSON.stringify(relaxed), /removeEmptyTags/);
    assert.equal(relaxed.callPlan.autoRetryEnabled, false);
    assert.equal(relaxed.callPlan.maxRoleStarts, 6);
    assert.equal(relaxed.independenceProjection.developerReviewer.runtimeVerificationRequired, true);
    assert.equal(relaxed.independenceProjection.tester.runtimeVerificationRequired, true);
    assert.equal(relaxed.roles.developer.disclosure.model.requestedModel, "mock-deterministic");
    const strictSameFamily = await runV02RealPreflightAndDisclosure({
      evidenceBaseDir,
      profiles,
      independencePolicy: "strict_cross_model",
    });
    const gateway = await runV02RealPreflightAndDisclosure({
      evidenceBaseDir,
      profiles: { ...profiles, developer: { ...mockDeveloper,
        connection: { ...mockDeveloper.connection, viaGateway: true, trustsUpstreamModelHeader: false } } },
    });
    assert.match(gateway.blockers.join(" "), /trusted upstream attestation/);
    assert.equal(strictSameFamily.independenceProjection.developerReviewer.configuredFamiliesDiffer, null);
    assert.equal(strictSameFamily.readyForUserApproval, false);
    assert.equal(strictSameFamily.blockers.some((item) => /families are not demonstrably different/i.test(item)), true);
    const billing = v02RealBillingSummary(profiles);
    assert.deepEqual(Object.keys(billing).sort(), ["designer", "developer", "reviewer", "tester"]);
  });
});
