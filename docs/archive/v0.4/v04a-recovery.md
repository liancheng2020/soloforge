# V04-A 后台续跑与服务重启恢复说明

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

V04-A 在现有 SQLite 状态机（`SqliteStateStore`）、`V02COrchestrator`、`src/orchestration/` 与 `WorkbenchTaskService` 上完善后台续跑与服务重启恢复能力，不另建独立调度系统，且保持离线与安全边界（禁止真实模型、目标仓库脚本、飞书通知与远端写入，`realDeliveryAuthorized` 固定为 `false`）。

## 1. 关页续跑与只读隔离

- 已受理任务通过 `WorkbenchTaskService.scheduleExecution()` 在本地回环服务进程内异步执行，与 HTTP 请求连接及浏览器会话生命周期解耦。
- 关闭浏览器标签页、断开 HTTP 连接或刷新页面不会取消正在运行的任务；`sendJson` 在响应流已断开时安全退出，不影响后台执行。
- 重新打开工作台（`/` 或 `/?task=<taskId>`）后，前端从 SQLite 恢复任务详情并自动追踪在途进度。列表与详情的 `inFlight` 同时考虑当前实例的执行和其他实例仍持有的本任务有效写租约。终审提交后、报告登记前仍跟踪进度，报告登记并释放租约后自动刷新。取消与幂等控制仍区分本地执行和其他实例。
- 刷新页面及只读查询（`GET /api/tasks`、`GET /api/tasks/:id`、`GET /api/tasks/:id/review`、`GET /api/tasks/:id/recovery`、`GET /api/tasks/:id/candidates/:cid/diff`、`GET /api/tasks/:id/evidences/:eid`）绝不自动触发执行或修改持久化状态。

## 2. 服务启动核查（重启核查）

`startWorkbenchServer()` 在监听端口前自动调用 `WorkbenchTaskService.reconcileOnStartup()`，逐条扫描持久化任务并隔离单条损坏：

1. **单条损坏隔离**：通过 `SqliteStateStore.listAllWorkbenchRows()` 逐行解析任务记录，单行 JSON/字段损坏仅被隔离为只读异常条目（`corrupt_row` / `task_data_invalid`），不影响服务启动和其他健康任务。
2. **活跃写入者保护**：若工作区租约 `status = 'active'` 且 `holderPid` 或 `childPid` 仍存活，启动核查保持原状态与原租约不变，标记 `blocked_active_writer`，禁止接管或启动第二个写入者。
3. **失联租约、未确认退出与未封存尝试**：
   - 持有进程已退出且无法证明尝试已完整提交时，残留租约被标记为 `blocked_unconfirmed_exit` 并追加 `lease_blocked` 事件。
   - 持有进程已退出的残留 `running` 尝试被收敛为 `unknown_outcome`（`leaseStatus = 'unconfirmed_exit'`、`exitConfirmed = false`），对应节点转入 `needs_inspection`。
   - `status = 'completed'` 但 `artifactSealed = false` 或 `exitConfirmed !== true` 的尝试触发 `unsealed_attempt_artifact` 阻断。
   - 任务转入 `needs_inspection` 并追加 `task_status_changed` 与 `recovery_blocked` 事件，保留原有尝试、日志与磁盘证据现场。
4. **冻结配置、剩余预算与封存证据核查**：
   - 核对 `v03b1` 冻结绑定、`executionProfileDigest`（兼容无摘要的旧版默认 `normal` 历史任务）、角色配置快照哈希及证据目录边界。
   - 核对 `v02c_task_policies` 预算策略存在性、上限合法性及与冻结 `configSnapshot.v02c.limits` 的一致性，并逐笔核对尝试、角色、轮次、计量单位、重试与执行时间。账本异常时不显示剩余额度，也不再派发。
   - 对照需求创建、升级和冻结事件，复核原文、验收条件及设计来源。逐一核对当前节点、尝试序号、启动与结束事件、令牌和封存结果。已完成的设计回退为就绪、已提交的断言失败验证丢失封存等矛盾均阻断派发。允许符合条件的只读验证重试及新一轮返工。
   - 先按当前需求的已完成节点、尝试和完成事件核对必需证据集合。缺失或置无效均阻断恢复，已被新需求取代的节点不参与本轮核查。
   - 通过 `checkEvidenceDiskIntegrity()` 逐一核对有效证据文件的存在性、符号链接拒绝、`realpath` 目录边界和 SHA-256 摘要；任一异常转入 `needs_inspection`。
