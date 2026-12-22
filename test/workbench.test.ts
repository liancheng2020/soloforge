import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ProjectService, WorkbenchStore, inspectLocalRepository, startWorkbenchServer } from "../src/workbench.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-workbench-test-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}
async function createRepo(dir: string, options?: { readonly empty?: boolean; readonly detached?: boolean }): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main"); git(dir, "config", "user.email", "test@example.invalid"); git(dir, "config", "user.name", "SoloForge Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "sample-node-project", private: true, type: "module", engines: { node: ">=22" }, scripts: { typecheck: "tsc --noEmit", test: "node --test", build: "tsc" }, devDependencies: { typescript: "^5.8.0" } }, null, 2));
  await writeFile(path.join(dir, "tsconfig.json"), "{}\n"); await writeFile(path.join(dir, "package-lock.json"), "{}\n"); await writeFile(path.join(dir, ".nvmrc"), "22\n"); await writeFile(path.join(dir, ".env"), "SYNTHETIC_SECRET=sk-do-not-read-this-secret-123456789\n");
  if (options?.empty !== true) {
    git(dir, "add", "package.json", "tsconfig.json", "package-lock.json", ".nvmrc"); git(dir, "commit", "-m", "initial");
    if (options?.detached === true) git(dir, "checkout", "--detach");
  }
  return dir;
}
async function jsonRequest(url: string, init: RequestInit = {}): Promise<{ status: number; json: any; headers: Headers }> {
  const response = await fetch(url, init); const json = await response.json(); return { status: response.status, json, headers: response.headers };
}

