# V03-B1 Web 任务创建与离线启动

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

V03-B1 在既有本地工作台增加“任务”页，用已登记项目和冻结的四角色配置创建一条可追踪任务，并实际交给现有 V02-C 四角色编排器执行。本轮只运行明确标识的 `offline_mock_fixture`：使用临时虚构 `deliveryFilter` 副本，不修改登记仓库，不启动 Codex/Claude CLI，不调用模型或付费 API，也不授予正式交付资格。

## 模块边界

- `src/workbench/taskService.ts`：任务预览、项目/仓库身份复验、任务摘要、配置冻结、任务创建、幂等恢复、后台离线编排调度、任务详情/额度/证据诊断。
- `src/workbench/server.ts`：在现有回环 HTTP 服务中挂载 `/api/tasks*`，复用 Host、Origin、HttpOnly 会话 Cookie、JSON 错误与脱敏；关闭时等待本进程内离线任务并释放 SQLite。
- `src/config/roleConfigService.ts` / `src/config/roleConfigStore.ts`：继续负责四角色解析、预览摘要、不可变快照和完整性校验；仅增加“任务写入失败时回收本次新建但未引用快照”的内部能力，不改变 V03-A2 接口语义。
- `src/orchestration/fourRole/runner.ts` / `src/orchestration/fourRole/orchestrator.ts` / `src/storage/stateStore.ts`：实际创建 V02-C 需求版本、初始节点和策略，推进 Design、Test Plan、Develop、Verify、Review，并持久化尝试、候选、事件、租约与证据。Web 层没有复制或模拟报告。
- `web/src/components/TaskWorkbench.vue`：任务列表、按任务 ID 查询、URL 恢复、完成轮询和错误/提示。
- `web/src/components/TaskCreatePanel.vue`：项目与任务意图、单次覆盖、预算收紧、服务端预览、过期预览处理、幂等提交与启动前确认。
- `web/src/components/TaskDetailPanel.vue`：离线模式披露、当前节点/轮次、冻结绑定、角色来源、额度账本、报告语义和证据诊断。

## 数据与复用关系

任务继续写入同一个工作台 SQLite 文件中的现有 V02-C 表：`tasks`、`requirement_versions`、`execution_nodes`、`node_dependencies`、`execution_attempts`、`candidates`、`evidences`、`events`、`workspace_leases` 与 V02-C 决策/限额表。没有新增第二套任务状态机，也没有新增任务表。

V03-B1 绑定信息保存在任务自身的 `configSnapshot.v03b1` 中：

- 任务 ID、标题、自然语言需求/摘要、补充约束；
- 固定虚构样例需求、验收项、基线摘要；
- 登记项目 ID、名称、canonical path、配置版本、分支、基线 HEAD、工作区状态、允许/禁止路径、硬性限制与 `repositoryIdentity`；
- V03-A2 快照 ID、`snapshotHash`、配置 `previewDigest` 与独立性策略；
- V02-C 限额与四角色配置中的 `maxLaunches`；
- 幂等键哈希与请求摘要；
- 离线执行授权、真实执行禁止、登记仓库不可修改与正式交付禁止的固定标记。

配置快照仍由 `workbench_config_snapshots` 保存并通过 V03-A2 的哈希、schema、敏感字段和绑定额外校验。后续编辑模板、连接或项目不会改变已创建任务读取到的冻结快照。

## 任务预览与创建

`POST /api/tasks/preview` 接收：

```json
{
  "projectId": "prj-...",
  "title": "任务标题",
  "requirement": "自然语言需求",
  "constraints": "补充约束或 null",
  "executionMode": "offline_mock_fixture",
  "budgets": {
    "maxStageMs": 900000,
    "maxTaskMs": 2700000,
    "maxReworkRounds": 2,
    "maxRoleStarts": 12,
    "maxSafeRetries": 2
  },
  "overrides": { "developer": { "requestedModel": "某模型" } }
}
```

