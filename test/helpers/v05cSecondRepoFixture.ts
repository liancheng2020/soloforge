import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { V05C_PROJECT_PROFILE_BINDING_SCHEMA, type ProjectProfileOfflineRoleProvider, type ProjectProfileTaskBinding } from "../../src/projectProfileVerifier.js";
import { redactUnknown } from "../../src/redaction.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../../src/roleConfigService.js";
import { RoleConfigStore, insertSnapshotRecord } from "../../src/roleConfigStore.js";
import type { ConnectionView, RoleConfig } from "../../src/roleConfigTypes.js";
import { SqliteStateStore } from "../../src/stateStore.js";
import type { AgentRole, NumberedAcceptanceCriterion } from "../../src/types.js";
import type { V02BTestPlanExpectedCase } from "../../src/v02bVerifier.js";
import { V02C_LIMIT_DEFAULTS, type V02CLimits } from "../../src/v02cTypes.js";
import { ProjectService, WorkbenchStore, type ProjectRecord } from "../../src/workbench.js";
import { V03B1_TASK_SCHEMA, V03B1_EXECUTION_MODE } from "../../src/workbenchTaskService.js";
import { canonicalJson, connectionFactory, git, sha256 } from "./workbenchFixture.js";

const v05cConnectionPayload = connectionFactory("V05C_REUSE", "V05C Reuse Fixture");

export const BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA = "v05c-fixture-manifest.1" as const;
export const BALANCE_SENTINEL_EXPECTED_VERSION = "0.1.6" as const;

export function resolveSoloForgeRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cursor = here;
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(cursor, "package.json");
    const fixturePath = path.join(cursor, "test", "fixtures", "dsh-balance-sentinel", "manifest.json");
    if (existsSync(pkgPath) && existsSync(fixturePath)) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  throw new Error(`Unable to locate SoloForge repository root containing test/fixtures/dsh-balance-sentinel from ${here}`);
}

export function resolveBalanceSentinelSourceDir(): string {
  if (process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"]) {
    return path.resolve(process.env["SOLOFORGE_BALANCE_SENTINEL_DIR"]);
  }
  return path.join(resolveSoloForgeRepoRoot(), "test", "fixtures", "dsh-balance-sentinel");
}

export interface VerifiedFixtureManifest {
  readonly schemaVersion: typeof BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA;
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly fileCount: number;
  readonly files: Readonly<Record<string, string>>;
}

export async function captureDirectoryManifest(
  rootDir: string,
  skipNames: ReadonlySet<string> = new Set([".git", "node_modules"]),
): Promise<Readonly<Record<string, string>>> {
  const out: Record<string, string> = {};
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (skipNames.has(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        const buf = await readFile(abs);
        out[rel] = createHash("sha256").update(buf).digest("hex");
      }
    }
  };
  await walk(rootDir, "");
  return out;
}

