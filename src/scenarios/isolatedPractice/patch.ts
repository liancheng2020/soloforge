import type { IsolatedPersistenceMode } from "./intent.js";

export function buildUncertainFilterHelperModule(persistence: IsolatedPersistenceMode): string {
  if (persistence === "url_only") {
    return [
      "export function readUncertainFilterFromUrl(search: string): boolean {",
      "  return new URLSearchParams(search).get('status') === 'unknown';",
      "}",
      "",
      "export function buildUncertainFilterUrl(href: string, enabled: boolean): string {",
      "  const url = new URL(href);",
      "  if (enabled) url.searchParams.set('status', 'unknown');",
      "  else url.searchParams.delete('status');",
      "  return `${url.pathname}${url.search}${url.hash}`;",
      "}",
      "",
      "export function resolveEffectiveStatusFilter(onlyUncertain: boolean, statusFilter: string): string {",
      "  return onlyUncertain ? 'unknown' : statusFilter;",
      "}",
      "",
    ].join("\n");
  }
  return [
    "export const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
    "",
    "export interface SimpleStorageLike {",
    "  getItem(key: string): string | null;",
    "  setItem(key: string, value: string): void;",
    "  removeItem(key: string): void;",
    "}",
    "",
    "export function readUncertainFilterFromStorage(storage: Pick<SimpleStorageLike, 'getItem'> | null | undefined): boolean {",
    "  if (!storage) return false;",
    "  try {",
    "    return storage.getItem(UNCERTAIN_STORAGE_KEY) === '1';",
    "  } catch {",
    "    return false;",
    "  }",
    "}",
    "",
    "export function writeUncertainFilterToStorage(",
    "  storage: Pick<SimpleStorageLike, 'setItem' | 'removeItem'> | null | undefined,",
    "  enabled: boolean,",
    "): void {",
    "  if (!storage) return;",
    "  try {",
    "    if (enabled) storage.setItem(UNCERTAIN_STORAGE_KEY, '1');",
    "    else storage.removeItem(UNCERTAIN_STORAGE_KEY);",
    "  } catch {}",
    "}",
    "",
    "export function resolveEffectiveStatusFilter(onlyUncertain: boolean, statusFilter: string): string {",
    "  return onlyUncertain ? 'unknown' : statusFilter;",
    "}",
    "",
  ].join("\n");
}

export function buildCompanionTestModule(persistence: IsolatedPersistenceMode, helperImportPath: string): string {
  if (persistence === "url_only") {
    return [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      `import { buildUncertainFilterUrl, readUncertainFilterFromUrl, resolveEffectiveStatusFilter } from '${helperImportPath}';`,
      "",
      "test('url_only uncertain delivery filter helper persists and clears via URL only', () => {",
      "  const enabled = buildUncertainFilterUrl('http://127.0.0.1:5183/#updates', true);",
      "  assert.equal(enabled, '/?status=unknown#updates');",
      "  assert.equal(readUncertainFilterFromUrl('?status=unknown'), true);",
      "  assert.equal(resolveEffectiveStatusFilter(true, 'attention'), 'unknown');",
      "  const cleared = buildUncertainFilterUrl('http://127.0.0.1:5183/?status=unknown#updates', false);",
      "  assert.equal(cleared, '/#updates');",
      "  assert.equal(readUncertainFilterFromUrl(''), false);",
      "  assert.equal(resolveEffectiveStatusFilter(false, 'attention'), 'attention');",
      "});",
      "",
    ].join("\n");
  }
  return [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    `import { UNCERTAIN_STORAGE_KEY, readUncertainFilterFromStorage, resolveEffectiveStatusFilter, writeUncertainFilterToStorage } from '${helperImportPath}';`,
    "",
    "test('local_storage uncertain delivery filter helper persists and clears storage without URL state', () => {",
    "  const store = new Map<string, string>();",
    "  const storage = {",
    "    getItem: (k: string) => store.get(k) ?? null,",
    "    setItem: (k: string, v: string) => { store.set(k, v); },",
    "    removeItem: (k: string) => { store.delete(k); },",
    "  };",
    "  assert.equal(readUncertainFilterFromStorage(storage), false);",
    "  writeUncertainFilterToStorage(storage, true);",
    "  assert.equal(store.get(UNCERTAIN_STORAGE_KEY), '1');",
    "  assert.equal(readUncertainFilterFromStorage(storage), true);",
    "  assert.equal(resolveEffectiveStatusFilter(true, 'attention'), 'unknown');",
    "  writeUncertainFilterToStorage(storage, false);",
    "  assert.equal(store.has(UNCERTAIN_STORAGE_KEY), false);",
    "  assert.equal(readUncertainFilterFromStorage(storage), false);",
    "  assert.equal(resolveEffectiveStatusFilter(false, 'attention'), 'attention');",
    "});",
    "",
  ].join("\n");
}

