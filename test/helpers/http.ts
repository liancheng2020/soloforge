import assert from "node:assert/strict";
import type { WorkbenchServerHandle } from "../../src/workbench/server.js";

export function record(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, unknown>;
}

export async function sessionCookie(server: WorkbenchServerHandle): Promise<string> {
  const response = await fetch(`${server.url}/`);
  const setCookie = response.headers.getSetCookie()[0];
  assert.ok(setCookie !== undefined);
  await response.text();
  return setCookie.split(";", 1)[0] ?? "";
}

export async function jsonRequest(url: string, init: RequestInit = {}): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, init);
  return { status: response.status, json: await response.json() };
}
