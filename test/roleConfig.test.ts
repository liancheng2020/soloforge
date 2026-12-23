import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { ProjectService, WorkbenchStore } from "../src/workbench.js";
import { RoleConfigService, type ProjectConfigurationContext, type RoleConfigServiceOptions } from "../src/roleConfigService.js";
import { RoleConfigStore } from "../src/roleConfigStore.js";
import type { ConnectionView, OfflineModelVerificationFact, RoleConfig, RoleTemplateRecord } from "../src/roleConfigTypes.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function createRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "roles@example.invalid");
  git(dir, "config", "user.name", "Role Config Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "role-config-fixture", scripts: { test: "node --test" } }));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

interface Fixture {
  readonly dir: string;
  readonly db: string;
  readonly service: RoleConfigService;
  readonly reopened: () => RoleConfigService;
  readonly deleteProject: (id: string) => void;
}

async function withFixture(
  run: (fixture: Fixture) => Promise<void> | void,
  options?: { readonly facts?: RoleConfigServiceOptions["verificationFacts"] },
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-role-config-"));
  const db = path.join(dir, "workbench.sqlite");
  const projectStore = new WorkbenchStore(db);
  const projectService = new ProjectService(projectStore);
  const repoA = await createRepo(path.join(dir, "project-a"));
  const repoB = await createRepo(path.join(dir, "project-b"));
  await projectService.create({ path: repoA, name: "Project A" });
  await projectService.create({ path: repoB, name: "Project B" });
  let roleStore = new RoleConfigStore(db);
  const makeService = (store: RoleConfigStore): RoleConfigService => new RoleConfigService(store, {
    getProject: (id): ProjectConfigurationContext | null => {
      const project = projectStore.get(id);
      return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
    },
    listProjects: () => projectStore.list().map((project) => ({ id: project.id, name: project.name })),
    ...(options?.facts !== undefined ? { verificationFacts: options.facts } : {}),
  });
  let service = makeService(roleStore);
  const fixture: Fixture = {
    dir, db, get service() { return service; },
    reopened: () => {
      roleStore.close();
      roleStore = new RoleConfigStore(db);
      service = makeService(roleStore);
      return service;
    },
    deleteProject: (id) => { projectService.remove(id); },
  };
  try { await run(fixture); } finally {
    roleStore.close();
    projectStore.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function connectionPayload(name: string, kind: "openai" | "gateway" | "deepseek", suffix = ""): Record<string, unknown> {
  if (kind === "openai") return {
    name, provider: "openai_direct", protocol: "openai_responses_compatible",
    authType: "account_session_home_env", sessionHomeEnvVar: `SOLOFORGE_${name.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_HOME${suffix}`,
    billingMode: "subscription_quota", viaGateway: false, declaredUpstream: "OpenAI (ChatGPT Subscription)",
  };
  if (kind === "gateway") return {
    name, provider: "gemini_via_compatible_gateway", protocol: "anthropic_messages_compatible",
    baseUrlEnvVar: "SOLOFORGE_GEMINI_BASE_URL", authType: "auth_token_env", credentialEnvVar: "SOLOFORGE_GEMINI_AUTH_TOKEN",
    billingMode: "gateway_billed", viaGateway: true, gatewayName: "Test Compatible Gateway", declaredUpstream: "gemini-api",
  };
  return {
    name, provider: "deepseek_official", protocol: "openai_responses_compatible",
    baseUrlEnvVar: "DEEPSEEK_BASE_URL", authType: "api_key_env", credentialEnvVar: "DEEPSEEK_API_KEY",
    billingMode: "api_pay_as_you_go", viaGateway: false, declaredUpstream: "DeepSeek Official",
  };
}

function createConnections(service: RoleConfigService): { readonly designer: ConnectionView; readonly developer: ConnectionView; readonly tester: ConnectionView; readonly reviewer: ConnectionView } {
  return {
    designer: service.createConnection(connectionPayload("OpenAI Designer", "openai")),
    developer: service.createConnection(connectionPayload("Gemini Gateway", "gateway")),
    tester: service.createConnection(connectionPayload("DeepSeek Tester", "deepseek")),
    reviewer: service.createConnection(connectionPayload("OpenAI Reviewer", "openai")),
  };
}

function roleConfigs(connections: ReturnType<typeof createConnections>): Record<"designer" | "developer" | "tester" | "reviewer", RoleConfig> {
  return {
    designer: {
      toolKind: "codex_cli", connectionId: connections.designer.id, connectionVersion: connections.designer.configVersion,
      requestedModel: "gpt-6.3-astra", expectedModelFamily: "openai", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "plan", allowedTools: ["Read"],
    },
    developer: {
      toolKind: "claude_code_cli", connectionId: connections.developer.id, connectionVersion: connections.developer.configVersion,
      requestedModel: "gemini-2.5-pro", expectedModelFamily: "gemini", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "acceptEdits", allowedTools: ["Read", "Edit"],
    },
    tester: {
      toolKind: "codex_cli", connectionId: connections.tester.id, connectionVersion: connections.tester.configVersion,
      requestedModel: "deepseek-chat", expectedModelFamily: "deepseek", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "plan", allowedTools: ["Read"],
    },
    reviewer: {
      toolKind: "codex_cli", connectionId: connections.reviewer.id, connectionVersion: connections.reviewer.configVersion,
      requestedModel: "gpt-6.3-astra", expectedModelFamily: "openai", strictModelVerification: true,
      timeoutMs: 60_000, maxLaunches: 1, permissionMode: "plan", allowedTools: ["Read"],
    },
  };
}

function templatePayload(connections: ReturnType<typeof createConnections>, policy: "strict_cross_model" | "independent_session" = "strict_cross_model"): Record<string, unknown> {
  return { name: "Daily Four Roles", description: "Offline fixture template", independencePolicy: policy, roles: roleConfigs(connections) };
}

describe("V03-A2 role configuration and model connections", () => {
  it("CRUDs reusable connections, rejects secret values, and restores them after reopening SQLite", async () => {
    await withFixture(async ({ service, reopened }) => {
      const connections = createConnections(service);
      assert.equal(connections.developer.provider, "gemini_via_compatible_gateway");
      assert.equal(connections.developer.billingMode, "gateway_billed");
      assert.equal(connections.tester.providerConfig?.envKey, "DEEPSEEK_API_KEY");
      assert.equal(connections.designer.verification.status, "offline_unverified");
      assert.equal(JSON.stringify(connections).includes("sk-"), false);

      assert.throws(
        () => service.createConnection({ ...connectionPayload("Bad Secret", "gateway"), apiKey: "sk-synthetic-secret-value" }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "credentials_not_accepted",
      );
      assert.equal(service.listConnections().length, 4);
      const updated = service.updateConnection(connections.reviewer.id, { expectedConfigVersion: 1, name: "OpenAI Reviewer Updated" });
      assert.equal(updated.connection.configVersion, 2);
      assert.equal(updated.connection.name, "OpenAI Reviewer Updated");
      assert.throws(
        () => service.updateConnection(connections.reviewer.id, { expectedConfigVersion: 1, name: "Stale" }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "config_version_conflict",
      );

      const reopenedService = reopened();
      assert.equal(reopenedService.listConnections().length, 4);
      assert.equal(reopenedService.getConnection(connections.reviewer.id).name, "OpenAI Reviewer Updated");
      reopenedService.deleteConnection(connections.designer.id, 1);
      assert.equal(reopenedService.listConnections().length, 3);
    });
  });

  it("configures four roles independently with separate tools, connections and session homes", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      assert.equal(template.independencePolicy, "strict_cross_model");
      assert.equal(template.roles.designer.toolKind, "codex_cli");
      assert.equal(template.roles.developer.toolKind, "claude_code_cli");
      assert.equal(template.roles.tester.toolKind, "codex_cli");
      assert.equal(template.roles.reviewer.toolKind, "codex_cli");
      assert.equal(template.roles.designer.connectionId, connections.designer.id);
      assert.equal(template.roles.reviewer.connectionId, connections.reviewer.id);
      assert.notEqual(
        service.getConnection(template.roles.designer.connectionId).sessionHomeEnvVar,
        service.getConnection(template.roles.reviewer.connectionId).sessionHomeEnvVar,
      );

      const before = structuredClone(template.roles);
      const changed = service.updateTemplateRole(template.id, "developer", {
        expectedConfigVersion: 1, requestedModel: "gemini-2.5-flash", timeoutMs: 90_000, maxLaunches: 2,
      });
      assert.equal(changed.configVersion, 2);
      assert.equal(changed.roles.developer.requestedModel, "gemini-2.5-flash");
      assert.equal(changed.roles.developer.timeoutMs, 90_000);
      assert.equal(changed.roles.developer.maxLaunches, 2);
      assert.deepEqual(changed.roles.designer, before.designer);
      assert.deepEqual(changed.roles.tester, before.tester);
      assert.deepEqual(changed.roles.reviewer, before.reviewer);
      assert.throws(
        () => service.updateTemplateRole(template.id, "tester", { expectedConfigVersion: 1, timeoutMs: 70_000 }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "config_version_conflict",
      );
    });
  });

  it("blocks referenced connection deletion, exposes impact scope, and invalidates stale connection checks", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      assert.throws(
        () => service.deleteConnection(connections.reviewer.id),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "connection_referenced" && JSON.stringify(error).includes("Daily Four Roles"),
      );
      const impact = service.updateConnection(connections.reviewer.id, {
        expectedConfigVersion: 1, sessionHomeEnvVar: "SOLOFORGE_REVIEWER_CODEX_HOME_V2",
      });
      assert.equal(impact.connection.configVersion, 2);
      assert.equal(impact.affectedReferences.some((ref) => ref.role === "reviewer" && ref.templateId === template.id), true);
      const stale = service.resolve({ templateId: template.id });
      assert.equal(stale.checks.configurationValid, false);
      assert.equal(stale.roles.reviewer.connection?.referenceStatus, "stale");
      assert.match(stale.checks.blockers.join("\n"), /连接引用版本/);

      const refreshed = service.updateTemplateRole(template.id, "reviewer", {
        expectedConfigVersion: 1, connectionId: connections.reviewer.id,
      });
      assert.equal(refreshed.roles.reviewer.connectionVersion, 2);
      const current = service.resolve({ templateId: template.id });
      assert.equal(current.checks.configurationValid, true);
      assert.equal(current.roles.reviewer.connection?.referenceStatus, "current");
    });
  });

  it("enforces role permissions, session-home isolation and hard-limit protection", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const baseRoles = roleConfigs(connections);
      const badReviewer = {
        ...baseRoles,
        reviewer: { ...baseRoles.reviewer, permissionMode: "acceptEdits" as const },
      };
      assert.throws(
        () => service.createTemplate({ ...templatePayload(connections), roles: badReviewer }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_role_configuration",
      );
      const badTester = {
        ...baseRoles,
        tester: { ...baseRoles.tester, allowedTools: ["Read", "Edit"] },
      };
      assert.throws(
        () => service.createTemplate({ ...templatePayload(connections), roles: badTester }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_role_configuration",
      );

      const duplicateHome = service.createConnection({
        ...connectionPayload("OpenAI Shared Reviewer", "openai"),
        sessionHomeEnvVar: connectionPayload("OpenAI Designer", "openai")["sessionHomeEnvVar"],
      });
      const sharedRoles = {
        ...baseRoles,
        reviewer: { ...baseRoles.reviewer, connectionId: duplicateHome.id, connectionVersion: duplicateHome.configVersion },
      };
      assert.throws(
        () => service.createTemplate({ ...templatePayload(connections), name: "Shared session", roles: sharedRoles }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_role_configuration" && JSON.stringify(error).includes("隔离账号目录环境变量"),
      );

      const template = service.createTemplate(templatePayload(connections));
      const project = service.bundle().projects[0];
      assert.ok(project !== undefined);
      assert.throws(
        () => service.saveProjectBinding(project.id, {
          templateId: template.id, expectedConfigVersion: 0,
          roleOverrides: { developer: { outboundContentPolicy: "allow" } },
        }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "hard_limit_override_forbidden",
      );
    });
  });

  it("cascades project role bindings with project removal and never leaks one project's override to another", async () => {
    await withFixture(async ({ service, deleteProject }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const extraConnection = service.createConnection(connectionPayload("Developer Project Override", "gateway"));
      const projects = service.bundle().projects;
      const projectA = projects[0];
      const projectB = projects[1];
      assert.ok(projectA !== undefined && projectB !== undefined);
      service.saveProjectBinding(projectA.id, {
        templateId: template.id, expectedConfigVersion: 0,
        roleOverrides: { developer: { connectionId: extraConnection.id } },
      });
      service.saveProjectBinding(projectB.id, {
        templateId: template.id, expectedConfigVersion: 0, roleOverrides: {},
      });
      assert.throws(
        () => service.deleteConnection(extraConnection.id),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "connection_referenced" && JSON.stringify(error).includes(projectA.name),
      );
      const projectBResolution = service.resolve({ projectId: projectB.id }).roles;
      assert.equal(projectBResolution.developer.connection?.id, connections.developer.id);
      deleteProject(projectA.id);
      assert.equal(service.listProjectBindings().some((item) => item.projectId === projectA.id), false);
      service.deleteConnection(extraConnection.id, extraConnection.configVersion);
      assert.equal(service.listConnections().some((item) => item.id === extraConnection.id), false);
    });
  });

  it("layers single override over project override over template without cross-project or template mutation", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const projects = service.bundle().projects;
      const projectA = projects[0];
      const projectB = projects[1];
      assert.ok(projectA !== undefined && projectB !== undefined);
      const bindingA = service.saveProjectBinding(projectA.id, {
        templateId: template.id, templateVersion: 1, expectedConfigVersion: 0,
        roleOverrides: { developer: { timeoutMs: 120_000 } },
      });
      const bindingB = service.saveProjectBinding(projectB.id, {
        templateId: template.id, templateVersion: 1, expectedConfigVersion: 0,
        roleOverrides: { developer: { timeoutMs: 75_000 } },
      });
      assert.equal(bindingA.configVersion, 1);
      assert.equal(bindingB.configVersion, 1);

      const resolvedA = service.resolve({ projectId: projectA.id });
      const resolvedB = service.resolve({ projectId: projectB.id });
      assert.equal(resolvedA.roles.developer.config.timeoutMs, 120_000);
      assert.equal(resolvedA.roles.developer.sources.timeoutMs, "project_override");
      assert.equal(resolvedB.roles.developer.config.timeoutMs, 75_000);
      assert.equal(resolvedB.roles.developer.sources.timeoutMs, "project_override");
      assert.equal(resolvedA.hardLimits?.allowOutboundRepoContent, false);

      const preview = service.resolve({
        projectId: projectA.id,
        overrides: { developer: { requestedModel: "gemini-2.5-pro-preview", timeoutMs: 150_000 } },
      });
      assert.equal(preview.roles.developer.config.requestedModel, "gemini-2.5-pro-preview");
      assert.equal(preview.roles.developer.config.timeoutMs, 150_000);
      assert.equal(preview.roles.developer.sources.requestedModel, "single_override");
      assert.equal(preview.roles.developer.sources.timeoutMs, "single_override");
      assert.equal(service.getTemplate(template.id).roles.developer.requestedModel, "gemini-2.5-pro");
      assert.equal(service.getTemplate(template.id).roles.developer.timeoutMs, 60_000);
      assert.equal(service.getProjectBinding(projectA.id)?.roleOverrides.developer?.timeoutMs, 120_000);
      assert.equal(service.getProjectBinding(projectB.id)?.roleOverrides.developer?.timeoutMs, 75_000);

      const cleared = service.saveProjectBinding(projectA.id, {
        templateId: template.id, templateVersion: 1, expectedConfigVersion: 1, roleOverrides: {},
      });
      assert.equal(cleared.configVersion, 2);
      const inherited = service.resolve({ projectId: projectA.id });
      assert.equal(inherited.roles.developer.config.timeoutMs, 60_000);
      assert.equal(inherited.roles.developer.sources.timeoutMs, "template");
      assert.equal(service.resolve({ projectId: projectB.id }).roles.developer.config.timeoutMs, 75_000);
    });
  });

  it("freezes immutable non-secret snapshots that survive template, connection and project changes", async () => {
    await withFixture(async ({ service, reopened }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const project = service.bundle().projects[0];
      assert.ok(project !== undefined);
      service.saveProjectBinding(project.id, { templateId: template.id, expectedConfigVersion: 0, roleOverrides: {} });
      const preview = service.resolve({ projectId: project.id });
      const snapshot = service.freezeSnapshot({ projectId: project.id, expectedPreviewDigest: preview.previewDigest });
      assert.equal(snapshot.immutable, true);
      assert.equal(snapshot.containsCredentials, false);
      assert.equal(snapshot.executionAuthorized, false);
      assert.match(snapshot.snapshotHash, /^[0-9a-f]{64}$/);
      assert.equal(snapshot.resolution.checks.connectionProbePerformed, false);
      assert.equal(snapshot.resolution.checks.executable, false);
      assert.equal(snapshot.resolution.roles.tester.executionProfile?.connection.providerConfig?.id, "deepseek");
      assert.equal(snapshot.resolution.roles.developer.executionProfile?.policy.allowRealExecution, false);
      assert.equal(snapshot.resolution.roles.developer.executionProfile?.policy.allowSendRepoContent, false);
      assert.equal(JSON.stringify(snapshot).includes("sk-"), false);
      assert.match(JSON.stringify(snapshot), /SOLOFORGE_GEMINI_AUTH_TOKEN/);

      service.saveProjectBinding(project.id, {
        templateId: template.id, templateVersion: 1, expectedConfigVersion: 1,
        roleOverrides: { developer: { timeoutMs: 111_000 } },
      });
      service.updateTemplateRole(template.id, "developer", { expectedConfigVersion: 1, timeoutMs: 99_000 });
      service.updateConnection(connections.reviewer.id, { expectedConfigVersion: 1, name: "Changed After Freeze" });
      const reopenedService = reopened();
      const frozen = reopenedService.getSnapshot(snapshot.id);
      assert.deepEqual(frozen, snapshot);
      assert.equal(frozen.resolution.roles.developer.config.timeoutMs, 60_000);
      assert.equal(frozen.resolution.roles.reviewer.connection?.name, "OpenAI Reviewer");
      assert.equal(reopenedService.listSnapshots().length, 1);
    });
  });

  it("keeps strict mode blocked until injected trusted facts prove distinct models and families", async () => {
    const verifiedDev: OfflineModelVerificationFact = {
      verificationStatus: "verified", verifiedUpstreamModel: "gemini-2.5-pro", returnedModel: "gemini-2.5-pro",
      verificationReason: "injected test-only trusted upstream fact", executionMode: "real_cli", isAi: true,
    };
    const verifiedRev: OfflineModelVerificationFact = {
      verificationStatus: "verified", verifiedUpstreamModel: "gpt-6.3-astra", returnedModel: "gpt-6.3-astra",
      verificationReason: "injected test-only trusted upstream fact", executionMode: "real_cli", isAi: true,
    };
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const unverified = service.resolve({ templateId: template.id });
      assert.equal(unverified.independence.report.passed, false);
      assert.equal(unverified.independence.report.failureCode, "cross_model_unverified");
      assert.equal(unverified.checks.strictPolicySatisfied, false);
      assert.equal(unverified.checks.executable, false);
      assert.equal(unverified.testerIndependence.modelVerified, false);
      assert.equal(unverified.testerIndependence.separateSessionHome, true);
    });

    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const verified = service.resolve({ templateId: template.id });
      assert.equal(verified.independence.report.passed, true);
      assert.equal(verified.independence.report.effectiveLevel, "strict_cross_model_verified");
      assert.equal(verified.checks.strictPolicySatisfied, true);
      assert.equal(verified.checks.executable, false);
      assert.equal(verified.checks.executionAuthorized, false);
    }, {
      facts: ({ role, connection }) => {
        const base = role === "developer" ? verifiedDev : role === "reviewer" ? verifiedRev : {
          verificationStatus: "verified" as const, verifiedUpstreamModel: "deepseek-chat", returnedModel: "deepseek-chat",
          verificationReason: "injected tester fact", executionMode: "real_cli" as const, isAi: true,
        };
        return {
          ...base, runId: `run-${role}`, connectionId: connection?.id, connectionVersion: connection?.configVersion,
          provider: connection?.provider,
          ...(connection?.viaGateway ? { upstreamRequestId: `req-${role}` } : {}),
        };
      },
    });
  });

  it("blocks same-family, gateway-echo and route-drift facts and keeps tester independence separate", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const base = roleConfigs(connections);
      const template = service.createTemplate({
        ...templatePayload(connections),
        roles: {
          ...base,
          reviewer: {
            ...base.reviewer, toolKind: "claude_code_cli", connectionId: connections.developer.id,
            connectionVersion: connections.developer.configVersion, requestedModel: "gemini-2.5-flash", expectedModelFamily: "gemini",
          },
          tester: {
            ...base.tester, toolKind: "claude_code_cli", connectionId: connections.developer.id,
            connectionVersion: connections.developer.configVersion, requestedModel: "gemini-2.0-flash", expectedModelFamily: "gemini",
          },
        },
      });
      const sameFamily = service.resolve({ templateId: template.id });
      assert.equal(sameFamily.independence.report.failureCode, "same_model_family_not_independent");
      assert.equal(sameFamily.checks.strictPolicySatisfied, false);
      assert.equal(sameFamily.testerIndependence.sharesDeveloperVerifiedFamily, true);
      assert.equal(sameFamily.testerIndependence.separateSessionHome, true);
      assert.throws(
        () => service.resolve({ templateId: template.id, independencePolicy: "independent_session" }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "independence_policy_downgrade_forbidden",
      );
      assert.equal(service.resolve({ templateId: template.id, independencePolicy: "strict_cross_model" }).independencePolicy, "strict_cross_model");
    }, {
      facts: ({ role, connection }) => {
        const model = role === "developer" ? "gemini-2.5-pro" : role === "reviewer" ? "gemini-2.5-flash" : "gemini-2.0-flash";
        return {
          verificationStatus: "verified", verifiedUpstreamModel: model, returnedModel: model, verificationReason: "injected",
          executionMode: "real_cli", isAi: true, runId: `run-${role}`, connectionId: connection?.id,
          connectionVersion: connection?.configVersion, provider: connection?.provider, upstreamRequestId: `req-${role}`,
        };
      },
    });

    for (const fact of [
      { verificationStatus: "unverified_gateway_echo" as const, verifiedUpstreamModel: null, returnedModel: "gemini-2.5-pro", verificationReason: "gateway echo only" },
      { verificationStatus: "alias_mismatch" as const, verifiedUpstreamModel: "gemini-2.5-pro", returnedModel: "gemini-2.5-pro", verificationReason: "route drifted" },
    ]) {
      await withFixture(async ({ service }) => {
        const connections = createConnections(service);
        const template = service.createTemplate(templatePayload(connections));
        const resolution = service.resolve({ templateId: template.id });
        assert.equal(resolution.independence.report.passed, false);
        assert.equal(resolution.checks.strictPolicySatisfied, false);
        assert.equal(resolution.checks.executable, false);
      }, {
        facts: ({ role, connection }) => role === "developer" ? {
          ...fact, executionMode: "real_cli", isAi: true,
        } : {
          verificationStatus: "verified", verifiedUpstreamModel: "gpt-6.3-astra", returnedModel: "gpt-6.3-astra",
          verificationReason: "injected", executionMode: "real_cli", isAi: true, runId: `run-${role}`,
          connectionId: connection?.id, connectionVersion: connection?.configVersion, provider: connection?.provider,
        },
      });
    }
  });

  it("supports explicit independent_session without downgrading strict defaults and persists snapshots after restart", async () => {
    await withFixture(async ({ service, reopened }) => {
      const connections = createConnections(service);
      const template: RoleTemplateRecord = service.createTemplate(templatePayload(connections, "independent_session"));
      const resolution = service.resolve({ templateId: template.id });
      assert.equal(resolution.independencePolicy, "independent_session");
      assert.equal(resolution.independence.report.differentSessions, false);
      assert.equal(resolution.independence.report.passed, false);
      assert.equal(resolution.independence.configurationPrecheck.independentSessionConfigurationValid, true);
      assert.equal(resolution.independence.executionFacts.observed, false);
      assert.equal(resolution.checks.strictPolicySatisfied, false);
      assert.equal(resolution.checks.executable, false);
      assert.equal(resolution.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), false);
      assert.equal(resolution.checks.warnings.some((item) => item.includes("独立会话策略尚未通过")), true);
      const snapshot = service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: resolution.previewDigest });
      const reopenedService = reopened();
      assert.equal(reopenedService.getSnapshot(snapshot.id).resolution.independencePolicy, "independent_session");
      assert.deepEqual(reopenedService.getSnapshot(snapshot.id).resolution.checks.warnings, resolution.checks.warnings);
    });

    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const base = roleConfigs(connections);
      const template = service.createTemplate({
        ...templatePayload(connections, "independent_session"),
        roles: {
          ...base,
          reviewer: {
            ...base.reviewer, toolKind: "claude_code_cli", connectionId: connections.developer.id,
            connectionVersion: connections.developer.configVersion, requestedModel: "gemini-2.0-flash", expectedModelFamily: "gemini",
          },
        },
      });
      const resolution = service.resolve({ templateId: template.id });
      assert.equal(resolution.independence.report.passed, true);
      assert.equal(resolution.independence.report.effectiveLevel, "independent_session_only");
      assert.equal(resolution.independence.executionFacts.observed, true);
      assert.equal(resolution.checks.strictPolicySatisfied, false);
      assert.equal(resolution.independence.report.passed, true);
      assert.equal(resolution.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), true);
      const snapshot = service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: resolution.previewDigest });
      assert.equal(snapshot.resolution.independence.report.passed, true);
      assert.equal(snapshot.resolution.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), true);
    }, {
      facts: ({ role, connection }) => {
        const model = role === "developer" ? "gemini-2.5-pro" : role === "reviewer" ? "gemini-2.0-flash" : role === "tester" ? "deepseek-chat" : "gpt-6.3-astra";
        return {
          verificationStatus: "verified", returnedModel: model, verifiedUpstreamModel: model, verificationReason: "bound test fact",
          executionMode: "real_cli", isAi: true, runId: `run-${role}`, connectionId: connection?.id,
          connectionVersion: connection?.configVersion, provider: connection?.provider,
          ...(connection?.viaGateway ? { upstreamRequestId: `req-${role}` } : {}),
        };
      },
    });
  });

  it("rejects sensitive query/fragment fixed URLs and sanitizes legacy records without deleting them", async () => {
    await withFixture(async ({ service, db }) => {
      const connections = createConnections(service);
      const marker = "URL_SECRET_SYNTHETIC_MARKER_7f3a";
      for (const unsafeUrl of [
        `https://gateway.example/v1?api_key=${marker}`,
        `https://gateway.example/v1#token=${marker}`,
        `https://user:${marker}@gateway.example/v1`,
        "https://gateway.example:0/v1",
      ]) {
        assert.throws(
          () => service.createConnection({
            ...connectionPayload("Unsafe URL Connection", "gateway"), baseUrl: unsafeUrl, baseUrlEnvVar: null,
          }),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_base_url" && !JSON.stringify(error).includes(marker),
        );
      }
      const raw = new DatabaseSync(db);
      const rows = raw.prepare("SELECT payload_json FROM workbench_connections").all() as { payload_json: string }[];
      raw.close();
      assert.equal(rows.some((row) => row.payload_json.includes(marker)), false, "new sensitive URLs must never enter SQLite");

      const template = service.createTemplate(templatePayload(connections));
      const legacyId = connections.developer.id;
      const legacyDb = new DatabaseSync(db);
      const row = legacyDb.prepare("SELECT payload_json FROM workbench_connections WHERE id=?").get(legacyId) as { payload_json: string };
      const payload: Record<string, unknown> = JSON.parse(row.payload_json);
      payload["baseUrlEnvVar"] = null;
      payload["baseUrl"] = `https://legacy.example/v1?token=${marker}`;
      legacyDb.prepare("UPDATE workbench_connections SET payload_json=? WHERE id=?").run(JSON.stringify(payload), legacyId);
      legacyDb.close();

      const view = service.getConnection(legacyId);
      assert.equal(view.configurationValid, false);
      assert.equal(JSON.stringify(view).includes(marker), false, "legacy API view must not echo sensitive query content");
      const preview = service.resolve({ templateId: template.id });
      assert.equal(preview.checks.configurationValid, false);
      assert.equal(JSON.stringify(preview).includes(marker), false, "resolution output must not echo unsafe legacy URL");
      const previewDigest = Reflect.get(preview, "previewDigest");
      assert.equal(typeof previewDigest, "string");
      assert.throws(
        () => service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: previewDigest }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "configuration_not_freezable" && !JSON.stringify(error).includes(marker),
      );
      const checkDb = new DatabaseSync(db);
      const preserved = checkDb.prepare("SELECT payload_json FROM workbench_connections WHERE id=?").get(legacyId) as { payload_json: string };
      checkDb.close();
      assert.equal(preserved.payload_json.includes(marker), true, "legacy row remains stored until user explicitly repairs it");
    });
  });

  it("returns a deterministic preview digest and rejects freezing after any previewed configuration input changes", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const first = service.resolve({ templateId: template.id });
      const firstDigest = Reflect.get(first, "previewDigest");
      assert.equal(typeof firstDigest, "string");
      assert.match(String(firstDigest), /^[0-9a-f]{64}$/);
      const second = service.resolve({ templateId: template.id });
      assert.equal(Reflect.get(second, "previewDigest"), firstDigest, "resolvedAt must not affect preview identity");

      service.updateTemplateRole(template.id, "developer", { expectedConfigVersion: 1, requestedModel: "gemini-2.5-pro-preview" });
      assert.throws(
        () => service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: firstDigest }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "preview_stale",
      );
      assert.equal(service.listSnapshots().length, 0);
      const fresh = service.resolve({ templateId: template.id });
      const freshDigest = Reflect.get(fresh, "previewDigest");
      assert.equal(typeof freshDigest, "string");
      const snapshot = service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: freshDigest });
      assert.equal(snapshot.resolution.roles.developer.config.requestedModel, "gemini-2.5-pro-preview");

      assert.throws(
        () => service.freezeSnapshot({ templateId: template.id }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "preview_digest_required",
      );
    });
  });

  it("allows repairing multiple stale template and project connection references one at a time without new invalid fields", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      service.updateConnection(connections.designer.id, { expectedConfigVersion: 1, name: "Designer Upgraded" });
      service.updateConnection(connections.reviewer.id, { expectedConfigVersion: 1, name: "Reviewer Upgraded" });
      const stale = service.resolve({ templateId: template.id });
      assert.equal(stale.checks.configurationValid, false);
      assert.equal(stale.checks.canFreeze, false);

      const repairedDesigner = service.updateTemplateRole(template.id, "designer", {
        expectedConfigVersion: 1, connectionId: connections.designer.id,
      });
      assert.equal(repairedDesigner.configVersion, 2);
      assert.equal(repairedDesigner.roles.designer.connectionVersion, 2);
      assert.equal(repairedDesigner.roles.reviewer.connectionVersion, 1);
      const middle = service.resolve({ templateId: template.id });
      assert.equal(middle.checks.configurationValid, false, "template remains unfreezable until every stale role is repaired");
      assert.deepEqual(middle.roles.designer.validation.errors, []);
      assert.match(middle.roles.reviewer.validation.errors.join("\n"), /连接引用版本/);
      const repairedReviewer = service.updateTemplateRole(template.id, "reviewer", {
        expectedConfigVersion: 2, connectionId: connections.reviewer.id,
      });
      assert.equal(repairedReviewer.configVersion, 3);
      assert.equal(service.resolve({ templateId: template.id }).checks.configurationValid, true);

      const designerAlt = service.createConnection(connectionPayload("Designer Alt", "openai"));
      const reviewerAlt = service.createConnection(connectionPayload("Reviewer Alt", "openai"));
      const project = service.bundle().projects[0];
      assert.ok(project !== undefined);
      service.saveProjectBinding(project.id, {
        templateId: template.id, templateVersion: 3, expectedConfigVersion: 0,
        roleOverrides: {
          designer: { connectionId: designerAlt.id, connectionVersion: designerAlt.configVersion },
          reviewer: { connectionId: reviewerAlt.id, connectionVersion: reviewerAlt.configVersion },
        },
      });
      service.updateConnection(designerAlt.id, { expectedConfigVersion: 1, name: "Designer Alt Upgraded" });
      service.updateConnection(reviewerAlt.id, { expectedConfigVersion: 1, name: "Reviewer Alt Upgraded" });
      assert.equal(service.resolve({ projectId: project.id }).checks.configurationValid, false);
      const binding = service.getProjectBinding(project.id);
      assert.ok(binding !== null);
      const partialRepair = service.saveProjectBinding(project.id, {
        templateId: template.id, templateVersion: 3, expectedConfigVersion: binding.configVersion,
        roleOverrides: {
          ...binding.roleOverrides,
          designer: { connectionId: designerAlt.id, connectionVersion: 2 },
        },
      });
      assert.equal(partialRepair.configVersion, 2);
      assert.equal(service.resolve({ projectId: project.id }).checks.configurationValid, false);
      assert.equal(service.resolve({ projectId: project.id }).roles.designer.validation.configurationValid, true);
      const fullRepair = service.saveProjectBinding(project.id, {
        templateId: template.id, templateVersion: 3, expectedConfigVersion: 2,
        roleOverrides: {
          ...partialRepair.roleOverrides,
          reviewer: { connectionId: reviewerAlt.id, connectionVersion: 2 },
        },
      });
      assert.equal(fullRepair.configVersion, 3);
      assert.equal(service.resolve({ projectId: project.id }).checks.configurationValid, true);
    });
  });

  it("validates snapshot schema, row ID and content hash on read and blocks corrupted records without deleting them", async () => {
    await withFixture(async ({ service, reopened, db }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const preview = service.resolve({ templateId: template.id });
      const digest = Reflect.get(preview, "previewDigest");
      assert.equal(typeof digest, "string");
      const snapshot = service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: digest });
      const raw = new DatabaseSync(db);
      const row = raw.prepare("SELECT payload_json FROM workbench_config_snapshots WHERE id=?").get(snapshot.id) as { payload_json: string };
      const tampered: Record<string, unknown> = JSON.parse(row.payload_json);
      const resolution = tampered["resolution"] as Record<string, unknown>;
      const roles = resolution["roles"] as Record<string, Record<string, unknown>>;
      const developerConfig = roles["developer"]?.["config"] as Record<string, unknown>;
      developerConfig["requestedModel"] = "tampered-model-must-not-be-trusted";
      raw.prepare("UPDATE workbench_config_snapshots SET payload_json=? WHERE id=?").run(JSON.stringify(tampered), snapshot.id);
      raw.close();

      const reopenedService = reopened();
      assert.throws(
        () => reopenedService.getSnapshot(snapshot.id),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "snapshot_integrity_failed" && !JSON.stringify(error).includes("tampered-model"),
      );
      assert.equal(reopenedService.listSnapshots().some((item) => item.id === snapshot.id), false);
      const invalid = reopenedService.bundle()["invalidSnapshots"];
      assert.equal(invalid.length, 1);
      assert.equal(invalid[0]?.["snapshotId"], snapshot.id);

      const rawAgain = new DatabaseSync(db);
      rawAgain.prepare("UPDATE workbench_config_snapshots SET payload_json=? WHERE id=?").run("{broken-json", snapshot.id);
      rawAgain.close();
      assert.throws(
        () => reopenedService.getSnapshot(snapshot.id),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "snapshot_integrity_failed",
      );
    });
  });

  it("cross-checks SQLite snapshot id, created_at and snapshot_hash columns and rejects unknown sensitive top-level fields", async () => {
    await withFixture(async ({ service, reopened, db }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const preview = service.resolve({ templateId: template.id });
      const freeze = () => service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: preview.previewDigest });
      const valid = freeze();
      const badHashColumn = freeze();
      const badCreatedColumn = freeze();
      const renamedId = freeze();
      const extraField = freeze();
      const renamedIdValue = `cfg-renamed-${renamedId.id.slice(-8)}`;
      const marker = "SNAPSHOT_TOP_LEVEL_SYNTHETIC_SECRET_92c1";
      const raw = new DatabaseSync(db);
      raw.prepare("UPDATE workbench_config_snapshots SET snapshot_hash=? WHERE id=?").run("0".repeat(64), badHashColumn.id);
      raw.prepare("UPDATE workbench_config_snapshots SET created_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z", badCreatedColumn.id);
      raw.prepare("UPDATE workbench_config_snapshots SET id=? WHERE id=?").run(renamedIdValue, renamedId.id);
      const extraRow = raw.prepare("SELECT payload_json FROM workbench_config_snapshots WHERE id=?").get(extraField.id) as { payload_json: string };
      const extraPayload: Record<string, unknown> = JSON.parse(extraRow.payload_json);
      extraPayload["apiKey"] = marker;
      raw.prepare("UPDATE workbench_config_snapshots SET payload_json=? WHERE id=?").run(JSON.stringify(extraPayload), extraField.id);
      raw.close();

      const reopenedService = reopened();
      const expectFailure = (id: string, expectedReason: string): void => {
        assert.throws(
          () => reopenedService.getSnapshot(id),
          (error: unknown) => {
            if (!(error instanceof Error) || !("code" in error) || error.code !== "snapshot_integrity_failed") return false;
            const reasons = "details" in error ? Reflect.get(error, "details") : null;
            const list = typeof reasons === "object" && reasons !== null ? Reflect.get(reasons, "reasons") : null;
            return Array.isArray(list) && list.includes(expectedReason) && !JSON.stringify(error).includes(marker);
          },
        );
      };
      expectFailure(badHashColumn.id, "sqlite_snapshot_hash_mismatch");
      expectFailure(badCreatedColumn.id, "sqlite_created_at_mismatch");
      expectFailure(renamedIdValue, "sqlite_id_mismatch");
      expectFailure(extraField.id, "unexpected_top_level_field");
      expectFailure(extraField.id, "sensitive_top_level_field");
      expectFailure(extraField.id, "sensitive_field_forbidden");

      const detailed = reopenedService.listSnapshotsDetailed();
      assert.deepEqual(detailed.snapshots.map((item) => item.id), [valid.id]);
      assert.equal(detailed.invalidSnapshots.length, 4);
      assert.equal(detailed.invalidSnapshots.some((item) => item.snapshotId === renamedIdValue && item.reasons.includes("sqlite_id_mismatch")), true);
      const bundleAfterRestart = reopenedService.bundle();
      assert.equal(JSON.stringify(bundleAfterRestart).includes(marker), false);
      const rawAgain = new DatabaseSync(db);
      const preserved = rawAgain.prepare("SELECT snapshot_hash FROM workbench_config_snapshots WHERE id=?").get(badHashColumn.id) as { snapshot_hash: string };
      rawAgain.close();
      assert.equal(preserved.snapshot_hash, "0".repeat(64), "invalid snapshot rows remain stored for explicit repair/diagnostics");
    });
  });

  it("does not infer real execution or verified models from incomplete facts and rejects route/model mismatches", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      assert.throws(
        () => service.resolve({ templateId: template.id, verificationFacts: { developer: "verified" } }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "validation_error",
      );
      const missingSource = service.resolve({ templateId: template.id });
      assert.equal(missingSource.independence.report.differentSessions, false);
      assert.equal(missingSource.independence.report.passed, false);
      assert.equal(missingSource.checks.strictPolicySatisfied, false);
      assert.equal(missingSource.roles.developer.display.modelVerified, false);
      assert.equal(missingSource.independence.configurationPrecheck.independentSessionConfigurationValid, true);
      assert.equal(missingSource.independence.executionFacts.observed, false);
    }, {
      facts: ({ role }) => role === "developer" ? {
        verificationStatus: "verified", returnedModel: "gemini-2.5-pro", verifiedUpstreamModel: "gemini-2.5-pro", verificationReason: "missing source metadata",
      } : role === "reviewer" ? {
        verificationStatus: "verified", returnedModel: "gpt-6.3-astra", verifiedUpstreamModel: "gpt-6.3-astra", verificationReason: "missing source metadata",
      } : {
        verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none",
      },
    });

    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const resolution = service.resolve({ templateId: template.id });
      assert.equal(resolution.roles.developer.display.verificationStatus, "alias_mismatch");
      assert.equal(resolution.roles.developer.display.modelVerified, false);
      assert.equal(resolution.independence.report.passed, false);
      assert.equal(resolution.checks.strictPolicySatisfied, false);
    }, {
      facts: ({ role, connection }) => role === "developer" ? {
        verificationStatus: "verified", returnedModel: "gemini-2.5-pro", verifiedUpstreamModel: "deepseek-chat", verificationReason: "route mismatch",
        executionMode: "real_cli", isAi: true, runId: "run-developer", connectionId: connection?.id, connectionVersion: connection?.configVersion,
        provider: connection?.provider, upstreamRequestId: "req-developer",
      } : role === "reviewer" ? {
        verificationStatus: "verified", returnedModel: "gpt-6.3-astra", verifiedUpstreamModel: "gpt-6.3-astra", verificationReason: "bound reviewer",
        executionMode: "real_cli", isAi: true, runId: "run-reviewer", connectionId: connection?.id, connectionVersion: connection?.configVersion,
        provider: connection?.provider,
      } : {
        verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none",
      },
    });

    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const resolution = service.resolve({ templateId: template.id });
      assert.equal(resolution.roles.developer.display.modelVerified, false);
      assert.equal(resolution.independence.report.passed, false);
      assert.equal(resolution.independence.report.differentSessions, false);
      assert.equal(resolution.independence.executionFacts.observed, false);
    }, {
      facts: ({ role, connection }) => role === "developer" ? {
        verificationStatus: "verified", returnedModel: "gemini-2.5-pro", verifiedUpstreamModel: "gemini-2.5-pro", verificationReason: "route does not match",
        executionMode: "real_cli", isAi: true, runId: "run-developer", connectionId: "conn-other", connectionVersion: connection?.configVersion,
        provider: connection?.provider, upstreamRequestId: "req-developer",
      } : role === "reviewer" ? {
        verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none",
      } : {
        verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none",
      },
    });
  });

  it("binds verified facts to fixed/current/fact connection versions and rejects non-real or non-AI session sources", async () => {
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      service.updateConnection(connections.developer.id, { expectedConfigVersion: 1, name: "Developer Connection Upgraded" });
      const resolution = service.resolve({ templateId: template.id });
      assert.equal(resolution.roles.developer.display.modelVerified, false, "stale fixed role connection must not be labeled verified");
      assert.equal(resolution.independence.report.passed, false);
      assert.equal(resolution.checks.strictPolicySatisfied, false);
    }, {
      facts: ({ role, connection }) => {
        if (role === "tester") return {
          verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none", executionMode: "legacy_unverified", isAi: false,
        };
        const model = role === "developer" ? "gemini-2.5-pro" : "gpt-6.3-astra";
        return {
          verificationStatus: "verified", returnedModel: model, verifiedUpstreamModel: model, verificationReason: "bound to current connection",
          executionMode: "real_cli", isAi: true, runId: `run-${role}`, connectionId: connection?.id,
          connectionVersion: connection?.configVersion, provider: connection?.provider,
          ...(connection?.viaGateway ? { upstreamRequestId: `req-${role}` } : {}),
        };
      },
    });

    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections));
      const resolution = service.resolve({ templateId: template.id });
      assert.equal(resolution.roles.developer.display.modelVerified, false);
      assert.equal(resolution.independence.report.differentSessions, false);
    }, {
      facts: ({ role, connection }) => role === "developer" ? {
        verificationStatus: "verified", returnedModel: "gemini-2.5-pro", verifiedUpstreamModel: "gemini-2.5-pro", verificationReason: "fact version mismatch",
        executionMode: "real_cli", isAi: true, runId: "run-developer", connectionId: connection?.id,
        connectionVersion: 999, provider: connection?.provider, upstreamRequestId: "req-developer",
      } : role === "reviewer" ? {
        verificationStatus: "verified", returnedModel: "gpt-6.3-astra", verifiedUpstreamModel: "gpt-6.3-astra", verificationReason: "bound",
        executionMode: "real_cli", isAi: true, runId: "run-reviewer", connectionId: connection?.id,
        connectionVersion: connection?.configVersion, provider: connection?.provider,
      } : {
        verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none",
      },
    });

    let sourceMode: NonNullable<OfflineModelVerificationFact["executionMode"]> = "mock";
    let sourceIsAi = true;
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections, "independent_session"));
      for (const testCase of [
        { mode: "mock" as const, isAi: true },
        { mode: "fake_cli" as const, isAi: true },
        { mode: "legacy_unverified" as const, isAi: true },
        { mode: "real_cli" as const, isAi: false },
      ]) {
        sourceMode = testCase.mode;
        sourceIsAi = testCase.isAi;
        const resolution = service.resolve({ templateId: template.id });
        assert.equal(resolution.independence.executionFacts.observed, false);
        assert.equal(resolution.independence.report.differentSessions, false);
        assert.equal(resolution.independence.report.passed, false);
        assert.equal(resolution.testerIndependence.realSessionObserved, false);
        assert.equal(resolution.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), false);
      }
    }, {
      facts: ({ role }) => {
        return {
          verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null,
          verificationReason: "session source filter", executionMode: role === "reviewer" ? "real_cli" : sourceMode,
          isAi: role === "reviewer" ? true : sourceIsAi, runId: `run-${role}`,
        };
      },
    });
  });

  it("reports session-home conflicts as configuration failures without presenting simulated sessions as real evidence", async () => {
    await withFixture(async ({ service, db }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections, "independent_session"));
      const designerHome = connections.designer.sessionHomeEnvVar;
      assert.ok(designerHome !== null);
      const raw = new DatabaseSync(db);
      const row = raw.prepare("SELECT payload_json FROM workbench_connections WHERE id=?").get(connections.reviewer.id) as { payload_json: string };
      const reviewerPayload: Record<string, unknown> = JSON.parse(row.payload_json);
      reviewerPayload["sessionHomeEnvVar"] = designerHome;
      raw.prepare("UPDATE workbench_connections SET payload_json=? WHERE id=?").run(JSON.stringify(reviewerPayload), connections.reviewer.id);
      raw.close();
      const conflict = service.resolve({ templateId: template.id });
      assert.equal(conflict.checks.configurationValid, false);
      assert.equal(conflict.independence.configurationPrecheck.sessionHomeConflict, true);
      assert.equal(conflict.independence.configurationPrecheck.independentSessionConfigurationValid, false);
      assert.equal(conflict.independence.executionFacts.observed, true, "session facts remain distinct from the configuration conflict");
      assert.equal(conflict.independence.report.differentSessions, false);
      assert.equal(conflict.independence.report.passed, false);
      assert.equal(conflict.independence.report.effectiveLevel, "unverified");
      assert.equal(conflict.checks.strictPolicySatisfied, false);
      assert.equal(conflict.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), false);
      assert.equal(conflict.checks.warnings.some((item) => item.includes("会话目录引用存在冲突")), true);
    }, {
      facts: ({ role, connection }) => {
        if (role === "tester") return {
          verificationStatus: "unverified_missing_model", returnedModel: null, verifiedUpstreamModel: null, verificationReason: "none",
        };
        const model = role === "developer" ? "gemini-2.5-pro" : "gpt-6.3-astra";
        return {
          verificationStatus: "verified", returnedModel: model, verifiedUpstreamModel: model, verificationReason: "session conflict fixture",
          executionMode: "real_cli", isAi: true, runId: `run-${role}`, connectionId: connection?.id,
          connectionVersion: connection?.configVersion, provider: connection?.provider,
          ...(connection?.viaGateway ? { upstreamRequestId: `req-${role}` } : {}),
        };
      },
    });
  });

  it("requires non-verified model facts to carry the fixed/current connection identity before counting real AI session evidence", async () => {
    type SessionRole = "developer" | "reviewer" | "tester";
    type MismatchField = "connectionId" | "connectionVersion" | "provider";
    let mismatch: { readonly role: SessionRole; readonly field: MismatchField } | null = null;
    await withFixture(async ({ service }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections, "independent_session"));
      const valid = service.resolve({ templateId: template.id });
      assert.equal(valid.independence.report.differentSessions, true);
      assert.equal(valid.independence.report.passed, true);
      assert.equal(valid.independence.report.effectiveLevel, "independent_session_only");
      assert.equal(valid.independence.executionFacts.observed, true);
      assert.equal(valid.independence.executionFacts.note.includes("不同会话标识"), true);
      assert.equal(valid.testerIndependence.realSessionObserved, true);
      assert.equal(valid.roles.developer.display.modelVerified, false);
      assert.equal(valid.roles.reviewer.display.modelVerified, false);
      assert.equal(valid.checks.strictPolicySatisfied, false, "independent_session must not be upgraded to strict_cross_model");
      const snapshot = service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: valid.previewDigest });
      assert.equal(snapshot.resolution.independence.report.effectiveLevel, "independent_session_only");
      assert.equal(snapshot.resolution.independence.executionFacts.observed, true);
      assert.equal(snapshot.resolution.checks.strictPolicySatisfied, false);

      for (const role of ["developer", "reviewer", "tester"] as const) {
        for (const field of ["connectionId", "connectionVersion", "provider"] as const) {
          mismatch = { role, field };
          const resolution = service.resolve({ templateId: template.id });
          if (role === "tester") {
            assert.equal(resolution.independence.executionFacts.observed, true, "Developer/Reviewer evidence remains independent of Tester metadata");
            assert.equal(resolution.testerIndependence.realSessionObserved, false, `Tester ${field} mismatch must invalidate Tester session evidence`);
          } else {
            assert.equal(resolution.independence.executionFacts.observed, false, `${role} ${field} mismatch must invalidate real session evidence`);
            assert.equal(resolution.independence.report.differentSessions, false);
            assert.equal(resolution.independence.report.passed, false);
          }
        }
      }
      mismatch = null;
      service.updateConnection(connections.developer.id, { expectedConfigVersion: 1, name: "Developer Connection Stale For Session Evidence" });
      const staleRole = service.resolve({ templateId: template.id });
      assert.equal(staleRole.independence.executionFacts.observed, false, "a role pinned to an expired connection version cannot reuse current-version session evidence");
      assert.equal(staleRole.roles.developer.display.modelVerified, false);
      assert.equal(staleRole.independence.report.passed, false);
    }, {
      facts: ({ role, connection }) => {
        let connectionId = connection?.id ?? "missing-connection";
        let connectionVersion = connection?.configVersion ?? 0;
        let provider: string = connection?.provider ?? "missing-provider";
        if (mismatch !== null && role === mismatch.role) {
          if (mismatch.field === "connectionId") connectionId = `${connectionId}-other`;
          else if (mismatch.field === "connectionVersion") connectionVersion += 1;
          else provider = `${provider}-other`;
        }
        const model = role === "developer" ? "gemini-2.5-pro" : role === "reviewer" ? "gpt-6.3-astra" : role === "tester" ? "deepseek-chat" : "gpt-6.3-astra";
        return {
          verificationStatus: "unverified_missing_model", returnedModel: model, verifiedUpstreamModel: null,
          verificationReason: "real AI session occurred but model identity remains unverified",
          executionMode: "real_cli", isAi: true, runId: `session-${role}`, connectionId, connectionVersion, provider,
        };
      },
    });
  });

  it("distinguishes equal session IDs from a session-home conflict and preserves the raw fact conclusion in notes and snapshots", async () => {
    let developerRunId = "same-session";
    let reviewerRunId = "same-session";
    await withFixture(async ({ service, db }) => {
      const connections = createConnections(service);
      const template = service.createTemplate(templatePayload(connections, "independent_session"));
      const sameSession = service.resolve({ templateId: template.id });
      assert.equal(sameSession.checks.configurationValid, true);
      assert.equal(sameSession.independence.executionFacts.observed, true);
      assert.equal(sameSession.independence.report.differentSessions, false);
      assert.equal(sameSession.independence.report.passed, false);
      assert.match(sameSession.independence.executionFacts.note, /使用了相同会话/);
      assert.doesNotMatch(sameSession.independence.executionFacts.note, /目录配置冲突/);
      assert.equal(sameSession.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), false);
      const sameSnapshot = service.freezeSnapshot({ templateId: template.id, expectedPreviewDigest: sameSession.previewDigest });
      assert.equal(sameSnapshot.resolution.independence.executionFacts.note, sameSession.independence.executionFacts.note);
      assert.equal(sameSnapshot.resolution.independence.report.passed, false);

      developerRunId = "independent-developer-session";
      reviewerRunId = "independent-reviewer-session";
      const designerHome = connections.designer.sessionHomeEnvVar;
      assert.ok(designerHome !== null);
      const raw = new DatabaseSync(db);
      const row = raw.prepare("SELECT payload_json FROM workbench_connections WHERE id=?").get(connections.reviewer.id) as { payload_json: string };
      const reviewerPayload: Record<string, unknown> = JSON.parse(row.payload_json);
      reviewerPayload["sessionHomeEnvVar"] = designerHome;
      raw.prepare("UPDATE workbench_connections SET payload_json=? WHERE id=?").run(JSON.stringify(reviewerPayload), connections.reviewer.id);
      raw.close();

      const conflict = service.resolve({ templateId: template.id });
      assert.equal(conflict.checks.configurationValid, false);
      assert.equal(conflict.independence.configurationPrecheck.sessionHomeConflict, true);
      assert.equal(conflict.independence.executionFacts.observed, true);
      assert.equal(conflict.independence.report.differentSessions, false, "directory conflict overrides the effective independence conclusion");
      assert.equal(conflict.independence.report.passed, false);
      assert.match(conflict.independence.executionFacts.note, /不同会话标识/);
      assert.match(conflict.independence.executionFacts.note, /目录配置冲突/);
      assert.doesNotMatch(conflict.independence.executionFacts.note, /使用了相同会话/);
      assert.equal(conflict.checks.warnings.some((item) => item.includes("当前仅满足独立会话策略")), false);
    }, {
      facts: ({ role, connection }) => {
        const model = role === "developer" ? "gemini-2.5-pro" : role === "reviewer" ? "gpt-6.3-astra" : role === "tester" ? "deepseek-chat" : "gpt-6.3-astra";
        return {
          verificationStatus: "unverified_missing_model", returnedModel: model, verifiedUpstreamModel: null,
          verificationReason: "session-only fact", executionMode: "real_cli", isAi: true,
          runId: role === "developer" ? developerRunId : role === "reviewer" ? reviewerRunId : "tester-session",
          connectionId: connection?.id, connectionVersion: connection?.configVersion, provider: connection?.provider,
        };
      },
    });
  });
});