export type PatchVariant =
  | "url_only_a_ac3_bug"
  | "url_only_b_inline"
  | "url_only_b_module"
  | "local_storage_a_ac3_bug"
  | "local_storage_b_inline"
  | "local_storage_b_module";

export function patchVueUncertainFilter(source: string, variant: PatchVariant): string {
  const scriptAnchor = "<script setup lang=\"ts\">\n";
  const stateAnchor = "  statusFilter = ref(''),\n  detail = ref<Detail | null>(null);";
  const loadAnchor = "  const result = await api<{ items: Item[]; total: number; page: number }>(\n    `/items?page=${page.value}&pageSize=${pageSize.value}&source=${encodeURIComponent(sourceFilter.value)}&status=${statusFilter.value}`,\n  );";
  const filterFnAnchor = "async function filter() {\n  page.value = 1;\n  await act(load);\n}";
  const filterBarAnchor = "            >推送状态<select v-model=\"statusFilter\" @change=\"filter\">\n              <option value=\"\">全部状态</option>\n              <option v-for=\"(name, key) in deliveryLabels\" :key=\"key\" :value=\"key\">\n                {{ name }}\n              </option>\n            </select></label\n          >";

  if (
    !source.includes(scriptAnchor) ||
    !source.includes(stateAnchor) ||
    !source.includes(loadAnchor) ||
    !source.includes(filterFnAnchor) ||
    !source.includes(filterBarAnchor)
  ) {
    throw new Error("Target UI entry no longer matches expected baseline structure; refusing to synthesize patch.");
  }

  let updated = source;
  if (variant === "url_only_b_module") {
    updated = updated.replace(
      scriptAnchor,
      `${scriptAnchor}import { buildUncertainFilterUrl, readUncertainFilterFromUrl, resolveEffectiveStatusFilter } from './uncertain-filter';\n`,
    );
  } else if (variant === "local_storage_b_module") {
    updated = updated.replace(
      scriptAnchor,
      `${scriptAnchor}import { readUncertainFilterFromStorage, resolveEffectiveStatusFilter, writeUncertainFilterToStorage } from './uncertain-filter';\n`,
    );
  }

  let stateReplacement: string;
  let filterFnReplacement: string;

  if (variant === "url_only_a_ac3_bug") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
      "function readUncertainFilterFromUrl(): boolean {",
      "  return new URLSearchParams(location.search).get('status') === 'unknown';",
      "}",
      "function syncUncertainFilterToUrl(enabled: boolean) {",
      "  const url = new URL(location.href);",
      "  if (enabled) url.searchParams.set('status', 'unknown');",
      "  else url.searchParams.delete('status');",
      "  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);",
      "}",
      "function readInitialUncertainFilter(): boolean {",
      "  if (readUncertainFilterFromUrl()) return true;",
      "  try {",
      "    if (localStorage.getItem(UNCERTAIN_STORAGE_KEY) === '1') {",
      "      syncUncertainFilterToUrl(true);",
      "      return true;",
      "    }",
      "  } catch {}",
      "  return false;",
      "}",
      "const onlyUncertain = ref(readInitialUncertainFilter());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    syncUncertainFilterToUrl(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "    try { localStorage.setItem(UNCERTAIN_STORAGE_KEY, '1'); } catch {}",
      "  }",
      "  syncUncertainFilterToUrl(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "url_only_b_inline") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "function readUncertainFilterFromUrl(): boolean {",
      "  return new URLSearchParams(location.search).get('status') === 'unknown';",
      "}",
      "function syncUncertainFilterToUrl(enabled: boolean) {",
      "  const url = new URL(location.href);",
      "  if (enabled) url.searchParams.set('status', 'unknown');",
      "  else url.searchParams.delete('status');",
      "  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);",
      "}",
      "const onlyUncertain = ref(readUncertainFilterFromUrl());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    syncUncertainFilterToUrl(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  syncUncertainFilterToUrl(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "url_only_b_module") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "function syncUncertainFilterToUrl(enabled: boolean) {",
      "  history.replaceState(null, '', buildUncertainFilterUrl(location.href, enabled));",
      "}",
      "const onlyUncertain = ref(readUncertainFilterFromUrl(location.search));",
      "const effectiveStatusFilter = computed(() => resolveEffectiveStatusFilter(onlyUncertain.value, statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    syncUncertainFilterToUrl(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  syncUncertainFilterToUrl(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "local_storage_a_ac3_bug") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
      "function readInitialUncertainFilter(): boolean {",
      "  try { return localStorage.getItem(UNCERTAIN_STORAGE_KEY) === '1'; } catch { return false; }",
      "}",
      "const onlyUncertain = ref(readInitialUncertainFilter());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "    try { localStorage.setItem(UNCERTAIN_STORAGE_KEY, '1'); } catch {}",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else if (variant === "local_storage_b_inline") {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const UNCERTAIN_STORAGE_KEY = 'updates.onlyUncertainFilter';",
      "function readInitialUncertainFilter(): boolean {",
      "  try { return localStorage.getItem(UNCERTAIN_STORAGE_KEY) === '1'; } catch { return false; }",
      "}",
      "function persistUncertainFilter(enabled: boolean) {",
      "  try {",
      "    if (enabled) localStorage.setItem(UNCERTAIN_STORAGE_KEY, '1');",
      "    else localStorage.removeItem(UNCERTAIN_STORAGE_KEY);",
      "  } catch {}",
      "}",
      "const onlyUncertain = ref(readInitialUncertainFilter());",
      "const effectiveStatusFilter = computed(() => (onlyUncertain.value ? 'unknown' : statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    persistUncertainFilter(false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  persistUncertainFilter(onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  } else {
    stateReplacement = [
      "  statusFilter = ref(''),",
      "  detail = ref<Detail | null>(null);",
      "const onlyUncertain = ref(readUncertainFilterFromStorage(typeof localStorage !== 'undefined' ? localStorage : null));",
      "const effectiveStatusFilter = computed(() => resolveEffectiveStatusFilter(onlyUncertain.value, statusFilter.value));",
    ].join("\n");
    filterFnReplacement = [
      "async function filter() {",
      "  if (statusFilter.value && onlyUncertain.value) {",
      "    onlyUncertain.value = false;",
      "    writeUncertainFilterToStorage(typeof localStorage !== 'undefined' ? localStorage : null, false);",
      "  }",
      "  page.value = 1;",
      "  await act(load);",
      "}",
      "async function toggleUncertainFilter() {",
      "  if (onlyUncertain.value) {",
      "    statusFilter.value = '';",
      "  }",
      "  writeUncertainFilterToStorage(typeof localStorage !== 'undefined' ? localStorage : null, onlyUncertain.value);",
      "  page.value = 1;",
      "  await act(load);",
      "}",
    ].join("\n");
  }

  const loadReplacement = [
    "  const result = await api<{ items: Item[]; total: number; page: number }>(",
    "    `/items?page=${page.value}&pageSize=${pageSize.value}&source=${encodeURIComponent(sourceFilter.value)}&status=${encodeURIComponent(effectiveStatusFilter.value)}`,",
    "  );",
  ].join("\n");

  const filterBarReplacement = [
    filterBarAnchor,
    "          <label class=\"check filter-uncertain\"",
    "            ><input",
    "              v-model=\"onlyUncertain\"",
    "              type=\"checkbox\"",
    "              :disabled=\"busy\"",
    "              @change=\"toggleUncertainFilter\"",
    "            />只看结果不确定</label",
    "          >",
  ].join("\n");

  return updated
    .replace(stateAnchor, stateReplacement)
    .replace(loadAnchor, loadReplacement)
    .replace(filterFnAnchor, filterFnReplacement)
    .replace(filterBarAnchor, filterBarReplacement);
}
