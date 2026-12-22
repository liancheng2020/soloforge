import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, loadConfigFromFile } from "vite";
import { inspectLocalRepository, ProjectService, startWorkbenchServer, WorkbenchStore, type GitCommandRunner } from "../src/workbench.js";
import { validateWorkbenchProxyRequest, resolveWorkbenchApiTarget } from "../src/workbenchProxyGuard.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "soloforge-workbench-rework-"));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function createRepo(dir: string, packageJson: Record<string, unknown> = {
  name: "rework-fixture",
  private: true,
  type: "module",
  engines: { node: ">=22" },
  scripts: { typecheck: "tsc --noEmit", test: "node --test", build: "tsc" },
  devDependencies: { typescript: "^5.8.0" },
}): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "rework@example.invalid");
  git(dir, "config", "user.name", "Rework Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify(packageJson, null, 2));
  await writeFile(path.join(dir, "tsconfig.json"), "{}\n");
  await writeFile(path.join(dir, "package-lock.json"), "{}\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

describe("V03-A1 independent rework regressions", () => {
  it("bounds runtime declaration reads and validates engines.node without a type assertion", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"), {
        name: "runtime-shape",
        engines: { node: { version: ">=22" } },
        scripts: { test: "node --test" },
      });
      const outside = path.join(root, "outside-nvmrc");
      await writeFile(outside, "OUTSIDE_SECRET_SHOULD_NOT_LEAK\n");
      await symlink(outside, path.join(repo, ".nvmrc"));
      const inspected = await inspectLocalRepository(repo);
      assert.equal(inspected.environment.runtime.node, null);
      assert.equal(inspected.environment.runtime.nvmrc, null);
      assert.equal(inspected.environment.runtime.declaredEngines["node"], undefined);
      assert.equal(JSON.stringify(inspected).includes("OUTSIDE_SECRET"), false);
    });
  });

  it("does not follow an outside package.json symlink or treat it as a manifest", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const outside = path.join(root, "outside-package.json");
      await writeFile(outside, JSON.stringify({ engines: { node: "99" }, scripts: { test: "leaked" } }));
      await rm(path.join(repo, "package.json"));
      await symlink(outside, path.join(repo, "package.json"));
      const inspected = await inspectLocalRepository(repo);
      assert.equal(inspected.environment.manifestPath, null);
      assert.equal(inspected.environment.runtime.node, null);
      assert.equal(inspected.suggestedCommands.test, null);
    });
  });

  it("enforces size limits for manifests and runtime declaration files", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const hugeManifest = JSON.stringify({ engines: { node: ">=22" }, padding: "x".repeat(270 * 1024) });
      await writeFile(path.join(repo, "package.json"), hugeManifest);
      await writeFile(path.join(repo, ".node-version"), "22".repeat(3000));
      const inspected = await inspectLocalRepository(repo);
      assert.equal(inspected.environment.manifestPath, null);
      assert.equal(inspected.environment.runtime.node, null);
      assert.equal(inspected.environment.runtime.nodeVersionFile, null);
    });
  });

  it("preserves raw XY status columns and NUL-delimited names for staged, mixed, renamed, spaced and Chinese files", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      await writeFile(path.join(repo, "staged.txt"), "one\n");
      await writeFile(path.join(repo, "mixed.txt"), "one\n");
      await writeFile(path.join(repo, "old name.txt"), "rename me\n");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "fixtures");

      await writeFile(path.join(repo, "staged.txt"), "two\n");
      git(repo, "add", "staged.txt");
      await writeFile(path.join(repo, "mixed.txt"), "two\n");
      git(repo, "add", "mixed.txt");
      await writeFile(path.join(repo, "mixed.txt"), "three\n");
      git(repo, "mv", "old name.txt", "renamed 中文.txt");
      await writeFile(path.join(repo, "中文 空格.txt"), "untracked\n");

      const inspected = await inspectLocalRepository(repo);
      const entries = Reflect.get(inspected.git, "changedEntries") as readonly {
        path: string;
        originalPath: string | null;
        rawStatus: string;
      }[] | undefined;
      assert.ok(Array.isArray(entries), "Git inspection must expose structured XY entries");
      const byPath = new Map(entries.map((entry) => [entry.path, entry]));
      assert.equal(byPath.get("staged.txt")?.rawStatus, "M ");
      assert.equal(byPath.get("mixed.txt")?.rawStatus, "MM");
      assert.equal(byPath.get("中文 空格.txt")?.rawStatus, "??");
      const renamed = byPath.get("renamed 中文.txt");
      assert.ok(renamed, "rename destination must be unquoted and NUL-delimited");
      assert.equal(renamed.rawStatus, "R ");
      assert.equal(renamed.originalPath, "old name.txt");
      assert.ok(inspected.git.changedFiles.includes("renamed 中文.txt"));
      assert.ok(inspected.git.stagedCount >= 3);
      assert.equal(inspected.git.unstagedCount, 1);
      assert.equal(inspected.git.untrackedCount, 1);
    });
  });

  it("combines packageManager and lockfiles and never recommends npm without evidence", async () => {
    await withTempDir(async (root) => {
      const declaredOnly = await createRepo(path.join(root, "declared"), { packageManager: "pnpm@10.8.0", scripts: { test: "node --test" } });
      await rm(path.join(declaredOnly, "package-lock.json"));
      const pnpmInfo = await inspectLocalRepository(declaredOnly);
      assert.equal(pnpmInfo.environment.packageManager, "pnpm");
      assert.equal(pnpmInfo.suggestedCommands.test, "pnpm run test");

      const conflict = await createRepo(path.join(root, "conflict"), { packageManager: "pnpm@10.8.0", scripts: { test: "node --test" } });
      const conflictInfo = await inspectLocalRepository(conflict);
      assert.equal(conflictInfo.environment.packageManager, "ambiguous");
      assert.equal(conflictInfo.suggestedCommands.test, null);

      const unknown = await createRepo(path.join(root, "unknown"), { scripts: { test: "node --test" } });
      await rm(path.join(unknown, "package-lock.json"));
      const unknownInfo = await inspectLocalRepository(unknown);
      assert.equal(unknownInfo.environment.packageManager, "unknown");
      assert.equal(unknownInfo.suggestedCommands.test, null);
      git(unknown, "add", "-A");
      git(unknown, "commit", "-m", "remove lockfile");
    });
  });

  it("patches command fields partially: omitted values survive and null clears only that field", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const store = new WorkbenchStore(path.join(root, "workbench.sqlite"));
      try {
        const service = new ProjectService(store);
        const project = await service.create({
          path: repo,
          commands: { typecheck: "npm run typecheck", test: "npm run test", build: "npm run build" },
        });
        const patched = service.update(project.id, { commands: { test: null } });
        assert.deepEqual(patched.commands, { typecheck: "npm run typecheck", test: null, build: "npm run build" });
        const omitted = service.update(project.id, { commands: { build: "npm run build -- --silent" } });
        assert.deepEqual(omitted.commands, { typecheck: "npm run typecheck", test: null, build: "npm run build -- --silent" });
      } finally { store.close(); }
    });
  });

  it("rejects stale registration checks and refuses to write another repository after the registered path drifts", async () => {
    await withTempDir(async (root) => {
      const alpha = await createRepo(path.join(root, "alpha"));
      const beta = await createRepo(path.join(root, "beta"));
      const store = new WorkbenchStore(path.join(root, "workbench.sqlite"));
      try {
        const service = new ProjectService(store);
        await assert.rejects(
          () => service.create({ path: beta, expectedPath: alpha, expectedGitRoot: alpha }),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "inspection_stale",
        );
        const registered = await service.create({ path: alpha });
        const moved = path.join(root, "alpha-original");
        await rename(alpha, moved);
        await symlink(beta, alpha, "dir");
        await assert.rejects(
          () => service.refresh(registered.id),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "repository_identity_mismatch",
        );
        const preserved = service.get(registered.id);
        assert.equal(preserved.git.rootPath, registered.git.rootPath);
        assert.equal(preserved.git.headSha, registered.git.headSha);

        const movedRepo = await createRepo(path.join(root, "moved-repo"));
        const movedRegistration = await service.create({ path: movedRepo });
        await rename(movedRepo, path.join(root, "moved-away"));
        await assert.rejects(
          () => service.refresh(movedRegistration.id),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "project_moved_or_missing",
        );
        assert.equal(service.get(movedRegistration.id).git.rootPath, movedRegistration.git.rootPath);
      } finally { store.close(); }
    });
  });

  it("treats Git query failures, timeouts and truncated output as inspection failures instead of clean or empty repositories", async () => {
    await withTempDir(async (root) => {
      const repo = await realpath(await createRepo(path.join(root, "repo")));
      await writeFile(path.join(repo, "dirty.txt"), "dirty\n");
      git(repo, "add", "dirty.txt");
      git(repo, "commit", "-m", "dirty fixture");
      await writeFile(path.join(repo, "dirty.txt"), "changed\n");
      const sha = git(repo, "rev-parse", "HEAD");
      const base: GitCommandRunner = async (_cwd, args) => {
        if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
          return { ok: true, stdout: `${repo}\n`, stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "rev-parse" && args.includes("--absolute-git-dir")) {
          return { ok: true, stdout: `${path.join(repo, ".git")}\n`, stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "rev-parse" && args.includes("--git-common-dir")) {
          return { ok: true, stdout: ".git\n", stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "symbolic-ref") {
          return { ok: true, stdout: "main\n", stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "rev-parse") {
          return { ok: true, stdout: `${sha}\n`, stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        return { ok: true, stdout: " M dirty.txt\0", stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
      };
      assert.equal((await inspectLocalRepository(repo, { gitRunner: base })).git.dirty, true);

      const failures: readonly { readonly target: "status" | "head"; readonly result: Awaited<ReturnType<GitCommandRunner>> }[] = [
        { target: "status", result: { ok: false, stdout: "", stderr: "fatal", code: 128, timedOut: false, outputTruncated: false, exitConfirmed: true } },
        { target: "status", result: { ok: false, stdout: "", stderr: "", code: null, timedOut: true, outputTruncated: false, exitConfirmed: true } },
        { target: "status", result: { ok: false, stdout: "?? partial\0", stderr: "", code: 0, timedOut: false, outputTruncated: true, exitConfirmed: true } },
        { target: "head", result: { ok: false, stdout: "", stderr: "fatal: unable to read HEAD", code: 128, timedOut: false, outputTruncated: false, exitConfirmed: true } },
      ];
      for (const failure of failures) {
        const runner: GitCommandRunner = (cwd, args) => {
          if (failure.target === "status" && args[0] === "status") return Promise.resolve(failure.result);
          if (failure.target === "head" && args[0] === "rev-parse" && args.includes("--verify")) return Promise.resolve(failure.result);
          return base(cwd, args);
        };
        await assert.rejects(
          () => inspectLocalRepository(repo, { gitRunner: runner }),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "git_inspection_failed",
        );
      }
    });
  });

  it("merges a delayed refresh onto concurrent edits without losing metadata or regressing configVersion", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const db = path.join(root, "workbench.sqlite");
      let store = new WorkbenchStore(db);
      try {
        const service = new ProjectService(store);
        const created = await service.create({ path: repo, name: "Original", commands: { test: "npm run test" } });
        let releaseInspection!: () => void;
        const blockedInspection = new Promise<void>((resolve) => { releaseInspection = resolve; });
        let inspectionStarted!: () => void;
        const started = new Promise<void>((resolve) => { inspectionStarted = resolve; });
        const delayedService = new ProjectService(store, {
          inspect: async (candidatePath) => {
            inspectionStarted();
            await blockedInspection;
            return inspectLocalRepository(candidatePath);
          },
        });
        const refreshPromise = delayedService.refresh(created.id);
        await started;
        const edited = service.update(created.id, {
          expectedConfigVersion: 1,
          name: "Concurrent name",
          commands: { test: "node --test" },
          allowedPaths: ["src/**"],
          forbiddenPaths: ["secrets/**"],
        });
        assert.equal(edited.configVersion, 2);
        releaseInspection();
        const refreshed = await refreshPromise;
        assert.equal(refreshed.name, "Concurrent name");
        assert.equal(refreshed.commands.test, "node --test");
        assert.deepEqual(refreshed.allowedPaths, ["src/**"]);
        assert.deepEqual(refreshed.forbiddenPaths, ["secrets/**"]);
        assert.equal(refreshed.configVersion, 3);
        assert.throws(
          () => service.update(created.id, { expectedConfigVersion: 2, name: "Stale overwrite" }),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "config_version_conflict",
        );
        store.close();
        store = new WorkbenchStore(db);
        const reopened = new ProjectService(store).get(created.id);
        assert.equal(reopened.name, "Concurrent name");
        assert.equal(reopened.configVersion, 3);
      } finally { store.close(); }
    });
  });

  it("reports removal that races with refresh and leaves the project absent after reopening SQLite", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const db = path.join(root, "workbench.sqlite");
      let store = new WorkbenchStore(db);
      try {
        const service = new ProjectService(store);
        const created = await service.create({ path: repo, name: "Remove race" });
        let releaseInspection!: () => void;
        const blockedInspection = new Promise<void>((resolve) => { releaseInspection = resolve; });
        let inspectionStarted!: () => void;
        const started = new Promise<void>((resolve) => { inspectionStarted = resolve; });
        const delayedService = new ProjectService(store, {
          inspect: async (candidatePath) => {
            inspectionStarted();
            await blockedInspection;
            return inspectLocalRepository(candidatePath);
          },
        });
        const refreshPromise = delayedService.refresh(created.id);
        await started;
        service.remove(created.id, created.configVersion);
        releaseInspection();
        await assert.rejects(
          () => refreshPromise,
          (error: unknown) => error instanceof Error && "code" in error && error.code === "project_removed_during_refresh",
        );
        store.close();
        store = new WorkbenchStore(db);
        assert.equal(new ProjectService(store).list().length, 0);
      } finally { store.close(); }
    });
  });

  it("rejects Git root drift while retaining the original registry record", async () => {
    await withTempDir(async (root) => {
      const outer = path.join(root, "outer");
      await mkdir(outer);
      const repo = await createRepo(path.join(outer, "child"));
      const store = new WorkbenchStore(path.join(root, "workbench.sqlite"));
      try {
        const service = new ProjectService(store);
        const created = await service.create({ path: repo });
        await rm(path.join(repo, ".git"), { recursive: true, force: true });
        git(outer, "init", "-b", "main");
        git(outer, "config", "user.email", "outer@example.invalid");
        git(outer, "config", "user.name", "Outer Test");
        git(outer, "add", "child");
        git(outer, "commit", "-m", "outer repository");
        await assert.rejects(
          () => service.refresh(created.id),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "repository_identity_mismatch",
        );
        assert.equal(service.get(created.id).git.rootPath, created.git.rootPath);
        assert.equal(service.get(created.id).git.headSha, created.git.headSha);
      } finally { store.close(); }
    });
  });

  it("persists repository entity identity across branches/worktrees and rejects same-path repository replacement", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const store = new WorkbenchStore(path.join(root, "workbench.sqlite"));
      try {
        const service = new ProjectService(store);
        const created = await service.create({ path: repo, name: "Stable identity", commands: { test: "npm run test" } });
        const identity = Reflect.get(created, "repositoryIdentity");
        assert.equal(typeof identity, "object", "new records must persist local repository identity");
        assert.ok(identity !== null);

        git(repo, "checkout", "-b", "identity-branch");
        git(repo, "remote", "add", "origin", "https://example.invalid/repo.git");
        const switched = await service.refresh(created.id);
        assert.equal(switched.git.branch, "identity-branch");
        assert.deepEqual(Reflect.get(switched, "repositoryIdentity"), identity);
        assert.equal(switched.name, "Stable identity");
        assert.equal(switched.commands.test, "npm run test");

        const empty = path.join(root, "empty-repo");
        await mkdir(empty);
        git(empty, "init", "-b", "main");
        const emptyRecord = await service.create({ path: empty });
        const emptyRefreshed = await service.refresh(emptyRecord.id);
        assert.equal(emptyRefreshed.git.emptyRepository, true);
        assert.equal(emptyRefreshed.configVersion, 2);

        const mainRepo = await createRepo(path.join(root, "worktree-main"));
        const linked = path.join(root, "worktree-linked");
        git(mainRepo, "worktree", "add", "-b", "linked-branch", linked);
        const linkedRecord = await service.create({ path: linked, name: "Linked worktree" });
        git(linked, "checkout", "-b", "linked-branch-2");
        const linkedRefreshed = await service.refresh(linkedRecord.id);
        assert.equal(linkedRefreshed.git.branch, "linked-branch-2");
        assert.equal(linkedRefreshed.git.rootPath, await realpath(linked));
        assert.equal(linkedRefreshed.name, "Linked worktree");

        const original = service.get(created.id);
        const replacement = await createRepo(path.join(root, "replacement-staging"), {
          name: "replacement", scripts: { test: "node replacement.js" },
        });
        await rm(repo, { recursive: true, force: true });
        await rename(replacement, repo);
        git(repo, "checkout", "-b", "replacement-branch");
        await assert.rejects(
          () => service.refresh(created.id),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "repository_identity_mismatch",
        );
        const preserved = service.get(created.id);
        assert.equal(preserved.git.branch, original.git.branch);
        assert.equal(preserved.git.headSha, original.git.headSha);
        assert.equal(preserved.name, "Stable identity");
        assert.equal(preserved.commands.test, "npm run test");
        assert.deepEqual(Reflect.get(preserved, "repositoryIdentity"), Reflect.get(original, "repositoryIdentity"));

        const sameRoot = await createRepo(path.join(root, "same-root"));
        const sameRootRecord = await service.create({ path: sameRoot, name: "Keep root, replace Git metadata" });
        const metadataReplacement = await createRepo(path.join(root, "metadata-replacement"));
        await rm(path.join(sameRoot, ".git"), { recursive: true, force: true });
        await rename(path.join(metadataReplacement, ".git"), path.join(sameRoot, ".git"));
        await assert.rejects(
          () => service.refresh(sameRootRecord.id),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "repository_identity_mismatch",
        );
        assert.equal(service.get(sameRootRecord.id).git.headSha, sameRootRecord.git.headSha);
        assert.equal(service.get(sameRootRecord.id).configVersion, 1);
      } finally { store.close(); }
    });
  });

  it("blocks refresh for legacy records without repository identity instead of adopting a new repository", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const db = path.join(root, "workbench.sqlite");
      let store = new WorkbenchStore(db);
      try {
        const service = new ProjectService(store);
        const created = await service.create({ path: repo, name: "Legacy identityless" });
        store.close();
        const rawDb = new DatabaseSync(db);
        const row = rawDb.prepare("SELECT payload_json FROM workbench_projects WHERE id=?").get(created.id) as { payload_json: string };
        const payload: Record<string, unknown> = JSON.parse(row.payload_json);
        delete payload["repositoryIdentity"];
        rawDb.prepare("UPDATE workbench_projects SET payload_json=? WHERE id=?").run(JSON.stringify(payload), created.id);
        rawDb.close();

        const replacement = await createRepo(path.join(root, "replacement"));
        await rm(repo, { recursive: true, force: true });
        await rename(replacement, repo);
        store = new WorkbenchStore(db);
        const reopened = new ProjectService(store);
        await assert.rejects(
          () => reopened.refresh(created.id),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "repository_identity_unverified",
        );
        const preserved = reopened.get(created.id);
        assert.equal(preserved.name, "Legacy identityless");
        assert.equal(preserved.configVersion, 1);
        assert.equal(Reflect.get(preserved, "repositoryIdentity"), null);
      } finally { store.close(); }
    });
  });

  it("normalizes repository path rules before rejecting absolute, UNC, drive, traversal, whitespace and control input", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const store = new WorkbenchStore(path.join(root, "workbench.sqlite"));
      try {
        const service = new ProjectService(store);
        const created = await service.create({
          path: repo,
          allowedPaths: ["src/**", "tests\\unit\\*.ts", "src/my file.ts"],
          forbiddenPaths: ["vendor\\**"],
        });
        assert.deepEqual(created.allowedPaths, ["src/**", "tests/unit/*.ts", "src/my file.ts"]);
        assert.deepEqual(created.forbiddenPaths, ["vendor/**"]);
        const invalidPaths = [
          "/etc/passwd", "\\etc\\passwd", "\\\\server\\share\\file", "//server/share/file",
          "C:\\secret", "C:/secret", "C:secret", "../secret", "src\\..\\secret", "src/../secret",
          "   ", " src/**", "src/** ", "src/\0secret", "src/\tsecret", "src/\u007fsecret",
        ];
        for (const candidate of invalidPaths) {
          assert.throws(
            () => service.update(created.id, { allowedPaths: [candidate] }),
            (error: unknown) => error instanceof Error && "code" in error && error.code === "validation_error",
            `must reject normalized path ${JSON.stringify(candidate)}`,
          );
        }
        assert.deepEqual(service.get(created.id).allowedPaths, ["src/**", "tests/unit/*.ts", "src/my file.ts"]);
      } finally { store.close(); }
    });
  });

  it("classifies symbolic-ref exit 128 and noisy failures as Git inspection failures instead of detached HEAD", async () => {
    await withTempDir(async (root) => {
      const repo = await realpath(await createRepo(path.join(root, "repo")));
      const sha = git(repo, "rev-parse", "HEAD");
      const makeRunner = (branchResult: Awaited<ReturnType<GitCommandRunner>>): GitCommandRunner => async (_cwd, args) => {
        if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
          return { ok: true, stdout: `${repo}\n`, stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "rev-parse" && args.includes("--absolute-git-dir")) {
          return { ok: true, stdout: `${path.join(repo, ".git")}\n`, stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "rev-parse" && args.includes("--git-common-dir")) {
          return { ok: true, stdout: ".git\n", stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        if (args[0] === "symbolic-ref") return branchResult;
        if (args[0] === "rev-parse") {
          return { ok: true, stdout: `${sha}\n`, stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
        }
        return { ok: true, stdout: "", stderr: "", code: 0, timedOut: false, outputTruncated: false, exitConfirmed: true };
      };
      for (const branchResult of [
        { ok: false, stdout: "", stderr: "fatal: bad reference", code: 128, timedOut: false, outputTruncated: false, exitConfirmed: true },
        { ok: false, stdout: "", stderr: "fatal: corrupt", code: 1, timedOut: false, outputTruncated: false, exitConfirmed: true },
      ] as const) {
        await assert.rejects(
          () => inspectLocalRepository(repo, { gitRunner: makeRunner(branchResult) }),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "git_inspection_failed",
        );
      }
    });
  });

  it("rejects static symlinks that escape the built web directory", async () => {
    await withTempDir(async (root) => {
      const dist = path.join(root, "dist");
      await mkdir(dist);
      await writeFile(path.join(dist, "index.html"), "<!doctype html><div id=app></div>");
      const outside = path.join(root, "outside-secret.txt");
      await writeFile(outside, "OUTSIDE_STATIC_SECRET");
      await symlink(outside, path.join(dist, "leak.txt"));
      await writeFile(path.join(dist, "large.txt"), Buffer.alloc(5 * 1024 * 1024 + 1, 0x61));
      await mkdir(path.join(dist, "assets"));
      const server = await startWorkbenchServer({ port: 0, dbPath: path.join(root, "workbench.sqlite"), webDistDir: dist, quiet: true });
      try {
        const home = await fetch(`${server.url}/`);
        assert.equal(home.status, 200);
        await home.text();
        const leak = await fetch(`${server.url}/leak.txt`);
        assert.notEqual(leak.status, 200);
        assert.equal((await leak.text()).includes("OUTSIDE_STATIC_SECRET"), false);
        const oversized = await fetch(`${server.url}/large.txt`);
        assert.equal(oversized.status, 413);
        const oversizedBody: unknown = await oversized.json();
        const oversizedError = typeof oversizedBody === "object" && oversizedBody !== null && "error" in oversizedBody ? Reflect.get(oversizedBody, "error") : null;
        assert.equal(typeof oversizedError === "object" && oversizedError !== null ? Reflect.get(oversizedError, "code") : null, "static_file_too_large");
        const directory = await fetch(`${server.url}/assets`);
        assert.equal(directory.status, 403);
      } finally { await server.close(); }
    });
  });

  it("enforces partial command patches and config-version checks through the HTTP API and SQLite restart", async () => {
    await withTempDir(async (root) => {
      const repo = await createRepo(path.join(root, "repo"));
      const db = path.join(root, "workbench.sqlite");
      let server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
      let cookie = "";
      try {
        const establishSession = async (): Promise<string> => {
          const page = await fetch(`${server.url}/`);
          const header = page.headers.getSetCookie()[0];
          assert.ok(header !== undefined);
          await page.text();
          return header.split(";", 1)[0] ?? "";
        };
        cookie = await establishSession();
        const headers = (): Record<string, string> => ({ Cookie: cookie, Origin: server.url, "Content-Type": "application/json" });
        const inspectedResponse = await fetch(`${server.url}/api/projects/inspect`, { method: "POST", headers: headers(), body: JSON.stringify({ path: repo }) });
        assert.equal(inspectedResponse.status, 200);
        const inspectedBody: unknown = await inspectedResponse.json();
        const inspection = typeof inspectedBody === "object" && inspectedBody !== null && "inspection" in inspectedBody ? Reflect.get(inspectedBody, "inspection") : null;
        assert.ok(inspection !== null && typeof inspection === "object");
        const createdResponse = await fetch(`${server.url}/api/projects`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
            path: repo,
            expectedPath: Reflect.get(inspection, "path"),
            expectedGitRoot: Reflect.get(Reflect.get(inspection, "git"), "rootPath"),
            name: "API versioned project",
            commands: { typecheck: "npm run typecheck", test: "npm run test", build: "npm run build" },
          }),
        });
        assert.equal(createdResponse.status, 201);
        const createdBody: unknown = await createdResponse.json();
        const project = typeof createdBody === "object" && createdBody !== null && "project" in createdBody ? Reflect.get(createdBody, "project") : null;
        assert.ok(project !== null && typeof project === "object");
        const id = String(Reflect.get(project, "id"));

        const patchedResponse = await fetch(`${server.url}/api/projects/${id}`, {
          method: "PATCH",
          headers: headers(),
          body: JSON.stringify({ expectedConfigVersion: 1, commands: { test: null } }),
        });
        assert.equal(patchedResponse.status, 200);
        const patchedBody: unknown = await patchedResponse.json();
        const patched = typeof patchedBody === "object" && patchedBody !== null && "project" in patchedBody ? Reflect.get(patchedBody, "project") : null;
        assert.ok(patched !== null && typeof patched === "object");
        assert.equal(Reflect.get(patched, "configVersion"), 2);
        assert.deepEqual(Reflect.get(patched, "commands"), { typecheck: "npm run typecheck", test: null, build: "npm run build" });

        const stalePatch = await fetch(`${server.url}/api/projects/${id}`, {
          method: "PATCH",
          headers: headers(),
          body: JSON.stringify({ expectedConfigVersion: 1, name: "Must not overwrite" }),
        });
        assert.equal(stalePatch.status, 409);
        const conflictBody: unknown = await stalePatch.json();
        const conflictError = typeof conflictBody === "object" && conflictBody !== null && "error" in conflictBody ? Reflect.get(conflictBody, "error") : null;
        assert.equal(typeof conflictError === "object" && conflictError !== null ? Reflect.get(conflictError, "code") : null, "config_version_conflict");

        await server.close();
        server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
        cookie = await establishSession();
        const reopenedResponse = await fetch(`${server.url}/api/projects/${id}`, { headers: { Cookie: cookie } });
        assert.equal(reopenedResponse.status, 200);
        const reopenedBody: unknown = await reopenedResponse.json();
        const reopened = typeof reopenedBody === "object" && reopenedBody !== null && "project" in reopenedBody ? Reflect.get(reopenedBody, "project") : null;
        assert.ok(reopened !== null && typeof reopened === "object");
        assert.equal(Reflect.get(reopened, "name"), "API versioned project");
        assert.equal(Reflect.get(reopened, "configVersion"), 2);

        const staleDelete = await fetch(`${server.url}/api/projects/${id}?expectedConfigVersion=1`, { method: "DELETE", headers: headers() });
        assert.equal(staleDelete.status, 409);
        const removed = await fetch(`${server.url}/api/projects/${id}?expectedConfigVersion=2`, { method: "DELETE", headers: headers() });
        assert.equal(removed.status, 200);
        assert.equal(existsSync(path.join(repo, "package.json")), true);

        await server.close();
        server = await startWorkbenchServer({ port: 0, dbPath: db, webDistDir: path.join(REPO_ROOT, "web", "dist"), quiet: true });
        cookie = await establishSession();
        const listedResponse = await fetch(`${server.url}/api/projects`, { headers: { Cookie: cookie } });
        assert.equal(listedResponse.status, 200);
        const listed: unknown = await listedResponse.json();
        const projects = typeof listed === "object" && listed !== null ? Reflect.get(listed, "projects") : null;
        assert.ok(Array.isArray(projects));
        assert.equal(projects.length, 0);
      } finally { await server.close().catch(() => {}); }
    });
  });

  it("validates raw Host and Origin before the Vite dev proxy forwards requests", async () => {
    await withTempDir(async (root) => {
      assert.equal(validateWorkbenchProxyRequest({ host: "evil.example:5173", origin: "http://127.0.0.1:5173" }).ok, false);
      assert.equal(validateWorkbenchProxyRequest({ host: "127.0.0.1:5173", origin: "http://evil.example" }).ok, false);
      assert.equal(validateWorkbenchProxyRequest({ host: "127.0.0.1:5173", origin: "http://localhost:5173" }).ok, false);
      assert.equal(validateWorkbenchProxyRequest({ host: "localhost:5173", origin: "http://127.0.0.1:5173" }).ok, false);
      assert.equal(validateWorkbenchProxyRequest({ host: "localhost:5173", origin: "http://localhost:5173" }).ok, true);
      assert.throws(() => resolveWorkbenchApiTarget("https://example.com"));
      const received: { readonly host: string | undefined; readonly origin: string | undefined; readonly url: string | undefined }[] = [];
      const backend = http.createServer((req, res) => {
        received.push({ host: req.headers.host, origin: req.headers.origin, url: req.url });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve, reject) => { backend.once("error", reject); backend.listen(0, "127.0.0.1", resolve); });
      const backendAddress = backend.address();
      assert.ok(backendAddress !== null && typeof backendAddress !== "string");
      const apiTarget = `http://127.0.0.1:${String(backendAddress.port)}`;
      const previousTarget = process.env["SOLOFORGE_WORKBENCH_API_TARGET"];
      process.env["SOLOFORGE_WORKBENCH_API_TARGET"] = apiTarget;
      let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
      try {
        const webRoot = path.join(REPO_ROOT, "web");
        const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, path.join(webRoot, "vite.config.ts"), webRoot, "silent");
        assert.ok(loaded !== null);
        assert.equal(typeof loaded.config, "object");
        const config = loaded.config;
        const proxy = config.server?.proxy;
        assert.ok(proxy !== undefined);

        const probe = http.createServer();
        await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
        const probeAddress = probe.address();
        assert.ok(probeAddress !== null && typeof probeAddress !== "string");
        const vitePort = probeAddress.port;
        await new Promise<void>((resolve) => { probe.close(() => resolve()); });

        vite = await createViteServer({
          configFile: false,
          root: webRoot,
          cacheDir: path.join(root, "vite-cache"),
          logLevel: "silent",
          server: { host: "127.0.0.1", port: vitePort, strictPort: true, proxy },
        });
        await vite.listen();

        const rawRequest = (headers: Record<string, string>): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
          const req = http.request({ hostname: "127.0.0.1", port: vitePort, path: "/api/proxy-probe", method: "GET", headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          });
          req.on("error", reject);
          req.end();
        });
        const goodHost = "127.0.0.1:5173";
        const goodOrigin = "http://127.0.0.1:5173";
        const accepted = await rawRequest({ Host: goodHost, Origin: goodOrigin, "Sec-Fetch-Site": "same-origin" });
        assert.equal(accepted.status, 200);
        assert.equal(received.length, 1);
        assert.equal(received[0]?.origin, apiTarget, "trusted rewrite must occur only after original Origin validation");

        const acceptedLocalhost = await rawRequest({ Host: "localhost:5173", Origin: "http://localhost:5173", "Sec-Fetch-Site": "same-origin" });
        assert.equal(acceptedLocalhost.status, 200);
        assert.equal(received.length, 2);
        assert.equal(received[1]?.origin, apiTarget);

        const rejectedCases = [
          { headers: { Host: "evil.example:5173", Origin: goodOrigin }, code: "invalid_host" },
          { headers: { Host: goodHost, Origin: "http://evil.example" }, code: "invalid_origin" },
          { headers: { Host: goodHost, Origin: "http://127.0.0.1:9999" }, code: "invalid_origin" },
          { headers: { Host: goodHost, Origin: "http://localhost:5173" }, code: "invalid_origin" },
          { headers: { Host: "localhost:5173", Origin: goodOrigin }, code: "invalid_origin" },
          { headers: { Host: goodHost, Origin: goodOrigin, "Sec-Fetch-Site": "cross-site" }, code: "invalid_fetch_site" },
        ] as const;
        for (const item of rejectedCases) {
          const response = await rawRequest({ ...item.headers });
          assert.equal(response.status, 403);
          // Vite 7's own host allowlist may reject an invalid Host before bypass runs;
          // either layer must stop the request before it reaches the backend.
          if (item.code === "invalid_host") continue;
          const parsed: unknown = JSON.parse(response.body);
          const errorDetail = typeof parsed === "object" && parsed !== null && "error" in parsed ? Reflect.get(parsed, "error") : null;
          const errorCode = typeof errorDetail === "object" && errorDetail !== null ? Reflect.get(errorDetail, "code") : null;
          assert.equal(errorCode, item.code);
        }
        assert.equal(received.length, 2, "rejected requests must never be forwarded to the API");
      } finally {
        if (vite !== undefined) await vite.close();
        await new Promise<void>((resolve) => { backend.close(() => resolve()); });
        if (previousTarget === undefined) delete process.env["SOLOFORGE_WORKBENCH_API_TARGET"];
        else process.env["SOLOFORGE_WORKBENCH_API_TARGET"] = previousTarget;
      }
    });
  });
});