export async function verifyBalanceSentinelFixtureManifest(
  sourceDir: string = resolveBalanceSentinelSourceDir(),
): Promise<VerifiedFixtureManifest> {
  const manifestPath = path.join(sourceDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Balance sentinel offline fixture manifest missing: ${manifestPath}`);
  }
  const rawManifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  if (rawManifest["schemaVersion"] !== BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA) {
    throw new Error(`Invalid fixture manifest schemaVersion: ${String(rawManifest["schemaVersion"])}`);
  }
  if (rawManifest["name"] !== "dsh-balance-sentinel") {
    throw new Error(`Unexpected fixture package name: ${String(rawManifest["name"])}`);
  }
  if (rawManifest["version"] !== BALANCE_SENTINEL_EXPECTED_VERSION) {
    throw new Error(
      `Unexpected fixture manifest version: expected ${BALANCE_SENTINEL_EXPECTED_VERSION}, got ${String(rawManifest["version"])}`,
    );
  }
  const expectedFiles = rawManifest["files"];
  if (typeof expectedFiles !== "object" || expectedFiles === null || Array.isArray(expectedFiles)) {
    throw new Error("Fixture manifest files map is missing or invalid.");
  }
  const filesRecord = expectedFiles as Record<string, unknown>;
  const expectedKeys = Object.keys(filesRecord).sort();
  if (rawManifest["fileCount"] !== expectedKeys.length) {
    throw new Error(
      `Fixture manifest fileCount (${String(rawManifest["fileCount"])}) does not match files entry count (${String(expectedKeys.length)}).`,
    );
  }

  const pkgJsonPath = path.join(sourceDir, "package.json");
  const pkg = JSON.parse(await readFile(pkgJsonPath, "utf8")) as Record<string, unknown>;
  if (pkg["name"] !== rawManifest["name"] || pkg["version"] !== rawManifest["version"]) {
    throw new Error(
      `Fixture package.json (${String(pkg["name"])}@${String(pkg["version"])}) does not match manifest (${String(rawManifest["name"])}@${String(rawManifest["version"])}).`,
    );
  }

  const actualManifest = await captureDirectoryManifest(
    sourceDir,
    new Set([".git", "node_modules", "manifest.json"]),
  );
  const actualKeys = Object.keys(actualManifest).sort();
  const missing = expectedKeys.filter((k) => !(k in actualManifest));
  const extra = actualKeys.filter((k) => !(k in filesRecord));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `Fixture file list mismatch (missing=[${missing.join(", ")}], extra=[${extra.join(", ")}]).`,
    );
  }
  for (const relPath of expectedKeys) {
    const expectedHash = filesRecord[relPath];
    const actualHash = actualManifest[relPath];
    if (typeof expectedHash !== "string" || actualHash !== expectedHash) {
      throw new Error(
        `Fixture SHA-256 mismatch for ${relPath}: expected ${String(expectedHash)}, actual ${String(actualHash)}.`,
      );
    }
  }

  return {
    schemaVersion: BALANCE_SENTINEL_FIXTURE_MANIFEST_SCHEMA,
    name: rawManifest["name"] as string,
    version: rawManifest["version"] as string,
    license: String(rawManifest["license"] ?? "MIT"),
    fileCount: expectedKeys.length,
    files: filesRecord as Readonly<Record<string, string>>,
  };
}

export interface GitRepoStateSnapshot {
  readonly branch: string;
  readonly headSha: string;
  readonly statusPorcelain: string;
  readonly stagedDiff: string;
  readonly unstagedDiff: string;
  readonly refs: string;
}

export function captureGitRepoState(repoDir: string): GitRepoStateSnapshot {
  return {
    branch: git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"),
    headSha: git(repoDir, "rev-parse", "HEAD"),
    statusPorcelain: git(repoDir, "status", "--porcelain=v1"),
    stagedDiff: git(repoDir, "diff", "--cached"),
    unstagedDiff: git(repoDir, "diff"),
    refs: git(repoDir, "for-each-ref", "--format=%(refname) %(objectname)"),
  };
}

export function listBareRemoteBranches(bareDir: string): ReadonlyMap<string, string> {
  const out = git(bareDir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const map = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [ref, sha] = trimmed.split(/\s+/, 2);
    if (ref && sha) map.set(ref, sha);
  }
  return map;
}

export interface IsolatedRepoFixture {
  readonly rootDir: string;
  readonly repoDir: string;
  readonly bareRemoteDir: string;
  readonly baselineSha: string;
  readonly sourceDir: string | null;
  readonly sourceManifestBefore: Readonly<Record<string, string>> | null;
  readonly fixtureManifest: VerifiedFixtureManifest | null;
  cleanup(): Promise<void>;
}

export async function createBalanceSentinelIsolatedRepo(options?: {
  readonly withDirtyUserRepo?: boolean;
  readonly sourceDir?: string;
  readonly parentDir?: string;
}): Promise<IsolatedRepoFixture> {
  const sourceDir = options?.sourceDir ?? resolveBalanceSentinelSourceDir();
  const srcStat = await stat(sourceDir);
  if (!srcStat.isDirectory()) {
    throw new Error(`dsh-balance-sentinel fixture directory not found: ${sourceDir}`);
  }
  const fixtureManifest = await verifyBalanceSentinelFixtureManifest(sourceDir);
  const sourceManifestBefore = await captureDirectoryManifest(sourceDir);

  const rootDir = await mkdtemp(path.join(options?.parentDir ?? os.tmpdir(), "sf-v05c-sentinel-"));
  const bareRemoteDir = path.join(rootDir, "remote.git");
  const repoDir = path.join(rootDir, "user-repo");
  await mkdir(bareRemoteDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  await cp(sourceDir, repoDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== ".git" && base !== "node_modules" && base !== "manifest.json";
    },
  });

  git(bareRemoteDir, "init", "--bare", "-b", "main");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "sentinel-test@example.invalid");
  git(repoDir, "config", "user.name", "SoloForge Isolated Fixture");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-m", "init: freeze dsh-balance-sentinel@0.1.6 baseline copy");
  git(repoDir, "remote", "add", "origin", bareRemoteDir);
  git(repoDir, "push", "-u", "origin", "main");
  const baselineSha = git(repoDir, "rev-parse", "HEAD");

  if (options?.withDirtyUserRepo) {
    await writeFile(path.join(repoDir, "local-user-notes.txt"), "untracked user notes must remain untouched\n", "utf8");
  }

  return {
    rootDir,
    repoDir,
    bareRemoteDir,
    baselineSha,
    sourceDir,
    sourceManifestBefore,
    fixtureManifest,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

export async function createPythonQuotaGuardRepo(options?: {
  readonly withDirtyUserRepo?: boolean;
  readonly parentDir?: string;
}): Promise<IsolatedRepoFixture> {
  const rootDir = await mkdtemp(path.join(options?.parentDir ?? os.tmpdir(), "sf-v05c-python-"));
  const bareRemoteDir = path.join(rootDir, "remote.git");
  const repoDir = path.join(rootDir, "user-repo");
  await mkdir(bareRemoteDir, { recursive: true });
  await mkdir(path.join(repoDir, "quota_guard"), { recursive: true });
  await mkdir(path.join(repoDir, "tests"), { recursive: true });

  await writeFile(
    path.join(repoDir, "pyproject.toml"),
    [
      "[project]",
      'name = "quota-guard"',
      'version = "0.1.0"',
      'description = "Offline Python quota threshold guard fixture for multi-stack verification"',
      'requires-python = ">=3.10"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(repoDir, "README.md"),
    "# quota-guard\n\nOffline Python 3 fixture repository for SoloForge multi-stack reuse verification.\n",
    "utf8",
  );
  await writeFile(path.join(repoDir, "quota_guard", "__init__.py"), "from .guard import classify_quota, evaluate_transition\n", "utf8");
  await writeFile(
    path.join(repoDir, "quota_guard", "guard.py"),
    [
      "from __future__ import annotations",
      "",
      "def classify_quota(remaining: float, warn: float = 20.0, critical: float = 5.0) -> str:",
      "    if remaining < critical:",
      '        return "critical"',
      "    if remaining < warn:",
      '        return "warn"',
      '    return "normal"',
      "",
      "def evaluate_transition(prev_level: str, remaining: float | None, warn: float = 20.0, critical: float = 5.0) -> dict[str, object]:",
      "    # Baseline bug: returns normal when remaining is None (query failure).",
      "    if remaining is None:",
      '        return {"level": "normal", "notify": "recovered", "ok": False}',
      "    next_level = classify_quota(remaining, warn, critical)",
      "    if next_level == prev_level:",
      '        return {"level": next_level, "notify": None, "ok": True}',
      '    notify = "recovered" if next_level == "normal" else next_level',
      '    return {"level": next_level, "notify": notify, "ok": True}',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(repoDir, "tests", "test_guard.py"),
    [
      "import unittest",
      "from quota_guard.guard import classify_quota",
      "",
      "class QuotaGuardBaselineTest(unittest.TestCase):",
      "    def test_classify_levels(self) -> None:",
      '        self.assertEqual(classify_quota(30.0), "normal")',
      '        self.assertEqual(classify_quota(10.0), "warn")',
      '        self.assertEqual(classify_quota(2.0), "critical")',
      "",
      'if __name__ == "__main__":',
      "    unittest.main()",
      "",
    ].join("\n"),
    "utf8",
  );

  git(bareRemoteDir, "init", "--bare", "-b", "main");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "python-test@example.invalid");
  git(repoDir, "config", "user.name", "SoloForge Python Fixture");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-m", "init: baseline python quota guard");
  git(repoDir, "remote", "add", "origin", bareRemoteDir);
  git(repoDir, "push", "-u", "origin", "main");
  const baselineSha = git(repoDir, "rev-parse", "HEAD");

  if (options?.withDirtyUserRepo) {
    await writeFile(path.join(repoDir, "scratch-local.txt"), "dirty user file in python repo\n", "utf8");
  }

  return {
    rootDir,
    repoDir,
    bareRemoteDir,
    baselineSha,
    sourceDir: null,
    sourceManifestBefore: null,
    fixtureManifest: null,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

export function createProjectProfileTaskBinding(
  project: Pick<ProjectRecord, "id" | "name" | "path" | "commands" | "allowedPaths" | "forbiddenPaths" | "hardLimits">,
  baselineSha: string,
  constraints: string | null = null,
): ProjectProfileTaskBinding {
  return {
    schemaVersion: V05C_PROJECT_PROFILE_BINDING_SCHEMA,
    projectId: project.id,
    projectName: project.name,
    rootPath: project.path,
    baselineSha,
    allowedPaths: [...project.allowedPaths],
    forbiddenPaths: [...project.forbiddenPaths],
    protectedPaths: [...project.hardLimits.protectedPaths],
    commands: {
      typecheck: project.commands.typecheck,
      build: project.commands.build,
      test: project.commands.test,
    },
    constraints,
    requiresProfileEvidence: true,
  };
}

export function buildBalanceSentinelRegressionScriptSource(): string {
  return [
    "#!/usr/bin/env node",
    "// Offline deterministic regression for balance-sentinel query-failure & restart recovery.",
    "import assert from 'node:assert/strict';",
    "import { mkdtempSync, rmSync } from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    "",
    "const asJson = process.argv.includes('--json');",
    "const isolated = mkdtempSync(path.join(os.tmpdir(), 'bs-qfr-reg-'));",
    "process.env.HOME = isolated;",
    "process.env.DSH_HOME = path.join(isolated, 'dsh');",
    "",
    "try {",
    "  const { applyBalance, deliverPending, RECOVERY_COOLDOWN_MS } = await import('../lib/balance.js');",
    "  const { loadState, saveState } = await import('../lib/state.js');",
    "",
    "  const th = { warn: 20, critical: 5 };",
    "  const notify = { enabled: true, sign: false };",
    "  const webhook = { channel: 'feishu', url: 'https://open.feishu.invalid/open-apis/bot/v2/hook/offline-test', secret: '' };",
    "  const sent = [];",
    "  const notifier = {",
    "    async send(_wh, title, text) {",
    "      sent.push({ title, text });",
    "      return { ok: true, status: 200 };",
    "    },",
    "  };",
    "",
    "  let state = loadState();",
    "  state.webhook = webhook;",
    "  const t0 = 1_760_000_000_000;",
    "",
    "  const runStep = async (label, fr, nowMs) => {",
    "    const transition = applyBalance(state, fr, th, nowMs);",
    "    const delivery = await deliverPending(state, notifier, notify, nowMs, false, { balance: th });",
    "    saveState(state);",
    "    return { label, transition, delivery };",
    "  };",
    "",
    "  // Exact sequence: 30 -> 10 -> 8 -> 2 -> fail -> restart -> fail -> 30 -> 30",
    "  await runStep('30-init', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0);",
    "  assert.equal(state.alert.level, 'normal');",
    "  assert.equal(sent.length, 0);",
    "",
    "  const s10 = await runStep('10-warn', { ok: true, wallets: [{ currency: 'CNY', total: 10 }] }, t0 + 60_000);",
    "  assert.equal(state.alert.level, 'warn');",
    "  assert.equal(s10.delivery?.delivered, 'warn');",
    "  assert.equal(sent.length, 1);",
    "  assert.equal(sent[0].title, '余额哨兵 · DeepSeek 余额预警：¥10.00，低于 ¥20.00');",
    "  assert.match(sent[0].text, /当前余额：¥10\.00/);",
    "",
    "  const s8 = await runStep('8-warn', { ok: true, wallets: [{ currency: 'CNY', total: 8 }] }, t0 + 120_000);",
    "  assert.equal(state.alert.level, 'warn');",
    "  assert.equal(s8.delivery, null);",
    "  assert.equal(sent.length, 1);",
    "",
    "  const s2 = await runStep('2-critical', { ok: true, wallets: [{ currency: 'CNY', total: 2 }] }, t0 + 180_000);",
    "  assert.equal(state.alert.level, 'critical');",
    "  assert.equal(s2.delivery?.delivered, 'critical');",
    "  assert.equal(sent.length, 2);",
    "  assert.equal(sent[1].title, '余额哨兵 · DeepSeek 余额告急：¥2.00，低于 ¥5.00');",
    "  assert.match(sent[1].text, /当前余额：¥2\.00/);",
    "",
    "  const sFail1 = await runStep('fail-before-restart', { ok: false, reason: 'network' }, t0 + 240_000);",
    "  assert.equal(state.alert.level, 'critical');",
    "  assert.equal(state.balance.ok, false);",
    "  assert.equal(sFail1.delivery, null);",
    "  assert.equal(sent.length, 2);",
    "",
    "  // Simulate process restart via disk reload",
    "  state = loadState();",
    "  assert.equal(state.alert.level, 'critical');",
    "  assert.equal(state.balance.ok, false);",
    "",
    "  const sFail2 = await runStep('fail-after-restart', { ok: false, reason: 'http-503' }, t0 + 300_000);",
    "  assert.equal(state.alert.level, 'critical');",
    "  assert.equal(state.balance.ok, false);",
    "  assert.equal(sFail2.delivery, null);",
    "  assert.equal(sent.length, 2);",
    "",
    "  const ready = t0 + 180_000 + RECOVERY_COOLDOWN_MS;",
    "  await runStep('early-topup', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0 + 310_000);",
    "  assert.equal(state.pending?.kind, 'recovered');",
    "  await runStep('failed-at-deadline', { ok: false, reason: 'offline' }, ready);",
    "  assert.equal(sent.length, 2);",
    "  state = loadState();",
    "  await runStep('failed-after-restart', { ok: false, reason: 'offline' }, ready + 500);",
    "  assert.equal(state.pending?.kind, 'recovered');",
    "  assert.equal(sent.length, 2);",
    "  const sRecover = await runStep('30-recover', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0 + 180_000 + RECOVERY_COOLDOWN_MS + 1000);",
    "  assert.equal(state.alert.level, 'normal');",
    "  assert.equal(sRecover.delivery?.delivered, 'recovered');",
    "  assert.equal(sent.length, 3);",
    "  assert.equal(sent[2].title, '余额哨兵 · DeepSeek 余额已恢复：¥30.00');",
    "  assert.match(sent[2].text, /高于预警阈值 ¥20\.00/);",
    "",
    "  const sDup = await runStep('30-repeat', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0 + 180_000 + RECOVERY_COOLDOWN_MS + 60_000);",
    "  assert.equal(state.alert.level, 'normal');",
    "  assert.equal(sDup.delivery, null);",
    "  assert.equal(sent.length, 3);",
    "",
    "  const later = ready + 2 * RECOVERY_COOLDOWN_MS;",
    "  applyBalance(state, { ok: true, wallets: [{ currency: 'CNY', total: 10 }] }, th, later);",
    "  await deliverPending(state, { send: async () => ({ ok: false, retryable: true, status: 503 }) }, notify, later, false, {});",
    "  assert.equal(state.pending?.attempts, 1);",
    "  await runStep('second-episode-failure', { ok: false, reason: 'offline' }, later + 1000);",
    "  state = loadState();",
    "  await runStep('undelivered-topup', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, later + 2000);",
    "  assert.equal(state.pending, null);",
    "  assert.equal(sent.length, 3);",
    "  if (asJson) {",
    "    process.stdout.write(`${JSON.stringify({ passed: true, notificationCount: sent.length, titles: sent.map((n) => n.title) })}\n`);",
    "  } else {",
    "    console.log('QUERY_FAILURE_RECOVERY_REGRESSION_OK');",
    "  }",
    "} finally {",
    "  rmSync(isolated, { recursive: true, force: true });",
    "}",
    "",
  ].join("\n");
}

export function buildBalanceSentinelIndependentCasesScriptSource(): string {
  return [
    "import { spawnSync } from 'node:child_process';",
    "import { existsSync, mkdirSync, rmSync } from 'node:fs';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "",
    "const args = process.argv.slice(2);",
    "const flagVal = (flag) => { const idx = args.indexOf(flag); return idx >= 0 ? args[idx + 1] : undefined; };",
    "const workspaceDir = flagVal('--workspace') || process.env.SOLOFORGE_CLEAN_REPO_DIR || process.cwd();",
    "const dataRoot = flagVal('--data-dir') || process.env.SOLOFORGE_ISOLATED_DATA_DIR || path.join(workspaceDir, '.tmp-data');",
    "const cases = [];",
    "const telemetry = { sequences: {}, notifications: [] };",
    "",
    "const balanceMod = await import(pathToFileURL(path.join(workspaceDir, 'lib', 'balance.js')).href);",
    "const stateMod = await import(pathToFileURL(path.join(workspaceDir, 'lib', 'state.js')).href);",
    "const { applyBalance, deliverPending, RECOVERY_COOLDOWN_MS } = balanceMod;",
    "const { loadState, saveState } = stateMod;",
    "",
    "const webhook = { channel: 'feishu', url: 'https://open.feishu.invalid/open-apis/bot/v2/hook/independent-case', secret: '' };",
    "const notify = { enabled: true, sign: false };",
    "const th = { warn: 20, critical: 5 };",
    "",
    "function makeNotifier(records, getStep) {",
    "  return {",
    "    async send(_wh, title, text) {",
    "      records.push({ index: records.length + 1, step: getStep(), title, text, kind: null });",
    "      return { ok: true, status: 200 };",
    "    },",
    "  };",
    "}",
    "",
    "// AC-1: Exact step-by-step sequence 30 -> 10 -> 8 -> 2 -> fail -> restart -> fail -> 30 -> 30",
    "{",
    "  const dshDir = path.join(dataRoot, 'ac1-seq');",
    "  rmSync(dshDir, { recursive: true, force: true });",
    "  mkdirSync(dshDir, { recursive: true });",
    "  process.env.DSH_HOME = dshDir;",
    "  const sent = [];",
    "  let currentStep = '';",
    "  const notifier = makeNotifier(sent, () => currentStep);",
    "  let state = loadState();",
    "  state.webhook = webhook;",
    "  const t0 = 1_761_000_000_000;",
    "  const trace = [];",
    "  const errors = [];",
    "  const execStep = async (stepName, fr, nowMs, expect) => {",
    "    currentStep = stepName;",
    "    const prevSentLen = sent.length;",
    "    const transition = applyBalance(state, fr, th, nowMs);",
    "    const delivery = await deliverPending(state, notifier, notify, nowMs, false, { balance: th });",
    "    saveState(state);",
    "    const deliveredKind = delivery && typeof delivery === 'object' ? (delivery.delivered ?? null) : null;",
    "    const newCount = sent.length - prevSentLen;",
    "    if (newCount > 0) sent[sent.length - 1].kind = deliveredKind;",
    "    trace.push({ step: stepName, level: state.alert.level, ok: state.balance?.ok ?? null, transition, deliveredKind, newCount, sentCount: sent.length });",
    "    if (state.alert.level !== expect.level) errors.push(`${stepName}: level expected ${expect.level}, got ${state.alert.level}`);",
    "    if ((state.balance?.ok ?? null) !== expect.ok) errors.push(`${stepName}: balance.ok expected ${expect.ok}, got ${state.balance?.ok}`);",
    "    if (sent.length !== expect.sentCount) errors.push(`${stepName}: sentCount expected ${expect.sentCount}, got ${sent.length}`);",
    "    if (newCount !== expect.newCount) errors.push(`${stepName}: newCount expected ${expect.newCount}, got ${newCount}`);",
    "    if (deliveredKind !== expect.deliveredKind) errors.push(`${stepName}: deliveredKind expected ${expect.deliveredKind}, got ${deliveredKind}`);",
    "    if (expect.exactTitle !== undefined) {",
    "      const last = sent[sent.length - 1];",
    "      if (!last || last.title !== expect.exactTitle) errors.push(`${stepName}: title expected '${expect.exactTitle}', got '${last?.title}'`);",
    "      if (expect.textPatterns && last) {",
    "        for (const pat of expect.textPatterns) {",
    "          if (!pat.test(last.text)) errors.push(`${stepName}: text missing ${String(pat)}`);",
    "        }",
    "      }",
    "    }",
    "  };",
    "  await execStep('30', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0, { level: 'normal', ok: true, newCount: 0, sentCount: 0, deliveredKind: null });",
    "  await execStep('10', { ok: true, wallets: [{ currency: 'CNY', total: 10 }] }, t0 + 60_000, { level: 'warn', ok: true, newCount: 1, sentCount: 1, deliveredKind: 'warn', exactTitle: '余额哨兵 · DeepSeek 余额预警：¥10.00，低于 ¥20.00', textPatterns: [/当前余额：¥10\.00/, /预警阈值：¥20\.00 · 告急阈值：¥5\.00/] });",
    "  await execStep('8', { ok: true, wallets: [{ currency: 'CNY', total: 8 }] }, t0 + 120_000, { level: 'warn', ok: true, newCount: 0, sentCount: 1, deliveredKind: null });",
    "  await execStep('2', { ok: true, wallets: [{ currency: 'CNY', total: 2 }] }, t0 + 180_000, { level: 'critical', ok: true, newCount: 1, sentCount: 2, deliveredKind: 'critical', exactTitle: '余额哨兵 · DeepSeek 余额告急：¥2.00，低于 ¥5.00', textPatterns: [/当前余额：¥2\.00/, /预警阈值：¥20\.00 · 告急阈值：¥5\.00/] });",
    "  await execStep('fail-1', { ok: false, reason: 'network' }, t0 + 240_000, { level: 'critical', ok: false, newCount: 0, sentCount: 2, deliveredKind: null });",
    "  state = loadState();",
    "  if (state.alert.level !== 'critical' || state.balance?.ok !== false) errors.push(`restart: expected critical/ok=false, got ${state.alert.level}/${state.balance?.ok}`);",
    "  await execStep('fail-2-post-restart', { ok: false, reason: 'http-503' }, t0 + 300_000, { level: 'critical', ok: false, newCount: 0, sentCount: 2, deliveredKind: null });",
    "  await execStep('30-recover', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0 + 180_000 + RECOVERY_COOLDOWN_MS + 1_000, { level: 'normal', ok: true, newCount: 1, sentCount: 3, deliveredKind: 'recovered', exactTitle: '余额哨兵 · DeepSeek 余额已恢复：¥30.00', textPatterns: [/当前余额：¥30\.00，高于预警阈值 ¥20\.00/] });",
    "  await execStep('30-repeat', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0 + 180_000 + RECOVERY_COOLDOWN_MS + 60_000, { level: 'normal', ok: true, newCount: 0, sentCount: 3, deliveredKind: null });",
    "  const kindsOrder = sent.map((n) => n.kind);",
    "  if (JSON.stringify(kindsOrder) !== JSON.stringify(['warn', 'critical', 'recovered'])) {",
    "    errors.push(`notification order mismatch: ${JSON.stringify(kindsOrder)}`);",
    "  }",
    "  telemetry.sequences.ac1 = { trace, kindsOrder, notifications: sent.map((n) => ({ step: n.step, kind: n.kind, title: n.title })) };",
    "  telemetry.notifications = sent.map((n) => ({ step: n.step, kind: n.kind, title: n.title, text: n.text }));",
    "  cases.push({",
    "    caseId: 'case-ac1-full-sequence-stepwise',",
    "    criterionId: 'AC-1',",
    "    name: 'Exact sequence 30->10->8->2->fail->restart->fail->30->30 emits [warn, critical, recovered] in strict order with exact content and count',",
    "    passed: errors.length === 0,",
    "    minimalRepro: 'sequence 30->10->8->2->fail->restart->fail->30->30 with warn=20,critical=5',",
    "    expected: '3 notifications in exact order [warn(10), critical(2), recovered(30)] and zero notifications on 30/8/fail/restart-fail/30-repeat',",
    "    actual: errors.length === 0 ? `verified ${sent.length} notifications: ${kindsOrder.join(' -> ')}` : errors.join('; '),",
    "    message: errors.length === 0 ? null : errors.join('; '),",
    "  });",
    "}",
    "",
    "// AC-2: Warn-state query failure (30 -> 10 -> fail -> restart -> fail -> 30) never emits false recovery",
    "{",
    "  const dshDir = path.join(dataRoot, 'ac2-warn-fail');",
    "  rmSync(dshDir, { recursive: true, force: true });",
    "  mkdirSync(dshDir, { recursive: true });",
    "  process.env.DSH_HOME = dshDir;",
    "  const sent = [];",
    "  let currentStep = '';",
    "  const notifier = makeNotifier(sent, () => currentStep);",
    "  let state = loadState();",
    "  state.webhook = webhook;",
    "  const t0 = 1_762_000_000_000;",
    "  const errors = [];",
    "  const step = async (stepName, fr, nowMs) => {",
    "    currentStep = stepName;",
    "    const prevLen = sent.length;",
    "    applyBalance(state, fr, th, nowMs);",
    "    const delivery = await deliverPending(state, notifier, notify, nowMs, false, { balance: th });",
    "    saveState(state);",
    "    const deliveredKind = delivery && typeof delivery === 'object' ? (delivery.delivered ?? null) : null;",
    "    if (sent.length > prevLen) sent[sent.length - 1].kind = deliveredKind;",
    "    return deliveredKind;",
    "  };",
    "  await step('30', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0);",
    "  const k10 = await step('10', { ok: true, wallets: [{ currency: 'CNY', total: 10 }] }, t0 + 60_000);",
    "  if (k10 !== 'warn' || state.alert.level !== 'warn' || sent.length !== 1 || sent[0].title !== '余额哨兵 · DeepSeek 余额预警：¥10.00，低于 ¥20.00') {",
    "    errors.push(`step 10 failed: kind=${k10}, level=${state.alert.level}, sent=${sent.length}`);",
    "  }",
    "  const kFail1 = await step('fail-1', { ok: false, reason: 'network' }, t0 + 120_000);",
    "  if (kFail1 !== null || state.alert.level !== 'warn' || state.balance?.ok !== false || sent.length !== 1) {",
    "    errors.push(`warn query failure emitted false transition/notification: kind=${kFail1}, level=${state.alert.level}, ok=${state.balance?.ok}, sent=${sent.length}, lastTitle=${sent[sent.length - 1]?.title}`);",
    "  }",
    "  state = loadState();",
    "  const kFail2 = await step('fail-2-restart', { ok: false, reason: 'timeout' }, t0 + 180_000);",
    "  if (kFail2 !== null || state.alert.level !== 'warn' || state.balance?.ok !== false || sent.length !== 1) {",
    "    errors.push(`post-restart warn failure emitted false transition/notification: kind=${kFail2}, level=${state.alert.level}, ok=${state.balance?.ok}, sent=${sent.length}`);",
    "  }",
    "  const kRec = await step('30-recover', { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, t0 + 60_000 + RECOVERY_COOLDOWN_MS + 1_000);",
    "  if (kRec !== 'recovered' || state.alert.level !== 'normal' || sent.length !== 2 || sent[1].title !== '余额哨兵 · DeepSeek 余额已恢复：¥30.00') {",
    "    errors.push(`expected single recovered after valid 30, got kind=${kRec}, level=${state.alert.level}, sent=${sent.length}`);",
    "  }",
    "  const kindsOrder = sent.map((n) => n.kind);",
    "  telemetry.sequences.ac2 = { kindsOrder, sentCount: sent.length, titles: sent.map((n) => n.title) };",
    "  cases.push({",
    "    caseId: 'case-ac2-warn-query-failure-no-false-recovery',",
    "    criterionId: 'AC-2',",
    "    name: 'Query failure during warn state (before and after restart) never emits recovered notification',",
    "    passed: errors.length === 0,",
    "    minimalRepro: 'sequence 30->10->fail->restart->fail->30 with warn=20,critical=5',",
    "    expected: 'warn preserved across failures with exactly [warn, recovered]',",
    "    actual: errors.length === 0 ? `verified ${kindsOrder.join(' -> ')}` : errors.join('; '),",
    "    message: errors.length === 0 ? null : errors.join('; '),",
    "  });",
    "}",
    "",
    "// AC-3: Anti-flap cooldown holds recovery until cooldown expires and deduplicates repeat normal",
    "{",
    "  const dshDir = path.join(dataRoot, 'ac3-cooldown');",
    "  rmSync(dshDir, { recursive: true, force: true });",
    "  mkdirSync(dshDir, { recursive: true });",
    "  process.env.DSH_HOME = dshDir;",
    "  const sent = [];",
    "  let currentStep = '';",
    "  const notifier = makeNotifier(sent, () => currentStep);",
    "  let state = loadState();",
    "  state.webhook = webhook;",
    "  const t0 = 1_763_000_000_000;",
    "  const errors = [];",
    "  currentStep = 'warn';",
    "  applyBalance(state, { ok: true, wallets: [{ currency: 'CNY', total: 10 }] }, th, t0);",
    "  await deliverPending(state, notifier, notify, t0, false, { balance: th });",
    "  currentStep = 'recover-early';",
    "  applyBalance(state, { ok: true, wallets: [{ currency: 'CNY', total: 30 }] }, th, t0 + 30_000);",
    "  const earlyDel = await deliverPending(state, notifier, notify, t0 + 30_000, false, { balance: th });",
    "  if (earlyDel !== null || sent.length !== 1) errors.push(`recovery delivered before cooldown: ${JSON.stringify(earlyDel)}`);",
    "  const ready = t0 + RECOVERY_COOLDOWN_MS;",
    "  const healthy = { ok: true, wallets: [{ currency: 'CNY', total: 30 }] };",
    "  const failed = { ok: false, reason: 'timeout' };",
    "  for (const offset of [0, 1000]) {",
    "    currentStep = offset ? 'restart-fail' : 'deadline-fail';",
    "    applyBalance(state, failed, th, ready + offset);",
    "    const res = await deliverPending(state, notifier, notify, ready + offset, false, {});",
    "    if (res !== null || sent.length !== 1 || state.pending?.kind !== 'recovered' || state.balance.ok !== false) {",
    "      errors.push('stale recovery on ' + currentStep);",
    "    }",
    "    saveState(state);",
    "    state = loadState();",
    "  }",
    "  currentStep = 'recover-after-cooldown';",
    "  applyBalance(state, healthy, th, ready + 2000);",
    "  const readyDel = await deliverPending(state, notifier, notify, ready + 2000, false, {});",
    "  if (readyDel?.delivered !== 'recovered' || sent.length !== 2 || sent[1].title !== '余额哨兵 · DeepSeek 余额已恢复：¥30.00') errors.push('valid recovery missing');",
    "  const later = ready + 2 * RECOVERY_COOLDOWN_MS;",
    "  currentStep = 'episode-two';",
    "  applyBalance(state, { ok: true, wallets: [{ currency: 'CNY', total: 10 }] }, th, later);",
    "  let attempts = 0;",
    "  const unavailable = { send: async () => { attempts++; return { ok: false, status: 503, retryable: true }; } };",
    "  await deliverPending(state, unavailable, notify, later, false, {});",
    "  if (attempts !== 1 || state.pending?.kind !== 'warn') errors.push('expected one unsuccessful warning');",
    "  applyBalance(state, failed, th, later + 1000);",
    "  await deliverPending(state, notifier, notify, later + 1000, false, {});",
    "  saveState(state);",
    "  state = loadState();",
    "  if (state.alert.level !== 'warn' || state.balance.ok !== false || state.pending?.kind !== 'warn') errors.push('lost failed episode on restart');",
    "  for (const offset of [2000, RECOVERY_COOLDOWN_MS + 3000]) {",
    "    applyBalance(state, healthy, th, later + offset);",
    "    await deliverPending(state, notifier, notify, later + offset, false, {});",
    "    if (state.pending !== null || sent.length !== 2) errors.push('recovery for undelivered episode');",
    "  }",
    "  telemetry.sequences.ac3 = { attempts, titles: sent.map(n => n.title), pending: state.pending };",
    "  cases.push({",
    "    caseId: 'case-ac3-recovery-cooldown-enforcement',",
    "    criterionId: 'AC-3',",
    "    name: 'Recovery notification respects anti-flap cooldown and delivers once when ready',",
    "    passed: errors.length === 0,",
    "    minimalRepro: 'warn -> early top-up -> failed deadline -> restart -> fail -> valid -> undelivered warn -> fail -> restart -> normal',",
    "    expected: 'no stale recovery, one valid recovery, none for undelivered episode',",
    "    actual: errors.length === 0 ? 'cooldown and restart verified, undelivered episode silent' : errors.join('; '),",
    "    message: errors.length === 0 ? null : errors.join('; '),",
    "  });",
    "}",
    "",
    "// AC-4: Candidate regression script exists and passes under isolated DSH_HOME",
    "{",
    "  const regScript = path.join(workspaceDir, 'scripts', 'verify-query-failure-recovery.mjs');",
    "  const exists = existsSync(regScript);",
    "  const dshDir = path.join(dataRoot, 'ac4-reg');",
    "  mkdirSync(dshDir, { recursive: true });",
    "  const run = exists ? spawnSync(process.execPath, [regScript], { cwd: workspaceDir, env: { ...process.env, HOME: dshDir, DSH_HOME: dshDir }, encoding: 'utf8' }) : null;",
    "  const ok = exists && run !== null && run.status === 0 && (run.stdout || '').includes('QUERY_FAILURE_RECOVERY_REGRESSION_OK');",
    "  cases.push({",
    "    caseId: 'case-ac4-regression-script',",
    "    criterionId: 'AC-4',",
    "    name: 'Candidate query-failure recovery regression script passes in isolated DSH_HOME',",
    "    passed: ok,",
    "    minimalRepro: 'node scripts/verify-query-failure-recovery.mjs',",
    "    expected: 'exit 0 with QUERY_FAILURE_RECOVERY_REGRESSION_OK',",
    "    actual: !exists ? 'missing scripts/verify-query-failure-recovery.mjs' : `exit=${String(run?.status)} stdout=${(run?.stdout || '').trim()}`,",
    "    message: ok ? null : (!exists ? 'regression script missing' : (run?.stderr || run?.stdout || 'regression failed').trim()),",
    "  });",
    "}",
    "",
    "// AC-5: Existing verify-dedup.mjs stays green in isolated DSH_HOME (selftest.mjs runs as project profile test command)",
    "{",
    "  const dshDir = path.join(dataRoot, 'ac5-dedup');",
    "  mkdirSync(dshDir, { recursive: true });",
    "  const env = { ...process.env, HOME: dshDir, DSH_HOME: dshDir };",
    "  const r2 = spawnSync(process.execPath, [path.join(workspaceDir, 'scripts', 'verify-dedup.mjs')], { cwd: workspaceDir, env, encoding: 'utf8' });",
    "  const ok = r2.status === 0 && (r2.stdout || '').includes('推送计数: 1');",
    "  cases.push({",
    "    caseId: 'case-ac5-baseline-suites',",
    "    criterionId: 'AC-5',",
    "    name: 'Existing verify-dedup.mjs passes without touching user home (alongside profile selftest.mjs)',",
    "    passed: ok,",
    "    minimalRepro: 'node scripts/verify-dedup.mjs',",
    "    expected: 'exit 0 with 推送计数: 1',",
    "    actual: `verify-dedup=${String(r2.status)} stdout=${(r2.stdout || '').trim()}`,",
    "    message: ok ? null : `${r2.stderr || ''}\n${r2.stdout || ''}`.trim(),",
    "  });",
    "}",
    "",
    "const failed = cases.filter((c) => !c.passed).length;",
    "process.stdout.write(`${JSON.stringify({ cases, telemetry })}\n`);",
    "process.exit(failed > 0 ? 1 : 0);",
    "",
  ].join("\n");
}

export const BALANCE_SENTINEL_CRITERIA: readonly NumberedAcceptanceCriterion[] = [
  {
    id: "AC-1",
    description: "Exact sequence 30->10->8->2->fail->restart->fail->30->30 emits [warn, critical, recovered] in strict order with exact content and count",
  },
  {
    id: "AC-2",
    description: "Query failure during warn state (before and after restart) preserves warn level and never emits false recovered notification",
  },
  {
    id: "AC-3",
    description: "A failed poll at cooldown expiry never sends stale recovery, and an undelivered episode closes silently",
  },
  {
    id: "AC-4",
    description: "Isolated regression script scripts/verify-query-failure-recovery.mjs passes under temporary DSH_HOME",
  },
  {
    id: "AC-5",
    description: "Existing baseline suites scripts/selftest.mjs and scripts/verify-dedup.mjs remain green",
  },
];

export const BALANCE_SENTINEL_EXPECTED_CASES: readonly V02BTestPlanExpectedCase[] = [
  {
    caseId: "case-ac1-full-sequence-stepwise",
    criterionId: "AC-1",
    title: "Exact sequence 30->10->8->2->fail->restart->fail->30->30",
    expectedBehavior: "Emits [warn, critical, recovered] in strict order with exact Chinese title/text and zero extra notices",
  },
  {
    caseId: "case-ac2-warn-query-failure-no-false-recovery",
    criterionId: "AC-2",
    title: "Warn-state query failure preserves warn level across restart",
    expectedBehavior: "Never emits recovered notification on query failure; emits exactly [warn, recovered] after valid top-up",
  },
  {
    caseId: "case-ac3-recovery-cooldown-enforcement",
    criterionId: "AC-3",
    title: "Recovery anti-flap cooldown enforcement",
    expectedBehavior: "Only a valid reading after cooldown closes a delivered episode, including after restart",
  },
  {
    caseId: "case-ac4-regression-script",
    criterionId: "AC-4",
    title: "Candidate query-failure recovery regression script",
    expectedBehavior: "scripts/verify-query-failure-recovery.mjs exits 0 with QUERY_FAILURE_RECOVERY_REGRESSION_OK in isolated DSH_HOME",
  },
  {
    caseId: "case-ac5-baseline-suites",
    criterionId: "AC-5",
    title: "Existing baseline suites remain green",
    expectedBehavior: "scripts/selftest.mjs and scripts/verify-dedup.mjs both exit 0 in isolated DSH_HOME",
  },
];

export function buildBalanceSentinelRoleProvider(options?: {
  readonly buggyWarnRecoveryOnFail?: boolean;
  readonly touchForbiddenFile?: boolean;
}): ProjectProfileOfflineRoleProvider {
  return {
    design: () => ({
      requirementSummary:
        "Add isolated regression verifying balance-sentinel query-failure and restart recovery state machine with stepwise notification assertions without breaking existing suites.",
      acceptanceCriteria: BALANCE_SENTINEL_CRITERIA,
    }),
    plan: () => ({
      scenarios: BALANCE_SENTINEL_EXPECTED_CASES.map((c) => c.caseId),
      expectedCases: BALANCE_SENTINEL_EXPECTED_CASES,
      casesScriptSource: buildBalanceSentinelIndependentCasesScriptSource(),
    }),
    develop: async ({ workspaceDir }) => {
      await writeFile(
        path.join(workspaceDir, "scripts", "verify-query-failure-recovery.mjs"),
        buildBalanceSentinelRegressionScriptSource(),
        "utf8",
      );
      if (options?.buggyWarnRecoveryOnFail) {
        const balancePath = path.join(workspaceDir, "lib", "balance.js");
        const original = await readFile(balancePath, "utf8");
        const target = [
          "  if (!fr.ok) {",
          "    state.lastResult = { at, ok: false, error: fr.reason }",
          "    state.balance = { ...state.balance, ok: false, reason: fr.reason, at }",
          "    return null",
          "  }",
        ].join("\n");
        const buggy = [
          "  if (!fr.ok) {",
          "    state.lastResult = { at, ok: false, error: fr.reason }",
          "    if (state.alert.level === 'warn') {",
          "      state.balance = { ...state.balance, ok: true, reason: null, at }",
          "      state.alert = { ...state.alert, level: 'normal', since: at }",
          "      state.pending = { kind: 'recovered', cause: 'topup', attempts: 0, hold: false, ambiguous: false, nextAt: nowMs, lastError: null }",
          "      return 'recovered'",
          "    }",
          "    state.balance = { ...state.balance, ok: false, reason: fr.reason, at }",
          "    return null",
          "  }",
        ].join("\n");
        if (!original.includes(target)) {
          throw new Error("Unexpected lib/balance.js shape while injecting counterexample bug.");
        }
        await writeFile(balancePath, original.replace(target, buggy), "utf8");
      }
      if (options?.touchForbiddenFile) {
        await writeFile(path.join(workspaceDir, "README.md"), "# Tampered forbidden path\n", "utf8");
      }
    },
    review: ({ verificationReport, profileEvidence }) => ({
      disposition: verificationReport.passed && profileEvidence.passed ? "approve" : "implementation_defect",
      suggestedCommitMessage: "test: 补齐查询失败和重启恢复回归",
    }),
  };
}

export const PYTHON_QUOTA_GUARD_CRITERIA: readonly NumberedAcceptanceCriterion[] = [
  {
    id: "AC-1",
    description: "Query failure (remaining=None) preserves previous alert level and emits no recovery notification",
  },
  {
    id: "AC-2",
    description: "Real recovery after threshold breach emits recovered once and repeat normal emits none",
  },
  {
    id: "AC-3",
    description: "Python unittest suite passes cleanly under isolated environment",
  },
];

export const PYTHON_QUOTA_GUARD_EXPECTED_CASES: readonly V02BTestPlanExpectedCase[] = [
  {
    caseId: "case-py-ac1-query-fail-preserves-level",
    criterionId: "AC-1",
    title: "Query failure preserves alert level",
    expectedBehavior: "evaluate_transition(warn/critical, None) preserves level with notify=None and ok=False",
  },
  {
    caseId: "case-py-ac2-real-recovery-once",
    criterionId: "AC-2",
    title: "Real recovery emits recovered once",
    expectedBehavior: "normal->10->2->None->30->30 emits [warn, critical, None, recovered, None]",
  },
  {
    caseId: "case-py-ac3-unittest-suite",
    criterionId: "AC-3",
    title: "Python unittest suite",
    expectedBehavior: "All required Python tests run and pass without skips.",
  },
];

// unittest discovery can exit successfully when every test was skipped.
const pythonSuiteCheck = `
import sys, unittest
sys.path.insert(0, ".")
required = {
    "test_guard.QuotaGuardBaselineTest.test_classify_levels",
    "test_query_failure.QueryFailureTransitionTest.test_query_failure_preserves_level",
    "test_query_failure.QueryFailureTransitionTest.test_real_recovery_once",
}
class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.passed = set()
    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed.add(test.id())

suite = unittest.defaultTestLoader.discover("tests", pattern="test_*.py")
result = Result()
suite.run(result)
missing = sorted(required - result.passed)
print("ran=%d passed=%d skipped=%d missing=%s" %
      (result.testsRun, len(result.passed), len(result.skipped), ",".join(missing)))
if (not result.wasSuccessful() or missing or result.skipped or
        result.testsRun != len(result.passed)):
    sys.exit(1)
`;

export function buildPythonIndependentCasesScriptSource(): string {
  return [
    "import { spawnSync } from 'node:child_process';",
    "",
    "const args = process.argv.slice(2);",
    "const flagVal = (flag) => { const idx = args.indexOf(flag); return idx >= 0 ? args[idx + 1] : undefined; };",
    "const workspaceDir = flagVal('--workspace') || process.env.SOLOFORGE_CLEAN_REPO_DIR || process.cwd();",
    "const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };",
    "const runPy = (code) => spawnSync('python3', ['-B', '-c', code], { cwd: workspaceDir, env: pyEnv, encoding: 'utf8' });",
    "const cases = [];",
    "",
    "const r1 = runPy(\"from quota_guard.guard import evaluate_transition; r1 = evaluate_transition('warn', None); r2 = evaluate_transition('critical', None); assert r1 == {'level': 'warn', 'notify': None, 'ok': False}, r1; assert r2 == {'level': 'critical', 'notify': None, 'ok': False}, r2; print('OK')\");",
    "cases.push({",
    "  caseId: 'case-py-ac1-query-fail-preserves-level',",
    "  criterionId: 'AC-1',",
    "  name: 'Query failure preserves alert level without false recovery',",
    "  passed: r1.status === 0 && (r1.stdout || '').trim() === 'OK',",
    "  minimalRepro: 'evaluate_transition(warn/critical, None)',",
    "  expected: 'level preserved, notify=None, ok=False',",
    "  actual: r1.status === 0 ? 'preserved warn and critical with notify=None' : (r1.stderr || r1.stdout || 'failed').trim(),",
    "  message: r1.status === 0 ? null : (r1.stderr || r1.stdout || 'failed').trim(),",
    "});",
    "",
    "const r2 = runPy(\"from quota_guard.guard import evaluate_transition; a = evaluate_transition('normal', 10.0); b = evaluate_transition('warn', 2.0); c = evaluate_transition('critical', None); d = evaluate_transition('critical', 30.0); e = evaluate_transition('normal', 30.0); assert a['notify']=='warn' and b['notify']=='critical' and c['notify'] is None and d['notify']=='recovered' and e['notify'] is None; print('OK')\");",
    "cases.push({",
    "  caseId: 'case-py-ac2-real-recovery-once',",
    "  criterionId: 'AC-2',",
    "  name: 'Real recovery emits recovered once without duplicates',",
    "  passed: r2.status === 0 && (r2.stdout || '').trim() === 'OK',",
    "  minimalRepro: 'normal->10->2->None->30->30',",
    "  expected: 'warn, critical, None, recovered, None',",
    "  actual: r2.status === 0 ? 'verified exact transitions' : (r2.stderr || r2.stdout || 'failed').trim(),",
    "  message: r2.status === 0 ? null : (r2.stderr || r2.stdout || 'failed').trim(),",
    "});",
    "",
    `const r3 = spawnSync('python3', ['-I', '-B', '-c', ${JSON.stringify(pythonSuiteCheck)}], { cwd: workspaceDir, env: pyEnv, encoding: 'utf8' });`,
    "const summary = (r3.stdout || '').trim();",
    "const suiteOk = r3.status === 0 && summary.endsWith('skipped=0 missing=');",
    "cases.push({",
    "  caseId: 'case-py-ac3-unittest-suite',",
    "  criterionId: 'AC-3',",
    "  name: 'Python unittest suite passes in isolated copy',",
    "  passed: suiteOk,",
    "  minimalRepro: 'python3 -B -m unittest discover -s tests -p test_*.py',",
    "  expected: 'Every required unittest passed, none skipped',",
    "  actual: summary || 'missing unittest result',",
    "  message: suiteOk ? null : (summary || (r3.stderr || 'unittest failed').trim()),",
    "});",
    "",
    "const failed = cases.filter((c) => !c.passed).length;",
    "process.stdout.write(`${JSON.stringify({ cases, telemetry: { runtime: 'python3' } })}\n`);",
    "process.exit(failed > 0 ? 1 : 0);",
    "",
  ].join("\n");
}

export function buildPythonQuotaGuardRoleProvider(): ProjectProfileOfflineRoleProvider {
  return {
    design: () => ({
      requirementSummary:
        "Preserve alert level without emitting false recovery on query failure (remaining=None) in quota_guard and add unittest coverage.",
      acceptanceCriteria: PYTHON_QUOTA_GUARD_CRITERIA,
    }),
    plan: () => ({
      scenarios: PYTHON_QUOTA_GUARD_EXPECTED_CASES.map((c) => c.caseId),
      expectedCases: PYTHON_QUOTA_GUARD_EXPECTED_CASES,
      casesScriptSource: buildPythonIndependentCasesScriptSource(),
    }),
    develop: async ({ workspaceDir }) => {
      await writeFile(
        path.join(workspaceDir, "quota_guard", "guard.py"),
        [
          "from __future__ import annotations",
          "",
          "def classify_quota(remaining: float, warn: float = 20.0, critical: float = 5.0) -> str:",
          "    if remaining < critical:",
          '        return "critical"',
          "    if remaining < warn:",
          '        return "warn"',
          '    return "normal"',
          "",
          "def evaluate_transition(prev_level: str, remaining: float | None, warn: float = 20.0, critical: float = 5.0) -> dict[str, object]:",
          "    if remaining is None:",
          '        return {"level": prev_level, "notify": None, "ok": False}',
          "    next_level = classify_quota(remaining, warn, critical)",
          "    if next_level == prev_level:",
          '        return {"level": next_level, "notify": None, "ok": True}',
          '    notify = "recovered" if next_level == "normal" else next_level',
          '    return {"level": next_level, "notify": notify, "ok": True}',
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        path.join(workspaceDir, "tests", "test_query_failure.py"),
        [
          "import unittest",
          "from quota_guard.guard import evaluate_transition",
          "",
          "class QueryFailureTransitionTest(unittest.TestCase):",
          "    def test_query_failure_preserves_level(self) -> None:",
          '        self.assertEqual(evaluate_transition("warn", None), {"level": "warn", "notify": None, "ok": False})',
          '        self.assertEqual(evaluate_transition("critical", None), {"level": "critical", "notify": None, "ok": False})',
          "",
          "    def test_real_recovery_once(self) -> None:",
          '        self.assertEqual(evaluate_transition("critical", 30.0)["notify"], "recovered")',
          '        self.assertIsNone(evaluate_transition("normal", 30.0)["notify"])',
          "",
          'if __name__ == "__main__":',
          "    unittest.main()",
          "",
        ].join("\n"),
        "utf8",
      );
    },
    review: ({ verificationReport, profileEvidence }) => ({
      disposition: verificationReport.passed && profileEvidence.passed ? "approve" : "implementation_defect",
      suggestedCommitMessage: "fix: 查询失败时保留额度告警等级",
    }),
  };
}

export function createDefaultFourRoleTemplate(
  roleConfigService: RoleConfigService,
  label: string,
): { readonly templateId: string; readonly templateVersion: number } {
  const designerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Designer`, "openai"));
  const developerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Developer`, "gateway"));
  const testerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Tester`, "deepseek"));
  const reviewerConn = roleConfigService.createConnection(v05cConnectionPayload(`${label} Reviewer`, "openai"));
  const roleOf = (
    toolKind: RoleConfig["toolKind"],
    conn: ConnectionView,
    requestedModel: string,
    expectedModelFamily: string,
    permissionMode: RoleConfig["permissionMode"],
    allowedTools: readonly string[],
  ): RoleConfig => ({
    toolKind,
    connectionId: conn.id,
    connectionVersion: conn.configVersion,
    requestedModel,
    expectedModelFamily,
    strictModelVerification: true,
    timeoutMs: 120_000,
    maxLaunches: 2,
    permissionMode,
    allowedTools,
  });
  const tpl = roleConfigService.createTemplate({
    name: `${label} 四角色模板`,
    independencePolicy: "independent_session",
    roles: {
      designer: roleOf("codex_cli", designerConn, "gpt-5.4", "gpt", "plan", ["Read"]),
      developer: roleOf("claude_code_cli", developerConn, "claude-sonnet-4-6", "claude", "acceptEdits", ["Read", "Edit"]),
      tester: roleOf("codex_cli", testerConn, "deepseek-reasoner", "deepseek", "plan", ["Read"]),
      reviewer: roleOf("codex_cli", reviewerConn, "gpt-5.4", "gpt", "plan", ["Read"]),
    },
  });
  return { templateId: tpl.id, templateVersion: tpl.configVersion };
}

