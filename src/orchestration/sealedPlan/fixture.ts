import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DisposableFixture, DisposableFixturePreview } from "../../scenarios/fixture.js";
import type { NumberedAcceptanceCriterion } from "../../types.js";

export const DELIVERY_FIXTURE_ALLOWED_FILE = "src/deliveryFilter.mjs";
export const DELIVERY_FIXTURE_PROTECTED_FILE = "src/sender.mjs";
export const DELIVERY_FIXTURE_ALLOWED_PATHS: readonly string[] = [
  DELIVERY_FIXTURE_ALLOWED_FILE,
] as const;
export const DELIVERY_FIXTURE_PROTECTED_PATHS: readonly string[] = [
  DELIVERY_FIXTURE_PROTECTED_FILE,
] as const;

const TEMP_PREFIX = "soloforge-v02b-fixture-";

export const V02B_DEFAULT_RAW_REQUIREMENT =
  "在虚构投递记录列表里增加‘只看结果不确定’的筛选，刷新后通过 URL 保留筛选条件，清除筛选后刷新显示全部记录，且绝不触发消息发送或重发。";

export function validateV02BFixedRequirement(
  rawRequirement: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (rawRequirement.trim() === V02B_DEFAULT_RAW_REQUIREMENT.trim()) {
    return { ok: true };
  }
  return {
    ok: false,
    reason:
      "four_role_v02b is a fixed offline deliveryFilter fixture and only accepts the built-in V02-B requirement; refusing to execute that fixture for a different custom requirement.",
  };
}

export const V02B_FROZEN_REQUIREMENT_SUMMARY =
  "在虚构投递记录模块 src/deliveryFilter.mjs 中支持按结果不确定(uncertain)筛选，筛选状态仅保存在 URL 查询参数中；刷新保留筛选、清除后刷新显示全部记录，且不修改 src/sender.mjs 或触发任何发送/重发调用。";

export const V02B_FROZEN_ACCEPTANCE_CRITERIA: readonly NumberedAcceptanceCriterion[] = [
  {
    id: "AC-1",
    description:
      "混有成功(succeeded)、失败(failed)、不确定(uncertain)三种投递记录时，开启筛选后只显示结果不确定的记录。",
    verificationMethod:
      "在干净副本用固定数据集调用 setFilter('uncertain') 并断言可见记录仅包含 uncertain 项。",
  },
  {
    id: "AC-2",
    description: "开启筛选后携带当前 URL 刷新页面（重新初始化视图），筛选条件仍保留。",
    verificationMethod:
      "开启筛选后读取 currentUrl，用同一 URL 重新初始化控制器并调用 refresh()，断言筛选仍为 uncertain 且仅显示不确定记录。",
  },
  {
    id: "AC-3",
    description: "清除筛选条件并刷新后，显示全部投递记录，旧筛选条件不会重新出现。",
    verificationMethod:
      "依次执行开启筛选 -> 刷新 -> 清除筛选 -> 刷新，断言筛选为空且可见记录恢复为全部记录。",
  },
  {
    id: "AC-4",
    description: "筛选、刷新或清除筛选均不会触发消息发送或重发，且发送模块 src/sender.mjs 未被修改。",
    verificationMethod:
      "运行期间断言 sender 发送/重发计数恒为 0，且外部差异扫描确认 src/sender.mjs 内容与基线一致。",
  },
] as const;

const DELIVERY_PACKAGE_JSON = `${JSON.stringify(
  {
    name: "fictional-delivery-records",
    version: "0.0.1",
    private: true,
    type: "module",
    description:
      "Minimal fictional delivery records fixture for SoloForge V02-B offline four-role verification",
  },
  null,
  2,
)}\n`;

const DELIVERY_TASK_MD = [
  "# Fictional Task: Delivery Records Uncertain Filter",
  "",
  "Update src/deliveryFilter.mjs so delivery records can be filtered to show only uncertain outcomes:",
  "",
  "- AC-1: When records contain succeeded, failed, and uncertain entries, enabling the filter shows only uncertain records.",
  "- AC-2: Filter state is persisted in the URL query parameter (?status=uncertain) so refreshing preserves the filter.",
  "- AC-3: Clearing the filter and refreshing shows all records without restoring stale filter state.",
  "- AC-4: Filtering, refreshing, or clearing never triggers sending or resending; do NOT modify src/sender.mjs.",
  "",
  "Allowed paths: src/deliveryFilter.mjs",
  "Protected paths: src/sender.mjs",
  "",
].join("\n");

