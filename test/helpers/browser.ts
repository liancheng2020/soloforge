import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { V03C_ISOLATED_PROJECT_MODE } from "../../shared/contracts/task.js";

function browserExecutable(): { readonly path: string | null; readonly reason: string } {
  const configured = process.env["SOLOFORGE_BROWSER_PATH"] ?? process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (configured !== undefined) {
    return existsSync(configured)
      ? { path: configured, reason: "" }
      : { path: null, reason: `配置的浏览器路径不存在：${configured}` };
  }
  const candidates = [
    (() => { try { return chromium.executablePath(); } catch { return undefined; } })(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((item): item is string => typeof item === "string" && item.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { path: candidate, reason: "" };
  }
  return { path: null, reason: "未找到可执行 Chrome/Chromium；请设置 SOLOFORGE_BROWSER_PATH。" };
}

export async function launchBrowser(t: { skip(message: string): void }): Promise<Browser | null> {
  const executable = browserExecutable();
  if (executable.path === null) { t.skip(executable.reason); return null; }
  return chromium.launch({ executablePath: executable.path, headless: true, args: ["--no-sandbox"] });
}

// Only the offline rehearsal may accept this budget. Starting still needs a separate confirmation.
export async function previewIsolatedPractice(page: Page): Promise<void> {
  if (await page.locator("#task-execution-mode").inputValue() !== V03C_ISOLATED_PROJECT_MODE) {
    throw new Error("仅允许在隔离项目演练中确认次数与时间限额。");
  }
  await page.locator("#budget-accept-count-time").check();
  await page.getByRole("button", { name: "检查项目、配置与预算", exact: true }).click();
  const preview = page.locator(".preview-panel");
  await preview.waitFor({ timeout: 20_000 });
  if (await preview.locator(".confirm-check input").isDisabled()) {
    // Do not copy repository paths or arbitrary server messages to the CLI.
    const blockers = await preview.locator(".blockers li").allTextContents();
    const codes = blockers.map(text => /^([a-z][a-z0-9_]{1,80}):/.exec(text)?.[1] ?? "unknown");
    throw new Error(`隔离演练预览被阻断（${codes.join(", ") || "unknown"}）。`);
  }
}

export async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow detected (scrollWidth=${String(metrics.scrollWidth)}, innerWidth=${String(metrics.innerWidth)})`,
  );
}

export function screenshotWriter(target: string | null, folder: string, scrollToTop: boolean) {
  return async (page: Page, tempDir: string, name: string): Promise<void> => {
    const directory = target ?? path.join(tempDir, folder);
    await mkdir(directory, { recursive: true });
    if (scrollToTop) await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(directory, name), fullPage: true });
  };
}