describe("V03-A1 local project registry and read-only repository inspection", () => {
  it("identifies Node/TypeScript repo, supported edge states and never executes malicious package scripts or Git hooks", async () => {
    await withTempDir(async (tmpDir) => {
      const repo = await createRepo(path.join(tmpDir, "repo"));
      const marker = path.join(tmpDir, "ran-marker");
      const pkg = JSON.parse(await readFile(path.join(repo, "package.json"), "utf8")) as { scripts: Record<string, string> };
      pkg.scripts["test"] = `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, "\\\\")}','pwned')"`;
      await writeFile(path.join(repo, "package.json"), JSON.stringify(pkg));
      await writeFile(path.join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho pwned > '${marker}'\n`, { mode: 0o755 });
      const inspected = await inspectLocalRepository(repo);
      assert.equal(inspected.path, await (await import("node:fs/promises")).realpath(repo));
      assert.equal(inspected.git.branch, "main"); assert.match(inspected.git.headSha ?? "", /^[0-9a-f]{40}$/); assert.equal(inspected.git.dirty, true);
      assert.deepEqual(inspected.environment.techStack, ["nodejs", "typescript"]); assert.equal(inspected.environment.packageManager, "npm"); assert.equal(inspected.environment.lockfiles[0], "package-lock.json"); assert.equal(inspected.environment.runtime.node, ">=22");
      assert.equal(inspected.suggestedCommands.typecheck, "npm run typecheck"); assert.equal(inspected.suggestedCommands.test, "npm run test"); assert.equal(inspected.suggestedCommands.build, "npm run build");
      assert.equal(existsSync(marker), false, "Inspection must not execute package scripts or Git hooks.");
      const empty = await createRepo(path.join(tmpDir, "empty"), { empty: true }); const emptyInfo = await inspectLocalRepository(empty); assert.equal(emptyInfo.git.emptyRepository, true); assert.equal(emptyInfo.git.headSha, null);
      const detached = await createRepo(path.join(tmpDir, "detached"), { detached: true }); const detachedInfo = await inspectLocalRepository(detached); assert.equal(detachedInfo.git.detachedHead, true); assert.equal(detachedInfo.git.branch, null);
      await assert.rejects(() => inspectLocalRepository(path.join(tmpDir, "missing")), /不存在/);
      await mkdir(path.join(tmpDir, "plain")); await assert.rejects(() => inspectLocalRepository(path.join(tmpDir, "plain")), /不是 Git 仓库/);
    });
  });

  it("prevents aliases/duplicates, isolates profiles, persists restart and removes registry only", async () => {
    await withTempDir(async (tmpDir) => {
      const repoA = await createRepo(path.join(tmpDir, "alpha")); const repoB = await createRepo(path.join(tmpDir, "beta"));
      const db = path.join(tmpDir, "workbench.sqlite"); const alias = path.join(tmpDir, "alpha-alias"); await symlink(repoA, alias, "dir");
      let store = new WorkbenchStore(db); let service = new ProjectService(store);
      const a = await service.create({ path: repoA + path.sep, name: "Alpha", allowedPaths: ["src/**"], forbiddenPaths: ["secrets/**"], commands: { typecheck: "npm run typecheck", test: null, build: null } });
      assert.equal(a.configVersion, 1); assert.equal(a.outboundContentPolicy, "deny"); assert.equal(a.hardLimits.allowRepositoryScriptExecution, false); assert.equal(JSON.stringify(a).includes("sk-do-not-read"), false);
      await assert.rejects(() => service.create({ path: alias }), /已经登记/); await assert.rejects(() => service.create({ path: repoA + "/./" }), /已经登记/);
      const b = await service.create({ path: repoB, name: "Beta" }); assert.equal(service.current()?.id, b.id); assert.equal(b.allowedPaths.length, 0);
      const updated = service.update(a.id, { name: "Alpha Updated", notes: "persist me", allowedPaths: ["src/**", "tests/**"], outboundContentPolicy: "deny" }); assert.equal(updated.configVersion, 2);
      assert.throws(() => service.update(a.id, { outboundContentPolicy: "allow" }), /硬性外发限制/);
      service.select(a.id); store.close();
      store = new WorkbenchStore(db); service = new ProjectService(store); assert.equal(service.list().length, 2); assert.equal(service.current()?.name, "Alpha Updated"); assert.equal(service.get(a.id).notes, "persist me"); assert.equal(service.get(b.id).allowedPaths.length, 0);
      service.remove(a.id); assert.equal(service.get(b.id).name, "Beta"); assert.equal(service.current()?.id, b.id); assert.equal(existsSync(path.join(repoA, "package.json")), true); assert.equal(existsSync(path.join(repoA, ".git")), true); store.close();
    });
  });
});

describe("V03-A1 local web server security and API", () => {
  it("enforces loopback Host, same-origin session writes, path confinement, unified errors and redaction with restart persistence", async () => {
    await withTempDir(async (tmpDir) => {
      const repo = await createRepo(path.join(tmpDir, "repo")); const db = path.join(tmpDir, "workbench.sqlite");
      let server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      try {
        assert.equal(server.host, "127.0.0.1"); const health = await jsonRequest(`${server.url}/api/health`); assert.equal(health.status, 200); assert.equal(health.json.loopbackOnly, true);
        const page = await fetch(`${server.url}/`); assert.equal(page.status, 200); const cookie = page.headers.getSetCookie()[0]!.split(";", 1)[0]!; assert.match(cookie, /^soloforge_session=/); await page.text();
        assert.equal((await fetch(`${server.url}/api/projects`)).status, 401);
        const authHeaders = { Cookie: cookie, Origin: server.url };
        const badOrigin = await jsonRequest(`${server.url}/api/projects/inspect`, { method: "POST", headers: { Cookie: cookie, Origin: "http://evil.example", "Content-Type": "application/json" }, body: JSON.stringify({ path: repo }) }); assert.equal(badOrigin.status, 403); assert.equal(badOrigin.json.error.code, "invalid_origin");
        const badJson = await jsonRequest(`${server.url}/api/projects/inspect`, { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: "{bad" }); assert.equal(badJson.status, 400); assert.equal(badJson.json.error.code, "invalid_json");
        const inspected = await jsonRequest(`${server.url}/api/projects/inspect`, { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ path: repo }) }); assert.equal(inspected.status, 200); assert.equal(inspected.json.inspection.git.branch, "main"); assert.equal(JSON.stringify(inspected.json).includes("SYNTHETIC_SECRET"), false);
        const created = await jsonRequest(`${server.url}/api/projects`, { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ path: repo, name: "API Repo", allowedPaths: ["src/**"] }) }); assert.equal(created.status, 201); const id = created.json.project.id as string;
        const dup = await jsonRequest(`${server.url}/api/projects`, { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ path: repo + "/./" }) }); assert.equal(dup.status, 409); assert.equal(dup.json.error.code, "duplicate_project_path");
        const patched = await jsonRequest(`${server.url}/api/projects/${id}`, { method: "PATCH", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Persisted Name", notes: "api note" }) }); assert.equal(patched.status, 200); assert.equal(patched.json.project.configVersion, 2);
        const traversal = await jsonRequest(`${server.url}/..%2fREADME.md`); assert.equal(traversal.status, 400); assert.equal(traversal.json.error.code, "invalid_path");
        const hostileHost = await new Promise<number>((resolve) => { const req = http.request({ host: "127.0.0.1", port: server.port, path: "/api/health", headers: { Host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }); req.end(); }); assert.equal(hostileHost, 403);
        await server.close();
        server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
        await (await fetch(`${server.url}/`)).text();
        const page2 = await fetch(`${server.url}/`); const cookie2 = page2.headers.getSetCookie()[0]!.split(";", 1)[0]!; await page2.text();
        const listed = await jsonRequest(`${server.url}/api/projects`, { headers: { Cookie: cookie2 } }); assert.equal(listed.status, 200); assert.equal(listed.json.projects[0].name, "Persisted Name"); assert.equal(listed.json.currentProjectId, id); assert.equal(JSON.stringify(listed.json).includes("SYNTHETIC_SECRET"), false);
      } finally { await server.close().catch(() => {}); }
    });
  });
});