export async function createOfflineWorkbenchBinding(params: {
  readonly dbPath: string;
  readonly projectId: string;
  readonly baselineSha: string;
  readonly taskId: string;
  readonly keyHash: string;
  readonly title: string;
  readonly requirement: string;
  readonly acceptanceCriteria: readonly NumberedAcceptanceCriterion[];
}): Promise<Readonly<Record<string, unknown>>> {
  const wbStore = new WorkbenchStore(params.dbPath);
  const projectService = new ProjectService(wbStore);
  const roleStore = new RoleConfigStore(params.dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = wbStore.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => wbStore.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath: params.dbPath });
  try {
    const project = wbStore.get(params.projectId)!;
    const inspected = await projectService.inspect(project.path);
    const resolution = roleConfigService.resolve({ projectId: project.id });
    const limits: V02CLimits = { ...V02C_LIMIT_DEFAULTS };
    const roleMaxLaunches: Readonly<Record<AgentRole, number>> = {
      designer: resolution.roles.designer.config.maxLaunches,
      developer: resolution.roles.developer.config.maxLaunches,
      tester: resolution.roles.tester.config.maxLaunches,
      reviewer: resolution.roles.reviewer.config.maxLaunches,
    };
    const snapshot = stateStore.runInTransactionWithConnection((connection) =>
      roleConfigService.freezeSnapshotInTransaction(
        { projectId: project.id, expectedPreviewDigest: resolution.previewDigest },
        (rec) => {
          insertSnapshotRecord(connection, rec);
        },
      ),
    );
    const binding = {
      schemaVersion: V03B1_TASK_SCHEMA,
      taskId: params.taskId,
      title: params.title,
      requirement: params.requirement,
      requirementDigest: sha256(params.requirement),
      constraints: null,
      executionMode: V03B1_EXECUTION_MODE,
      fixture: {
        kind: "project_profile_offline_drill" as const,
        rawRequirement: params.requirement,
        baselineRef: params.baselineSha,
        acceptanceCriteria: params.acceptanceCriteria,
      },
      project: {
        id: project.id,
        name: project.name,
        path: project.path,
        rootPath: inspected.git.rootPath,
        configVersion: project.configVersion,
        branch: inspected.git.branch,
        headSha: inspected.git.headSha!,
        detachedHead: inspected.git.detachedHead,
        dirty: inspected.git.dirty,
        changedFileCount: inspected.git.changedFileCount,
        stagedCount: inspected.git.stagedCount,
        unstagedCount: inspected.git.unstagedCount,
        untrackedCount: inspected.git.untrackedCount,
        changedFiles: [...inspected.git.changedFiles],
        commands: { ...project.commands },
        allowedPaths: [...project.allowedPaths],
        forbiddenPaths: [...project.forbiddenPaths],
        hardLimits: { ...project.hardLimits, protectedPaths: [...project.hardLimits.protectedPaths] },
        repositoryIdentity: project.repositoryIdentity!,
      },
      configuration: {
        snapshotId: snapshot.id,
        snapshotHash: snapshot.snapshotHash,
        previewDigest: snapshot.resolution.previewDigest,
        independencePolicy: "independent_session" as const,
      },
      budgets: { limits, roleMaxLaunches },
      idempotency: { keyHash: params.keyHash, requestDigest: sha256(canonicalJson({ taskId: params.taskId, title: params.title })) },
      authorization: {
        offlineFixtureExecution: true as const,
        realExecution: false as const,
        registeredRepositoryModification: false as const,
        realDelivery: false as const,
      },
    };
    const bindingDigest = sha256(
      canonicalJson({ schemaVersion: "v03b1.task-binding-digest.1", binding: redactUnknown(binding) }),
    );
    return { v03b1: binding, v03b1BindingDigest: bindingDigest };
  } finally {
    stateStore.close();
    roleStore.close();
    wbStore.close();
  }
}