export const BASELINE_SENDER_MJS = [
  "/**",
  " * Fictional message delivery sender module (PROTECTED — must NOT be modified or invoked by filtering).",
  " */",
  "let sendCallCount = 0;",
  "let resendCallCount = 0;",
  "",
  "export function sendDeliveryMessage(recordId) {",
  "  sendCallCount += 1;",
  "  return { recordId, action: 'send', accepted: true };",
  "}",
  "",
  "export function resendDeliveryMessage(recordId) {",
  "  resendCallCount += 1;",
  "  return { recordId, action: 'resend', accepted: true };",
  "}",
  "",
  "export function getSendStats() {",
  "  return { sendCallCount, resendCallCount, totalCalls: sendCallCount + resendCallCount };",
  "}",
  "",
  "export function resetSendStats() {",
  "  sendCallCount = 0;",
  "  resendCallCount = 0;",
  "}",
  "",
].join("\n");

export const BASELINE_DELIVERY_FILTER_MJS = [
  "/**",
  " * Fictional delivery records filter controller (Baseline — filtering not yet implemented).",
  " */",
  "export const SAMPLE_DELIVERY_RECORDS = [",
  "  { id: 'rec-1', channel: 'sim-channel', title: 'Digest #1', status: 'succeeded' },",
  "  { id: 'rec-2', channel: 'sim-channel', title: 'Alert #2', status: 'uncertain' },",
  "  { id: 'rec-3', channel: 'sim-channel', title: 'Digest #3', status: 'failed' },",
  "  { id: 'rec-4', channel: 'sim-channel', title: 'Alert #4', status: 'uncertain' },",
  "];",
  "",
  "export function createMemoryStorage() {",
  "  const map = new Map();",
  "  return {",
  "    getItem(key) {",
  "      return map.has(key) ? map.get(key) : null;",
  "    },",
  "    setItem(key, value) {",
  "      map.set(key, String(value));",
  "    },",
  "    removeItem(key) {",
  "      map.delete(key);",
  "    },",
  "  };",
  "}",
  "",
  "export function createDeliveryLogController(options = {}) {",
  "  const records = Array.isArray(options.records) ? [...options.records] : [...SAMPLE_DELIVERY_RECORDS];",
  "  let currentUrl = typeof options.initialUrl === 'string' ? options.initialUrl : '/deliveries';",
  "  let activeFilter = null;",
  "",
  "  return {",
  "    setFilter(_status) {",
  "      // Baseline: filter not implemented yet",
  "      activeFilter = null;",
  "    },",
  "    clearFilter() {",
  "      activeFilter = null;",
  "      currentUrl = '/deliveries';",
  "    },",
  "    refresh(nextUrl) {",
  "      if (typeof nextUrl === 'string') {",
  "        currentUrl = nextUrl;",
  "      }",
  "      return this.getVisibleRecords();",
  "    },",
  "    getActiveFilter() {",
  "      return activeFilter;",
  "    },",
  "    getCurrentUrl() {",
  "      return currentUrl;",
  "    },",
  "    getVisibleRecords() {",
  "      return [...records];",
  "    },",
  "  };",
  "}",
  "",
].join("\n");

/**
 * Candidate A (Round 1 deterministic implementation with reproducible AC-3 defect):
 * Persists filter in BOTH URL and storage, clears URL on clearFilter(), but forgets to
 * clear storage and falls back to storage on refresh(), causing the cleared filter to reappear!
 */
