import { RoleConfigService, type ProjectConfigurationContext } from "../src/config/roleConfigService.js";
import { RoleConfigStore } from "../src/config/roleConfigStore.js";
import { SqliteStateStore } from "../src/storage/stateStore.js";
import { ProjectService, WorkbenchStore } from "../src/workbench/server.js";
import { WorkbenchTaskService } from "../src/workbench/taskService.js";

async function main(): Promise<void> {
  const [dbPath, evidenceBaseDir, bodyJson, idempotencyKey, mode] = process.argv.slice(2);
  if (dbPath === undefined || evidenceBaseDir === undefined || bodyJson === undefined || idempotencyKey === undefined) {
    throw new Error("Usage: v03b1CrashWorker <db> <evidence> <bodyJson> <key> [crash]");
  }
  const projectStore = new WorkbenchStore(dbPath);
  const projectService = new ProjectService(projectStore);
  const roleStore = new RoleConfigStore(dbPath);
  const roleConfigService = new RoleConfigService(roleStore, {
    getProject: (id): ProjectConfigurationContext | null => {
      const project = projectStore.get(id);
      return project === null ? null : { id: project.id, name: project.name, hardLimits: project.hardLimits };
    },
    listProjects: () => projectStore.list().map((project) => ({ id: project.id, name: project.name })),
  });
  const stateStore = new SqliteStateStore({ dbPath });
  const service = new WorkbenchTaskService({
    store: projectStore,
    roleConfigService,
    stateStore,
    stateDbPath: dbPath,
    evidenceBaseDir,
    inspectProject: (projectPath) => projectService.inspect(projectPath),
    ...(mode === "crash"
      ? { testHooks: { afterSnapshotInserted: () => { process.kill(process.pid, "SIGKILL"); } } }
      : {}),
  });
  try {
    const result = await service.create(JSON.parse(bodyJson) as unknown, idempotencyKey);
    process.stdout.write(`${JSON.stringify({ created: result.created, taskId: result.task.taskId })}\n`);
  } finally {
    await service.close();
    stateStore.close();
    roleStore.close();
    projectStore.close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
