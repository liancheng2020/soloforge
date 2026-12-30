import { GitDeliverer, GitDeliveryError } from "../src/delivery/index.js";
import { RoleConfigService, type ProjectConfigurationContext } from "../src/config/roleConfigService.js";
import { RoleConfigStore } from "../src/config/roleConfigStore.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore } from "../src/workbench/server.js";
import { WorkbenchReviewService } from "../src/workbench/reviewService.js";
import { WorkbenchTaskService } from "../src/workbench/taskService.js";
import type { DeliveryExecuteRequest, DeliveryRetryPushRequest } from "../shared/contracts/delivery.js";

interface ExecuteWorkerPayload {
  readonly action: "execute";
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly allowedBareRemoteRoot: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly request: DeliveryExecuteRequest;
  readonly delayBeforeCommitMs?: number;
  readonly killSelfAt?: "afterIntentPersisted" | "afterCommitPersisted" | "beforePush" | "afterPushSucceededBeforePersist";
}

interface RetryWorkerPayload {
  readonly action: "retry_push";
  readonly dbPath: string;
  readonly evidenceBaseDir: string;
  readonly allowedBareRemoteRoot: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly request: DeliveryRetryPushRequest;
  readonly delayBeforePushMs?: number;
  readonly killSelfAt?: "beforePush" | "afterPushSucceededBeforePersist";
}

type WorkerPayload = ExecuteWorkerPayload | RetryWorkerPayload;

async function main(): Promise<void> {
  const raw = process.argv[2];
  if (!raw) {
    throw new Error("Missing worker JSON payload");
  }
  const payload = JSON.parse(raw) as WorkerPayload;
  const store = new WorkbenchStore(payload.dbPath);
  const projectService = new ProjectService(store);
  const roleStore = new RoleConfigStore(payload.dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const item = store.get(id);
      return item === null ? null : { id: item.id, name: item.name, hardLimits: item.hardLimits };
    },
    listProjects: () => store.list().map((item) => ({ id: item.id, name: item.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath: payload.dbPath });
  const taskService = new WorkbenchTaskService({
    store,
    roleConfigService,
    stateStore,
    stateDbPath: payload.dbPath,
    evidenceBaseDir: payload.evidenceBaseDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
  });
  const reviewService = new WorkbenchReviewService({ stateStore, taskService });
  const deliverer = new GitDeliverer({
    stateStore,
    evidenceBaseDir: payload.evidenceBaseDir,
    getProject: (id) => {
      const proj = store.get(id);
      return proj === null ? null : { id: proj.id, name: proj.name, rootPath: proj.git.rootPath };
    },
    getReviewBundle: (taskId) => reviewService.getReview(taskId),
    policy: {
      mode: "local_bare_test_remote",
      allowedBareRemoteRoot: payload.allowedBareRemoteRoot,
      testHooks: {
        ...(payload.action === "execute" && (payload.delayBeforeCommitMs || payload.killSelfAt === "afterIntentPersisted")
          ? {
              afterIntentPersisted: async () => {
                if (payload.killSelfAt === "afterIntentPersisted") {
                  process.exit(137);
                }
                if (payload.delayBeforeCommitMs) {
                  await new Promise((r) => setTimeout(r, payload.delayBeforeCommitMs));
                }
              },
            }
          : {}),
        ...(payload.action === "execute" && payload.killSelfAt === "afterCommitPersisted"
          ? {
              afterCommitPersisted: () => {
                process.exit(137);
              },
            }
          : {}),
        ...((payload.action === "retry_push" && payload.delayBeforePushMs) || payload.killSelfAt === "beforePush"
          ? {
              beforePush: async () => {
                if (payload.killSelfAt === "beforePush") {
                  process.exit(137);
                }
                if (payload.action === "retry_push" && payload.delayBeforePushMs) {
                  await new Promise((r) => setTimeout(r, payload.delayBeforePushMs));
                }
              },
            }
          : {}),
        ...(payload.killSelfAt === "afterPushSucceededBeforePersist"
          ? {
              afterPushSucceededBeforePersist: () => {
                process.exit(137);
              },
            }
          : {}),
      },
    },
  });

  try {
    const res =
      payload.action === "execute"
        ? await deliverer.execute(payload.taskId, payload.idempotencyKey, payload.request)
        : await deliverer.retryPush(payload.taskId, payload.idempotencyKey, payload.request);
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        idempotentReplay: res.idempotentReplay,
        deliveryId: res.delivery.deliveryId,
        status: res.delivery.status,
        commitSha: res.delivery.commitSha,
      })}\n`,
    );
  } catch (error: unknown) {
    if (error instanceof GitDeliveryError) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          status: error.status,
          code: error.code,
          message: error.message,
        })}\n`,
      );
    } else {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          status: 500,
          code: "unexpected_error",
          message: error instanceof Error ? error.message : String(error),
        })}\n`,
      );
    }
  } finally {
    await taskService.close();
    stateStore.close();
    roleStore.close();
    store.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});