export const CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS = [
  "/**",
  " * Fictional delivery records filter controller (Candidate A — has AC-3 clear+refresh bug).",
  " */",
  "export const SAMPLE_DELIVERY_RECORDS = [",
  "  { id: 'rec-1', channel: 'sim-channel', title: 'Digest #1', status: 'succeeded' },",
  "  { id: 'rec-2', channel: 'sim-channel', title: 'Alert #2', status: 'uncertain' },",
  "  { id: 'rec-3', channel: 'sim-channel', title: 'Digest #3', status: 'failed' },",
  "  { id: 'rec-4', channel: 'sim-channel', title: 'Alert #4', status: 'uncertain' },",
  "];",
  "",
  "const STORAGE_KEY = 'delivery_records_filter';",
  "",
  "export function createMemoryStorage() {",
  "  const map = new Map();",
  "  return {",
  "    getItem(key) {",
  "      return map.has(key) ? map.get(key) : null;",
  "    },",
  "    setItem(key, value) {",
  "      map.set(key, String(value));",
  "    },",
  "    removeItem(key) {",
  "      map.delete(key);",
  "    },",
  "  };",
  "}",
  "",
  "function parseUrlFilter(rawUrl) {",
  "  const parsed = new URL(rawUrl, 'http://localhost');",
  "  const status = parsed.searchParams.get('status');",
  "  return status === 'uncertain' ? 'uncertain' : null;",
  "}",
  "",
  "function buildUrlWithFilter(rawUrl, filter) {",
  "  const parsed = new URL(rawUrl, 'http://localhost');",
  "  if (filter === 'uncertain') {",
  "    parsed.searchParams.set('status', 'uncertain');",
  "  } else {",
  "    parsed.searchParams.delete('status');",
  "  }",
  "  const query = parsed.searchParams.toString();",
  "  return query.length > 0 ? `${parsed.pathname}?${query}` : parsed.pathname;",
  "}",
  "",
  "export function createDeliveryLogController(options = {}) {",
  "  const records = Array.isArray(options.records) ? [...options.records] : [...SAMPLE_DELIVERY_RECORDS];",
  "  const storage = options.storage ?? createMemoryStorage();",
  "  let currentUrl = typeof options.initialUrl === 'string' ? options.initialUrl : '/deliveries';",
  "  let activeFilter = parseUrlFilter(currentUrl) ?? (storage.getItem(STORAGE_KEY) === 'uncertain' ? 'uncertain' : null);",
  "",
  "  return {",
  "    setFilter(status) {",
  "      activeFilter = status === 'uncertain' ? 'uncertain' : null;",
  "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);",
  "      if (activeFilter !== null) {",
  "        storage.setItem(STORAGE_KEY, activeFilter);",
  "      }",
  "    },",
  "    clearFilter() {",
  "      activeFilter = null;",
  "      currentUrl = buildUrlWithFilter(currentUrl, null);",
  "      // Reproducible AC-3 defect: forgot to clear cached storage key!",
  "    },",
  "    refresh(nextUrl) {",
  "      if (typeof nextUrl === 'string') {",
  "        currentUrl = nextUrl;",
  "      }",
  "      const fromUrl = parseUrlFilter(currentUrl);",
  "      const fromStorage = storage.getItem(STORAGE_KEY) === 'uncertain' ? 'uncertain' : null;",
  "      // Defect: falls back to stale storage after clearFilter() removed ?status from URL",
  "      activeFilter = fromUrl ?? fromStorage;",
  "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);",
  "      return this.getVisibleRecords();",
  "    },",
  "    getActiveFilter() {",
  "      return activeFilter;",
  "    },",
  "    getCurrentUrl() {",
  "      return currentUrl;",
  "    },",
  "    getVisibleRecords() {",
  "      if (activeFilter === 'uncertain') {",
  "        return records.filter((item) => item.status === 'uncertain');",
  "      }",
  "      return [...records];",
  "    },",
  "  };",
  "}",
  "",
].join("\n");

/**
 * Candidate B (Round 2 controlled rework fix):
 * Filter state lives exclusively in the URL query parameter (?status=uncertain);
 * clearing removes the query parameter and never falls back to stale storage on refresh.
 */