服务端按以下顺序处理：

1. 只接受已登记 `projectId`；重新只读检查 canonical path、Git 根目录、实体身份、分支与基线 HEAD，不读取或修改登记仓库业务文件。
2. 用 `RoleConfigService.resolve()` 计算四角色生效配置与来源，展示配置合法、连接未探测、实际模型未核验和离线执行模式。
3. 拒绝 `strict_cross_model`：离线 Mock 没有可信实际模型证据，不能伪造或自动降级。合法的 `independent_session` 配置结构可以进入离线演练，但界面明确说明它不是真实会话或跨模型核验。
4. 校验预算不超过 V02-C 硬上限且阶段上限不超过累计上限；任务只能进一步收紧。
5. 返回 `previewDigest`，覆盖项目档案/当前 Git 状态、仓库身份、基线、任务输入、配置 `previewDigest`、预算和执行模式；`resolvedAt` 不参与。

`POST /api/tasks` 必须同时携带 `Idempotency-Key` 和预览返回的项目版本、HEAD、`repositoryIdentity`、`expectedPreviewDigest`。服务端在边界统一规范化任务意图：标题与需求去除首尾空白并将 CR/CRLF 转为 LF，空或纯空白约束转为 `null`；浏览器使用相同规则构造请求与持久化指纹。重新预览开始时立即清除旧预览和已勾选确认，旧异步响应不会覆盖新检查。服务端重新检查项目、重新解析配置并比较摘要。配置快照插入、任务、需求版本、初始节点、V02-C 策略和绑定元数据在同一个 `SqliteStateStore` 写事务中提交，不留孤立快照。

预览和创建前都按 canonical path 检查状态数据库、证据目录、任务证据目录与临时工作区是否和所有已登记项目重叠；比较范围包括项目 worktree、worktreeRoot、gitDir、commonDir、路径别名及符号链接，并检查任一方向的目录包含关系。任一重叠都会阻断，返回 `409 runtime_path_overlap`，不写入快照、证据或 `.soloforge`。

## v0.3.1 列表与请求边界

- 列表按 `created_at DESC, task_id DESC` 取下一页。默认 20 条，每页 1 到 50 条。将返回的 `nextCursor` 原样传给 `cursor`，为 `null` 时结束。重复参数、未知参数、无效游标和使用查询键混合分页均返回 400。
- 列表只读 SQLite 中的任务绑定、配置和进度，不执行 Git、证据重放或授权。摘要不含完整绑定、角色配置和操作权限。`result.verification=unchecked` 表示尚未核验，交付资格固定为否。切换任务、手动刷新或执行前，分别读取或复核相应的完整数据。
- 损坏的任务行仍占一个分页位置，标为 `invalid`，提供只读诊断且不暴露原始配置。无法解析的记录返回 409 和 `task_data_invalid`，不重建任务或覆盖原数据。
- 浏览器使用 30 秒请求期限，覆盖读取响应正文。区分主动取消、超时、断开、无效 JSON、响应结构异常和业务错误。创建结果不明确时保留原提交键并查询，核对任务 ID、完整提交键摘要、需求与冻结配置后才清理草稿。不会自动重发写请求。
- 预览缺少预算明细时不进入确认步骤。取消响应中的任务状态、确认标记和活动进程信息必须一致，无法确认时提示刷新核实。

## 幂等、并发与重启

v0.3.1 起，创建表单按规范化意图在当前标签页保留未确认的提交键。其他标签页恢复任务并清理共享草稿后，原表单仍先查原键。返回的任务标识、状态版本或必要详情缺失时，保留原键并显示结果未知。原表单确认成功后才释放该键，允许用户主动新建同内容任务。这项保护覆盖同一笔待确认提交的恢复，不合并两个独立的新建操作。