5. **无副作用幂等**：健康可恢复任务、等待中任务、已取消任务与已通过终态任务在启动核查时保持原状，不自动续跑，也不追加冗余事件。

## 3. 安全续跑与单写入者边界

- **显式恢复入口**：重启后的可恢复任务仍由用户通过工作台“安全恢复执行”或 `POST /api/tasks/:taskId/resume` 显式触发。
- **执行权核验**。新尝试在启动事件中绑定工作区令牌摘要。派发及结算在事务内核对持有进程、工作区与尝试的关联、令牌和有效期。令牌换代、持有者变化、期限非法或失效时，旧执行者不得提交候选、登记报告、改写任务失败状态或清理新租约。旧版残留活跃租约缺少可核对的绑定时保留现场待核查。
- **阶段交接**。运行中的任务跨阶段持有同一租约。服务重启后，只有原持有进程已退出、租约所指尝试与提交事件匹配、退出和封存均可确认、证据与账本完整，才在事务内按原令牌释放租约并记录 `lease_released`。旧执行器不得覆盖新报告或递归清理共享工作区。
- **终审后补报告**。工作台任务在终审提交后、汇总报告登记前中断时，重启重新核对当前候选授权和完成事件。用户点击安全恢复后仅补存汇总报告，证据登记与报告关联在同一事务中完成。期间不重跑角色、不重复扣额，报告未补齐前禁止交付。已登记报告丢失或证据矛盾时转入待核查。
- **并发恢复防护**：同实例并发调用（含 `isolated_project_practice` 异步仓库校验后复检）幂等返回 `alreadyRunning: true`；跨实例并发通过 SQLite `BEGIN IMMEDIATE` 事务与单写入者租约互斥，仅允许一个调用方启动，其余返回 `409 recovery_active_writer`。
- **迟到/重复事件与终态不可复活**：`assertCommitContext` 校验任务状态、节点/尝试活跃状态、`leaseStatus = 'active'`、`leaseToken`、租约过期时间及需求版本/轮次；`submitAttemptCompletion` 对重复 `eventId` 去重、对旧租约/旧版本/已取消/终态拒绝执行。`cancelled`、`ready_for_delivery`、`completed`、`blocked`、`failed` 不可复活。

## 4. 等待裁决保留与过期拒绝

- 进入 `waiting_decision` 时释放内存执行槽（`inFlight` 移除），同时将 `workspace_leases` 保持为 `status = 'waiting_decision'` 以保留仓库占用，期间不轮询模型。
- 服务强制中断并重启后，沿用原待办 `decisionId`、需求版本、选项与截止时间 `expiresAt`；隔离项目按 Git 公共目录的设备、inode 和创建时间识别同仓任务。允许多个只读待办，较早创建的未结束任务优先保留写入权，后续任务在恢复及开发派发时复核占用。取消或结束后释放，其他仓库不受影响。
- 待办必须匹配当前需求、原裁决事件及本任务的等待租约。裁决请求事件记录原选项、代价、需求变更、建议、证据引用、版本、创建时间及截止时间的摘要。启动及提交时复核已生效的请求，拒绝未生效事件、内容漂移和成对后移的期限。旧待办缺少可核验摘要时保留可读记录并转入待核查，不自动补签。正常到期仍按过期处理。
- 超过截止时间的待办在重启核查或提交时标记为 `expired`（追加一次 `decision_expired`），提交返回 `409 decision_expired`，绝不自动批准；工作台详情页同步展示已过期告警并撤下提交按钮。

## 5. 回归验证入口

- `test/v04aServerWorker.ts`：用于真实子进程启动 `startWorkbenchServer` 并在执行中（`mid_stage`）或完成事务提交后、后继启动前（`after_commit`）触发 `SIGKILL`。
- `test/orchestration/v04aBackgroundRecovery.test.ts`：覆盖执行中、阶段交接、终审提交后和等待裁决四类真实 `SIGKILL` 重启场景、两种离线模式（`offline_mock_fixture` 与 `isolated_project_practice`）、历史任务兼容、单行损坏/证据篡改/符号链接/未封存尝试/预算漂移隔离、活跃写入者保护、并发恢复、迟到与重复事件、关页与断连续跑，以及 1440×980 / 390×844 真实 Chrome 验收。