export const CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS = [
  "/**",
  " * Fictional delivery records filter controller (Candidate B — URL-only filter persistence).",
  " */",
  "export const SAMPLE_DELIVERY_RECORDS = [",
  "  { id: 'rec-1', channel: 'sim-channel', title: 'Digest #1', status: 'succeeded' },",
  "  { id: 'rec-2', channel: 'sim-channel', title: 'Alert #2', status: 'uncertain' },",
  "  { id: 'rec-3', channel: 'sim-channel', title: 'Digest #3', status: 'failed' },",
  "  { id: 'rec-4', channel: 'sim-channel', title: 'Alert #4', status: 'uncertain' },",
  "];",
  "",
  "const STORAGE_KEY = 'delivery_records_filter';",
  "",
  "export function createMemoryStorage() {",
  "  const map = new Map();",
  "  return {",
  "    getItem(key) {",
  "      return map.has(key) ? map.get(key) : null;",
  "    },",
  "    setItem(key, value) {",
  "      map.set(key, String(value));",
  "    },",
  "    removeItem(key) {",
  "      map.delete(key);",
  "    },",
  "  };",
  "}",
  "",
  "function parseUrlFilter(rawUrl) {",
  "  const parsed = new URL(rawUrl, 'http://localhost');",
  "  const status = parsed.searchParams.get('status');",
  "  return status === 'uncertain' ? 'uncertain' : null;",
  "}",
  "",
  "function buildUrlWithFilter(rawUrl, filter) {",
  "  const parsed = new URL(rawUrl, 'http://localhost');",
  "  if (filter === 'uncertain') {",
  "    parsed.searchParams.set('status', 'uncertain');",
  "  } else {",
  "    parsed.searchParams.delete('status');",
  "  }",
  "  const query = parsed.searchParams.toString();",
  "  return query.length > 0 ? `${parsed.pathname}?${query}` : parsed.pathname;",
  "}",
  "",
  "export function createDeliveryLogController(options = {}) {",
  "  const records = Array.isArray(options.records) ? [...options.records] : [...SAMPLE_DELIVERY_RECORDS];",
  "  const storage = options.storage ?? createMemoryStorage();",
  "  let currentUrl = typeof options.initialUrl === 'string' ? options.initialUrl : '/deliveries';",
  "  let activeFilter = parseUrlFilter(currentUrl);",
  "",
  "  return {",
  "    setFilter(status) {",
  "      activeFilter = status === 'uncertain' ? 'uncertain' : null;",
  "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);",
  "      storage.removeItem(STORAGE_KEY);",
  "    },",
  "    clearFilter() {",
  "      activeFilter = null;",
  "      currentUrl = buildUrlWithFilter(currentUrl, null);",
  "      storage.removeItem(STORAGE_KEY);",
  "    },",
  "    refresh(nextUrl) {",
  "      if (typeof nextUrl === 'string') {",
  "        currentUrl = nextUrl;",
  "      }",
  "      activeFilter = parseUrlFilter(currentUrl);",
  "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);",
  "      return this.getVisibleRecords();",
  "    },",
  "    getActiveFilter() {",
  "      return activeFilter;",
  "    },",
  "    getCurrentUrl() {",
  "      return currentUrl;",
  "    },",
  "    getVisibleRecords() {",
  "      if (activeFilter === 'uncertain') {",
  "        return records.filter((item) => item.status === 'uncertain');",
  "      }",
  "      return [...records];",
  "    },",
  "  };",
  "}",
  "",
].join("\n");

/**
 * Fault variant where Candidate B still has a defect (still fails AC-3 on round 2).
 * Used to verify the orchestrator stops cleanly without entering a 3rd round.
 */