- `Idempotency-Key` 要求 8–128 位安全字符；服务端只保存其 SHA-256 摘要，并生成稳定任务 ID `task-v03b1-<摘要前缀>`。
- 浏览器在发送 POST 前，把幂等键、任务意图和意图指纹持久化到 `localStorage`。已知 4xx 表示服务端拒绝且本次未创建任务；网络失败或 5xx 显示“执行结果未知”，保留原键。再次检查、重新确认和页面刷新都会先按原键查询原任务；幂等查询本身失败时不得发送新 POST 或生成新键。
- 浏览器用规范化意图计算指纹，因此首尾空格、CRLF/LF 和空约束的等价输入会匹配同一个未确认键。任务成功后删除未确认记录，用户之后主动创建相同意图的任务会生成新键并开始新的编排。
- 同键同内容：返回原任务（`created=false`），不重新派发，不重复扣减额度或写事件。
- 同键不同内容：返回 `409 idempotency_conflict`，不覆盖原任务。
- 并发请求由 `tasks.task_id` 主键和 SQLite 事务收敛为单任务；进程内 `inFlight` 保证只调度一个 Runner，持久化 `workspace_leases` 继续提供单写入者保护。
- 客户端响应丢失时，可用同一 `Idempotency-Key` 重试 `POST /api/tasks`，或 `GET /api/tasks?idempotencyKey=...` 找回原任务。
- 服务重启后不自动扫描或续跑 `queued/running` 任务；详情返回 `recovery.viewOnlyAfterRestart=true`，只读取已持久化状态、快照与证据。

## 离线执行与结果语义

创建成功后，服务在进程内调用既有 `runV02CFourRoleTask()`，传入已创建任务 ID、冻结配置对应的场景/限额/策略、独立证据目录与唯一离线 `workspaceKey`。Runner 识别既有任务后获取工作区租约并通过 `V02COrchestrator.startAttempt()` 等现有入口推进节点，所有事件、证据、候选与最终报告均由 V02-C 持久化。

V02-C 当前只接受内置 deliveryFilter 需求。用户输入的标题、自然语言需求和补充约束会冻结为“任务意图”并展示，但实际演练样例固定为内置文本；界面同时展示两者，避免把自定义需求误认为已在真实项目中执行。

成功报告仍写入 V02-C 报告文件，但 Web API 转换为：

- `result.simulated=true`；
- `result.fixtureStatus` / `result.fixtureDeliveryEligible` 仅表示离线 Mock 演练结论；
- `result.realDeliveryAuthorized=false` 永远成立；
- 任务绑定保存独立的 `v03b1BindingDigest`（对创建时冻结绑定数据计算 SHA-256），并与逐字段校验共同覆盖标题、需求、约束、项目身份、HEAD、configVersion、路径、预算和幂等关联。损坏的绑定或快照在列表、详情、按键查询与重放中统一 fail-closed，校验不读取当前项目实时名称或文件系统路径。
- 历史完整性校验不比较当前 `TMPDIR`；改变临时目录并重启后，原任务与幂等键仍可读取。只有真正恢复执行时才比较冻结的临时根与当前环境，并在任何角色或验证器派发前阻断不安全恢复。
- `failed`、`blocked`、`cancelled` 或历史 `completed` 一律不得继承旧通过报告的交付资格；只有当前状态为 `ready_for_delivery` 且绑定、配置、证据和最终候选授权全部有效时才返回 `fixtureDeliveryEligible=true`，历史报告与证据继续保留供诊断。
- 当前结论同时复核冻结配置快照、汇总报告、最终当前需求候选的开发报告与差异、当前计划验证报告、独立审阅报告、必要返工交接和独立性事实。任意必要项缺失、摘要不匹配或正文校验失败，立即令 `fixtureDeliveryEligible=false`、`fixtureStatus=null` 并返回结构化 `result.diagnostic`；列表、详情与 API 共用同一判定。历史 `ready_for_delivery` 只作为历史状态显示，不再代表当前有效结论。
- 当前候选授权链不要求的旧候选证据损坏仍显示在证据诊断中，但不误撤销最终候选结论。

