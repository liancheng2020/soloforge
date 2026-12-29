import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

function directoryIdentity(dir: string) {
  const canonical = realpathSync(dir);
  const stat = lstatSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Git 目录不可用。");
  return [canonical, stat.dev.toString(), stat.ino.toString(), stat.birthtimeNs.toString()];
}

// Resolve commondir again inside receive-pack, where cwd pins the actual Git directory.
export function localBareFingerprint(gitDir: string, expectedCommon?: string): string | null {
  try {
    const root = realpathSync(gitDir);
    let common = root;
    try {
      const value = readFileSync(path.join(root, "commondir"), "utf8").trimEnd();
      if (!value) return null;
      common = realpathSync(path.resolve(root, value));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return null;
    }
    if (expectedCommon !== undefined && common !== expectedCommon) return null;
    return createHash("sha256").update(JSON.stringify([
      "local_bare_v2", directoryIdentity(root), directoryIdentity(common),
    ])).digest("hex");
  } catch {
    return null;
  }
}

// Private to the disposable sender clone. Never install hooks/config in the target.
export async function localReceiveEnv(tempRepoDir: string, fingerprint: string, ref: string, sha: string) {
  const dir = await mkdtemp(path.join(tempRepoDir, ".git", "sf-receive-"));
  const receiver = path.join(dir, "receive");
  await writeFile(receiver, [
    "#!/bin/sh",
    "set -eu",
    'cd "$1"',
    '"$SF_NODE" "$SF_CHECK" verify',
    'SF_ORIGINAL=$(git rev-parse --path-format=absolute --git-path hooks)',
    'export SF_ORIGINAL',
    'for hook in pre-receive update proc-receive push-to-checkout post-receive post-update; do',
    '  if test -x "$SF_ORIGINAL/$hook"; then ln -s "$SF_ORIGINAL/$hook" "$SF_HOOKS/$hook"; fi',
    'done',
    'exec git -c core.hooksPath="$SF_HOOKS" receive-pack .',
  ].join("\n") + "\n", { mode: 0o700 });
  await writeFile(path.join(dir, "reference-transaction"), [
    "#!/bin/sh",
    "set -eu",
    'if test "$1" = prepared; then',
    '  "$SF_NODE" "$SF_CHECK" prepared',
    '  if test -x "$SF_ORIGINAL/reference-transaction"; then',
    '    printf "%s\\n" "$SF_EXPECTED" | "$SF_ORIGINAL/reference-transaction" "$@"',
    '  fi',
    'elif test -x "$SF_ORIGINAL/reference-transaction"; then',
    '  exec "$SF_ORIGINAL/reference-transaction" "$@"',
    'fi',
  ].join("\n") + "\n", { mode: 0o700 });
  return {
    SF_NODE: process.execPath,
    SF_CHECK: fileURLToPath(new URL("./localReceiveCheck.js", import.meta.url)),
    SF_RECEIVER: receiver,
    SF_HOOKS: dir,
    SF_FINGERPRINT: fingerprint,
    SF_EXPECTED: ["0".repeat(40), sha, ref].join(" "),
  };
}
