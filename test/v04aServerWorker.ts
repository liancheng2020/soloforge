import { startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench/server.js";
import type { NodeType } from "../src/storage/stateTypes.js";

type CrashMode = "none" | "mid_stage" | "after_commit" | "before_decision_commit";

async function main(): Promise<void> {
  const [dbPath, evidenceBaseDir, webDistDir, rawCrashMode = "none", rawTargetStage = ""] = process.argv.slice(2);
  if (dbPath === undefined || evidenceBaseDir === undefined || webDistDir === undefined) {
    throw new Error("Usage: v04aServerWorker <dbPath> <evidenceBaseDir> <webDistDir> [none|mid_stage|after_commit|before_decision_commit] [stage]");
  }
  const crashMode: CrashMode =
    rawCrashMode === "mid_stage" || rawCrashMode === "after_commit" || rawCrashMode === "before_decision_commit"
      ? rawCrashMode
      : "none";
  const targetStage = rawTargetStage.trim() as NodeType | "";
  const matchesTarget = (nodeType: NodeType): boolean => targetStage === "" || targetStage === nodeType;

  const handle: WorkbenchServerHandle = await startWorkbenchServer({
    port: 0,
    dbPath,
    evidenceBaseDir,
    webDistDir,
    quiet: true,
    ...(crashMode === "mid_stage"
      ? {
          taskTestHooks: {
            onStageStarted: (info) => {
              if (matchesTarget(info.nodeType)) {
                process.kill(process.pid, "SIGKILL");
              }
            },
          },
        }
      : crashMode === "after_commit"
        ? {
            taskTestHooks: {
              afterStageCommitted: (info) => {
                if (matchesTarget(info.nodeType)) {
                  process.kill(process.pid, "SIGKILL");
                }
              },
            },
          }
        : crashMode === "before_decision_commit"
          ? {
              taskTestHooks: {
                beforeDecisionPauseCommit: (info) => {
                  if (matchesTarget(info.nodeType)) {
                    process.kill(process.pid, "SIGKILL");
                  }
                },
              },
            }
          : {}),
  });

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void handle.close().finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      pid: process.pid,
      url: handle.url,
      port: handle.port,
      startupReconciliation: handle.startupReconciliation,
    })}\n`,
  );
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