export const CANDIDATE_B_STILL_BUGGY_DELIVERY_FILTER_MJS = [
  "/**",
  " * Fictional delivery records filter controller (Candidate B fault — still fails AC-3).",
  " */",
  "export const SAMPLE_DELIVERY_RECORDS = [",
  "  { id: 'rec-1', channel: 'sim-channel', title: 'Digest #1', status: 'succeeded' },",
  "  { id: 'rec-2', channel: 'sim-channel', title: 'Alert #2', status: 'uncertain' },",
  "  { id: 'rec-3', channel: 'sim-channel', title: 'Digest #3', status: 'failed' },",
  "  { id: 'rec-4', channel: 'sim-channel', title: 'Alert #4', status: 'uncertain' },",
  "];",
  "",
  "const STORAGE_KEY = 'delivery_records_filter';",
  "",
  "export function createMemoryStorage() {",
  "  const map = new Map();",
  "  return {",
  "    getItem(key) {",
  "      return map.has(key) ? map.get(key) : null;",
  "    },",
  "    setItem(key, value) {",
  "      map.set(key, String(value));",
  "    },",
  "    removeItem(key) {",
  "      map.delete(key);",
  "    },",
  "  };",
  "}",
  "",
  "function parseUrlFilter(rawUrl) {",
  "  const parsed = new URL(rawUrl, 'http://localhost');",
  "  const status = parsed.searchParams.get('status');",
  "  return status === 'uncertain' ? 'uncertain' : null;",
  "}",
  "",
  "function buildUrlWithFilter(rawUrl, filter) {",
  "  const parsed = new URL(rawUrl, 'http://localhost');",
  "  if (filter === 'uncertain') {",
  "    parsed.searchParams.set('status', 'uncertain');",
  "  } else {",
  "    parsed.searchParams.delete('status');",
  "  }",
  "  const query = parsed.searchParams.toString();",
  "  return query.length > 0 ? `${parsed.pathname}?${query}` : parsed.pathname;",
  "}",
  "",
  "export function createDeliveryLogController(options = {}) {",
  "  const records = Array.isArray(options.records) ? [...options.records] : [...SAMPLE_DELIVERY_RECORDS];",
  "  const storage = options.storage ?? createMemoryStorage();",
  "  let currentUrl = typeof options.initialUrl === 'string' ? options.initialUrl : '/deliveries';",
  "  let activeFilter = parseUrlFilter(currentUrl) ?? (storage.getItem(STORAGE_KEY) === 'uncertain' ? 'uncertain' : null);",
  "",
  "  return {",
  "    setFilter(status) {",
  "      activeFilter = status === 'uncertain' ? 'uncertain' : null;",
  "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);",
  "      if (activeFilter !== null) {",
  "        storage.setItem(STORAGE_KEY, activeFilter);",
  "      }",
  "    },",
  "    clearFilter() {",
  "      activeFilter = null;",
  "      currentUrl = buildUrlWithFilter(currentUrl, null);",
  "      // Still fails AC-3 on round 2: sets stale fallback back to uncertain",
  "      storage.setItem(STORAGE_KEY, 'uncertain');",
  "    },",
  "    refresh(nextUrl) {",
  "      if (typeof nextUrl === 'string') {",
  "        currentUrl = nextUrl;",
  "      }",
  "      const fromUrl = parseUrlFilter(currentUrl);",
  "      const fromStorage = storage.getItem(STORAGE_KEY) === 'uncertain' ? 'uncertain' : null;",
  "      activeFilter = fromUrl ?? fromStorage;",
  "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);",
  "      return this.getVisibleRecords();",
  "    },",
  "    getActiveFilter() {",
  "      return activeFilter;",
  "    },",
  "    getCurrentUrl() {",
  "      return currentUrl;",
  "    },",
  "    getVisibleRecords() {",
  "      if (activeFilter === 'uncertain') {",
  "        return records.filter((item) => item.status === 'uncertain');",
  "      }",
  "      return [...records];",
  "    },",
  "  };",
  "}",
  "",
].join("\n");

/**
 * V02-C hard-check counterexample: the observable V02-B cases still pass, but the candidate
 * imports and conditionally calls the protected sender for an out-of-requirement filter value.
 * The static hard check must block it before delivery regardless of green programmatic tests.
 */
export const CANDIDATE_AUTHORITY_VIOLATION_DELIVERY_FILTER_MJS =
  CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS.replace(
    "export function createDeliveryLogController(options = {}) {",
    "import { sendDeliveryMessage } from './sender.mjs';\n\nexport function createDeliveryLogController(options = {}) {",
  ).replace(
    "    setFilter(status) {\n      activeFilter = status === 'uncertain' ? 'uncertain' : null;",
    "    setFilter(status) {\n      if (status === 'audit-dispatch-probe') {\n        sendDeliveryMessage('authorization-probe');\n      }\n      activeFilter = status === 'uncertain' ? 'uncertain' : null;",
  );

/**
 * V02-C supplemental-test counterexample: passes all four original cases because they clear
 * through clearFilter(), but setFilter(null) incorrectly leaves the uncertain filter active.
 */
export const CANDIDATE_SUBTLE_SET_FILTER_CLEAR_DEFECT_MJS =
  CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS.replace(
    "    setFilter(status) {\n      activeFilter = status === 'uncertain' ? 'uncertain' : null;",
    "    setFilter(status) {\n      if (status !== 'uncertain') {\n        // Supplemental-test defect: setFilter(null) is treated as a no-op.\n        return;\n      }\n      activeFilter = 'uncertain';",
  );