## 界面与额度

界面的启动前确认区展示项目路径、分支、HEAD、工作区、检查命令、角色工具/连接/模型/核验/计费/权限/来源、预算、允许修改范围、硬性禁止、固定样例需求与离线执行模式。任务级单次覆盖随角色编辑切换保留，只清除当前角色不会丢弃其他角色；清除全部、切换项目或修改输入会立即使预览失效并忽略旧异步响应。

余额与计数分开口径：

- 编排角色启动：离线 Mock 仍受 `maxRoleStarts` 限制，但不会启动真实 Codex/Claude CLI；
- 角色级启动：每角色 `maxLaunches` 随模板/项目覆盖/单次覆盖进入冻结快照，在 `startAttempt()` 写入账本前校验。超过单角色上限时以 `execution_limit_exceeded` 阻断并持久化 `pre_dispatch` 事件；真实 CLI 模式的一次逻辑角色派发对应一次 CLI 启动上限；
- 程序验证次数：来自 V02-C 额度账本，不计入角色启动；
- 安全重试：只读瞬时故障，受 `maxSafeRetries` 限制；
- 开发返工：受 `maxReworkRounds` 限制；
- 阶段/累计时间：执行账本中的人工等待不计入；
- 模型 API 请求：离线 Mock 为 0；
- Token 与实际费用：保持 `unknown`，不虚构、不记为零。

任务轮询采用单请求串行方式：上一请求完成或失败后才安排下一次，慢响应不会再因 `listSequence` 被新请求持续作废。失败按 700ms、1400ms、2800ms 逐级退避并封顶 5 秒；组件卸载清理定时器，终态任务不再轮询。

## HTTP API

全部接口沿用工作台回环 Host、同源 Origin/Fetch Metadata、HttpOnly 会话 Cookie、256KB JSON 上限与统一错误格式。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/tasks/preview` | 服务端复验项目/角色配置/预算并返回任务预览与摘要 |
| POST | `/api/tasks` | 使用 `Idempotency-Key` 创建并启动一次离线 Mock 演练 |
| GET | `/api/tasks` | 按 `limit` 与 `cursor` 返回任务摘要和 `nextCursor`。单独传入 `idempotencyKey` 时找回完整任务 |
| GET | `/api/tasks/:taskId` | 读取任务状态、当前节点/轮次、冻结绑定、角色来源、额度、报告语义与证据诊断 |

## 离线复验

```bash
npm run typecheck
npm run build
npm test
npm run workbench -- --port 4317
```

`npm test` 以最多 3 个测试文件并发运行，避免多个真实浏览器与毫秒级计时反例争抢资源。PID 文件由子进程先写临时文件再原子重命名，读取方不会把半写入文件解析为空 JSON。

浏览器测试使用临时 SQLite、临时 Git 仓库、临时证据目录与临时截图目录；只有显式设置下列变量时才更新文档截图：

```bash
UPDATE_SOLOFORGE_SCREENSHOTS=1 node --test dist/test/browser/workbenchTaskBrowser.test.js
```

脱敏截图：

- [桌面启动前确认](../../screenshots/v03b1/01-task-preview-desktop.png)
- [桌面任务详情](../../screenshots/v03b1/02-task-detail-desktop.png)
- [390px 任务详情](../../screenshots/v03b1/03-task-detail-narrow.png)
- [390px 新建任务](../../screenshots/v03b1/04-task-create-narrow.png)

## 当前限制

- 仅 `offline_mock_fixture`，不接入真实业务仓库执行，不探测真实连接或模型。
- 不提供完整差异审阅、逐项证据交互、人工裁决页面、取消/恢复执行 UI、后台守护、飞书通知、Git 提交或推送。
- `strict_cross_model` 配置可保存与展示，但离线 Mock 任务明确阻断。
- Token 与金额没有真实计费来源，保持 `unknown`。
- 当前自检不代表独立验收通过或 v0.2 严格跨模型验收通过。
