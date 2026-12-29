import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { V02C_LIMIT_DEFAULTS } from "../../src/orchestration/fourRole/types.js";
import type {
  StartupReconciliationReport, WorkbenchOfflineTaskExecutionMode,
} from "../../src/workbench/taskService.js";
import { jsonRequest, record } from "./http.js";

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const WORKER_SCRIPT = path.join(TEST_DIR, "v04aServerWorker.js");

export interface WorkerInfo {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
  readonly port: number;
  readonly startupReconciliation: StartupReconciliationReport;
  readonly exitPromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

export async function spawnWorkbenchWorker(params: {
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly crashMode?: "none" | "mid_stage" | "after_commit" | "before_decision_commit";
  readonly targetStage?: string;
}): Promise<WorkerInfo> {
  const args = [
    WORKER_SCRIPT,
    params.dbPath,
    params.evidenceBaseDir,
    WEB_DIST_DIR,
    params.crashMode ?? "none",
    params.targetStage ?? "",
  ];
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });
  const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const readyPayload = await new Promise<{
    readonly ready: true;
    readonly pid: number;
    readonly url: string;
    readonly port: number;
    readonly startupReconciliation: StartupReconciliationReport;
  }>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Worker timed out starting. stderr=${stderrBuf}`));
    }, 15_000);
    timer.unref();
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        try {
          resolve(JSON.parse(buf.slice(0, nl)) as typeof readyPayload);
        } catch (err) {
          reject(err);
        }
      }
    };
    child.stdout?.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Worker exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`));
    });
  });
  return {
    child,
    pid: readyPayload.pid,
    url: readyPayload.url,
    port: readyPayload.port,
    startupReconciliation: readyPayload.startupReconciliation,
    exitPromise,
  };
}

export async function stopWorkerGracefully(worker: WorkerInfo): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  worker.child.kill("SIGTERM");
  await Promise.race([
    worker.exitPromise,
    new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
  ]);
  if (worker.child.exitCode === null && worker.child.signalCode === null) {
    worker.child.kill("SIGKILL");
    await worker.exitPromise;
  }
}

export async function fetchSessionCookieFromUrl(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`);
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie, "missing session cookie");
  return cookie;
}

export async function previewAndCreateViaHttp(params: {
  readonly baseUrl: string;
  readonly cookie: string;
  readonly projectId: string;
  readonly title: string;
  readonly requirement: string;
  readonly executionMode: WorkbenchOfflineTaskExecutionMode;
  readonly idempotencyKey: string;
}): Promise<string> {
  const headers = {
    Cookie: params.cookie,
    Origin: params.baseUrl,
    "Content-Type": "application/json",
  };
  const previewReq = {
    projectId: params.projectId,
    title: params.title,
    requirement: params.requirement,
    executionMode: params.executionMode,
    budgets: { ...V02C_LIMIT_DEFAULTS, acceptCountAndTimeLimits: true },
  };
  const previewRes = await jsonRequest(`${params.baseUrl}/api/tasks/preview`, {
    method: "POST",
    headers,
    body: JSON.stringify(previewReq),
  });
  assert.equal(previewRes.status, 200);
  const preview = record(record(previewRes.json)["preview"]);
  const project = record(preview["project"]);
  const createRes = await jsonRequest(`${params.baseUrl}/api/tasks`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": params.idempotencyKey },
    body: JSON.stringify({
      ...previewReq,
      expectedPreviewDigest: preview["previewDigest"],
      projectConfigVersion: project["configVersion"],
      projectHeadSha: project["headSha"],
      repositoryIdentity: project["repositoryIdentity"],
    }),
  });
  assert.equal(createRes.status, 201);
  return String(record(record(createRes.json)["task"])["taskId"]);
}