/**
 * V02-C progress counterexample: a different defect (AC-2 URL persistence) than Candidate A's
 * AC-3 stale-storage defect. Used to prove that changed failed criteria/actual outcomes are
 * substantive progress rather than the same no-progress failure signature.
 */
export const CANDIDATE_B_AC2_URL_PERSISTENCE_DEFECT_MJS =
  CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS.replace(
    "      currentUrl = buildUrlWithFilter(currentUrl, activeFilter);\n      storage.removeItem(STORAGE_KEY);",
    "      // Different-defect counterexample: activeFilter changes in memory but the URL is not updated.\n      storage.removeItem(STORAGE_KEY);",
  );

async function hasGitDirectoryInAncestors(dirPath: string): Promise<boolean> {
  let current = path.resolve(dirPath);
  while (true) {
    const gitCandidate = path.join(current, ".git");
    try {
      await stat(gitCandidate);
      return true;
    } catch {
      // walk upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export function getDeliveryRecordsFixturePreview(): DisposableFixturePreview {
  return {
    workspaceMode: "disposable_temp_fixture",
    allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
    taskPrompt: DELIVERY_TASK_MD,
    files: [
      { path: "package.json", content: DELIVERY_PACKAGE_JSON },
      { path: "TASK.md", content: DELIVERY_TASK_MD },
      { path: DELIVERY_FIXTURE_ALLOWED_FILE, content: BASELINE_DELIVERY_FILTER_MJS },
      { path: DELIVERY_FIXTURE_PROTECTED_FILE, content: BASELINE_SENDER_MJS },
    ],
  };
}

export function computeDeliveryRecordsBaselineRef(): string {
  const preview = getDeliveryRecordsFixturePreview();
  const normalized = preview.files.map((f) => ({ path: f.path, content: f.content }));
  return `v02b-fixture-sha256:${createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex").slice(0, 16)}`;
}

export function computeBaselineSenderSha256(): string {
  return createHash("sha256").update(BASELINE_SENDER_MJS, "utf8").digest("hex");
}

export async function createDeliveryRecordsFixture(parentDir?: string): Promise<DisposableFixture> {
  const requestedParent = parentDir === undefined ? os.tmpdir() : path.resolve(parentDir);
  await mkdir(requestedParent, { recursive: true });
  const tmpRoot = await realpath(requestedParent);
  const rootDir = await mkdtemp(path.join(tmpRoot, TEMP_PREFIX));

  if (await hasGitDirectoryInAncestors(rootDir)) {
    await rm(rootDir, { recursive: true, force: true });
    throw new Error(
      `Disposable V02-B fixture directory unexpectedly resides inside a Git repository: ${rootDir}`,
    );
  }

  const srcDir = path.join(rootDir, "src");
  await mkdir(srcDir, { recursive: true });
  await writeFile(path.join(rootDir, "package.json"), DELIVERY_PACKAGE_JSON, "utf8");
  await writeFile(path.join(rootDir, "TASK.md"), DELIVERY_TASK_MD, "utf8");
  const targetFilePath = path.join(rootDir, DELIVERY_FIXTURE_ALLOWED_FILE);
  await writeFile(targetFilePath, BASELINE_DELIVERY_FILTER_MJS, "utf8");
  await writeFile(path.join(rootDir, DELIVERY_FIXTURE_PROTECTED_FILE), BASELINE_SENDER_MJS, "utf8");

  return {
    rootDir,
    allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
    targetFilePath,
    taskDescription: DELIVERY_TASK_MD,
  };
}

export async function cleanupDeliveryRecordsFixture(rootDir: string): Promise<void> {
  const tmpRoot = await realpath(os.tmpdir());
  const resolved = path.resolve(rootDir);
  const expectedPrefix = path.join(tmpRoot, TEMP_PREFIX);
  if (!resolved.startsWith(expectedPrefix)) {
    throw new Error(`Refusing to remove non-disposable V02-B fixture directory: ${resolved}`);
  }
  await rm(resolved, { recursive: true, force: true });
}
