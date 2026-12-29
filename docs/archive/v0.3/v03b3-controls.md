# V03-B3 本地人工裁决、任务取消与安全恢复

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

V03-B3 在现有 Vue 3 + TypeScript 本地工作台与回环 HTTP 服务上，补全任务详情页的**本地人工裁决**、**任务取消（二次确认）**与**安全恢复**闭环。所有状态推进、版本升级、租约检查与幂等校验均由后端编排器（`V02COrchestrator`、`resumeV02CFourRoleTask`）与 SQLite 事务完成，前端只发起受控请求并展示持久化事实。

本轮严格保持离线边界：不接入真实模型或付费 API，不修改真实用户仓库，不开放 v0.4 后台守护、飞书通知或远程审批，不执行 `git commit` / `git push`，且 `realDeliveryAuthorized` 固定为 `false`。

## 模块边界与复用关系

- `src/orchestration/fourRole/orchestrator.ts`：增强 `inspectRecovery(taskId, { readOnly })`。
  - 支持只读模式（`readOnly: true`），供 `GET /api/tasks*`、`/review`、`/recovery` 无副作用检查恢复状态与租约异常。
  - 非只读模式下检查活跃写锁（`blocked_active_writer`）、失联进程残留租约、未确认退出阻断（`blocked_unconfirmed_exit`）、未封存/孤儿 `running` 尝试及磁盘证据完整性，存在异常时按状态机转入 `needs_inspection` 并拒绝恢复。
  - 继续复用 `decide()` 与 `cancelTask()`，不新增平行状态机。
- `src/workbench/taskService.ts`：
  - 在 `WorkbenchTaskView` 中扩展 `pendingDecisionCount`、`controls`（`canDecide`、`canCancel`、`cancelDisabledReason`、`canResume`、`resumeDisabledReason`）与结构化 `recovery` 检查字段，同时保持 `recovery.inFlight`、`recovery.viewOnlyAfterRestart` 与 `recovery.notice` 向后兼容。
  - 将 `inFlight` 升级为带 `AbortController` 的执行追踪表，支持启动与恢复两种模式（`runV02CFourRoleTask` / `resumeV02CFourRoleTask`），并在取消时主动向在途执行发送中止信号。
  - 新增 `inspectRecovery()`、`decide()`、`cancel()`、`resume()` 四个服务端控制方法：统一校验绑定完整性、冻结配置快照有效性、运行时路径隔离、任务归属、`stateVersion` / `requirementVersion` 乐观并发、幂等重放与退出确认。
- `src/workbench/reviewService.ts`：同步更新待裁决与重启恢复提示文案，保持 `/review`、`/diff`、`/evidences/:id` 严格只读。
- `src/workbench/server.ts`：扩展四个受保护 HTTP 接口，复用回环 Host、同源 Origin/Fetch Metadata、HttpOnly 会话 Cookie、256KB JSON 上限、查询参数白名单与脱敏防护。
- `web/src/components/TaskControlPanel.vue`、`TaskDetailPanel.vue`、`TaskWorkbench.vue`、`shared/contracts/task.ts`、`web/src/reviewTypes.ts`：
  - 在任务详情页呈现待裁决问题、描述、选项、推荐标识、需求版本升级提示、影响说明、关联证据与截止时间；支持“确认提交裁决”和“提交裁决并安全恢复”，禁用重复点击并展示裁决历史。
  - 页面保持打开时，裁决到期即撤下对应提交入口。提交前再次核对截止时间，服务端仍以持久化记录校验有效期。
  - 任务取消需经显式二次确认面板并支持可选原因输入；如实区分 `cancelled`（已确认退出）、`cancelling`（等待退出确认）与 `needs_inspection`（未确认退出阻断），绝不伪造已取消。
  - 安全恢复面板展示恢复结论、阻断原因、待执行节点、未封存尝试、证据异常数与工作区租约状态；页面刷新与只读查看绝不自动触发恢复，需由用户显式点击“安全恢复执行”。
  - 桌面（1440×980）与窄屏（390px）均采用防横向溢出响应式布局。

## HTTP 控制接口

所有接口均要求有效 HttpOnly 会话 Cookie；写接口要求同源 `Origin` / Fetch Metadata 与 `application/json` 请求体，并拒绝未知字段和任意查询参数；错误 HTTP 方法统一返回 `405 method_not_allowed`。

| 方法 | 路径 | 请求体白名单 | 用途 |
| --- | --- | --- | --- |
| GET | `/api/tasks/:taskId/recovery` | 无（只读） | 读取任务恢复检查结论、阻断项、租约状态与控制可用性 |
| POST | `/api/tasks/:taskId/decisions/:decisionId` | `option`、`note`（V04-B1 起可选）、`expectedStateVersion`、`expectedRequirementVersion`、`autoResume` | 提交本地人工裁决；支持同选项和相同脱敏说明的幂等重放、异选项冲突拒绝（409）、跨任务拒绝（403）与过期拒绝（409） |
| POST | `/api/tasks/:taskId/cancel` | `reason`、`expectedStateVersion`、`waitForExitMs` | 取消符合条件的 `queued` / `running` / `waiting_decision` / `cancelling` 任务，中止在途执行并如实返回退出确认状态 |
| POST | `/api/tasks/:taskId/resume` | `expectedStateVersion` | 经安全恢复检查后按原冻结配置、剩余预算与已验证证据手动恢复执行；运行中重复触发幂等返回 `alreadyRunning: true` |

## 关键安全与一致性约束

1. **需求升级与旧结论作废**：当人工裁决选择了包含 `requirementChange` 的选项时，编排器自动创建新需求版本（如 R1 → R2），将旧需求版本、旧节点与旧候选标记为 `superseded`，作废旧验证/审阅/授权证据；恢复执行后必须在新需求版本下重新完成设计、测试方案、开发、程序验证与独立审阅。
2. **不得绕过任何质量或交付门禁**：人工裁决不能跳过硬性检查（`hard_checks`）、独立 Reviewer 审阅、角色启动/返工预算上限或最终交付授权校验；`realDeliveryAuthorized` 始终为 `false`。
3. **诚实取消与防复活**：
   - 正常取消 `waiting_decision` 任务会同时取消未决裁决并释放等待租约。若发现孤儿运行记录或退出未确认，裁决与恢复受阻，取消不能伪造成功。旧版已标为 `superseded` 但未确认退出的尝试也必须核查，不能用于放行交付。
   - 其他实例在恢复预占写锁后立即取消时，持锁执行者在派发前检查持久化取消状态，确认没有运行中或退出不明的尝试后完成取消。
   - 取消 `running` 任务会向编排器写入 `cancelling` 并触发 `AbortController`，在限定等待窗口内确认进程退出并释放租约后才返回 `cancelled`；若进程仍未退出则返回 `cancelling`；若租约处于 `blocked_unconfirmed_exit` 或持有进程已失联，则转入 `needs_inspection` 且保留阻断租约，绝不伪造成功。
   - 已取消任务拒绝后续裁决与恢复，迟到事件不得将其复活。
4. **安全恢复与重启幂等**：
   - 仅读任务列表、详情或刷新页面不会触发任何节点调度。
   - 新建工作台任务在 `task_created` 事件中保存脱敏执行快照摘要 `executionProfileDigest`。工作台在获取恢复租约前核对摘要，Runner 在执行前再次核对。摘要用于发现任务记录与创建记录不一致，依赖本地事件库可信。
   - 无摘要的旧版工作台任务仅兼容原先的默认场景 `normal` 与空故障配置，仍须通过原绑定、角色快照与预算检查。创建事件缺失或配置无法核验时，保留历史记录并阻断裁决与恢复。
   - 恢复执行严格复核绑定完整性、冻结配置快照、证据目录边界、运行路径与登记仓库隔离及 `inspectRecovery()`；禁止在恢复时篡改需求、场景、故障配置、隔离策略或预算。
   - 重复点击恢复不会重复启动节点或重复扣减角色启动额度。
5. **裁决重放与自动恢复**
   - 已裁决的同一选项仅在任务仍为 `running` 且当前需求版本与该裁决的结果版本一致时幂等返回。任务已取消、待检查、已结束或切换到更新版本时，重放原请求返回 HTTP 409 `decision_stale`，仅记录拒绝事件。
   - 仅首次裁决成功且请求携带 `autoResume: true` 时，才使用裁决后的状态版本尝试恢复。重复提交不会启动执行。如需继续，使用“安全恢复执行”。
   - 自动恢复执行期间，同一原请求在本实例或其他实例均幂等返回。检查过期只处理当前任务，读请求不修改裁决，首次写入过期状态时记录一次审计事件。

## 离线验证用例（测试文件）

- `test/workbench/workbenchControlsService.test.ts`：覆盖 `human_ambiguity_review` → 人工裁决升级 R2 → 作废 R1 → 手动安全恢复重测重审至 `ready_for_delivery`、重复/冲突/跨任务/无效选项/过期/版本冲突裁决、硬性检查不可绕过、运行中与等待裁决取消、失联进程租约转入 `needs_inspection`、重启后只读与安全恢复、证据篡改与活跃写锁阻断。
- `test/workbench/workbenchControlsApi.test.ts`：覆盖 401/403/405/400 安全拦截、端到端 HTTP 裁决与恢复、幂等重放、跨任务隔离、取消防复活及重启服务实例后的 HTTP 恢复流程。
- `test/browser/workbenchControlsBrowser.test.ts`：覆盖真实 Chrome 桌面（1440×980）与窄屏（390px）的裁决选项布局，以及键盘选择、页面停留至裁决过期、提交后 R2 恢复至离线可交付、二次确认取消、失联租约阻断与重启后刷新不自动续跑。

## V04-A 后台续跑与重启核查延伸

服务启动核查（`reconcileOnStartup`）、关页续跑、跨阶段持有租约、终审补报告、单行损坏隔离及四类 `SIGKILL` 重启回归详见 [V04-A 后台续跑与服务重启恢复说明](../v0.4/v04a-recovery.md)。

<a id="v04-b1"></a>
## V04-B1 四角色本地裁决

设计、测试方案、开发和独立审阅都可以暂停并发起本地裁决。工作台展示发起角色、阶段、问题、建议、选项影响和证据。等待期间释放计算槽，保留仓库占用。重启不会重置原期限。

- 可以仅提交，也可以提交并安全恢复。CLI 的 `task decide` 支持可选参数 `--note`。说明仅作脱敏审计记录，不能修改需求、授予权限或绕过预算。按 JavaScript 字符串长度计，规范化输入和脱敏结果均不得超过 500。说明超限时保留原待办，精简后再提交。
- 同版裁决只恢复未完成步骤。离线模拟中的逻辑续跑不重复扣额，启动新的外部 CLI 进程仍受总量及角色额度限制。换版会作废旧证据和授权，重新设计、出题、开发、验证和审阅。
- 每个任务同时最多一条待处理裁决。同一问题在有效期内重复请求返回已有待办。发起前检查任务状态、版本、候选和尝试。提交前检查请求事件唯一性、来源、状态、时间与摘要。记录异常时停止，核查后再处理。
- 新任务在 SQLite 预算策略保存独立的版本化执行配置摘要。老库采用增量迁移，不回填无法证明的历史额度。非工作台旧任务若声明了角色限额却缺少可核验的创建摘要，禁止自动续跑。

本轮离线独立复验通过。全量测试 407/407，四角色专项 15/15，跨进程恢复 11/11，V04-A 历史库 6/6。复验覆盖当前版本的审批与执行依据，不保证检测已作废版本的全部元数据变更。

离线回归见 [四角色裁决测试](../../../test/orchestration/v04b1FourRoleDecision.test.ts) 和 [C05、C06、C16](../../../test/orchestration/v02c.test.ts)。离线通过不授权真实交付。

<a id="v04-b2"></a>
## V04-B2 异步通知与故障恢复

**离线验收通过。** 待办与通知在同一事务内写入，提交后由后台异步发送。裁决仍在本地工作台完成。本阶段仅通过本地模拟适配器演练。后续飞书接入与真实送达验证范围见 [V04-B3](#v04-b3)。

工作台按裁决展示通知状态、尝试次数与上限、有效的下次重试时间和脱敏原因。查看或刷新不会触发发送、重试、恢复或裁决。通知缺失、记录异常或发送失败时，用户仍可处理有效的本地待办。

| 工作台显示 | 处理规则 |
| --- | --- |
| 等待重试 | 仅对明确可重试的失败按持久化计划重试，沿用幂等键、次数上限和裁决截止时间。 |
| 结果不明 · 待核查 | 重启时保留有效发送租约。租约过期且结果不明时停止自动重发，先核查发送结果。 |
| 已停止发送 | 裁决已关闭、已到期、需求已换版或任务不再等待裁决，但旧待发或重试记录尚未作废。保留尝试次数，提示作废状态待同步，隐藏下次重试时间。 |
| 已作废 | 通知作废已写入数据库，不再发送。 |

单条作废写入失败时，后台确认局部回滚成功后跳过该行，继续处理健康通知。故障解除后复查旧记录，不补发失效通知。SQL 准备失败、外层事务回滚等错误仍向上抛出。

### 离线验收记录

- Node.js 24.14.1、npm 11.11.0。运行 `npm run typecheck` 和 `npm test`，类型检查、前后端构建通过，48 个套件共 539/539 通过，无跳过或取消。
- 独立验收在干净副本构建后运行 `node --test --test-concurrency=3 dist/test/notifications/v04b2*.test.js dist/test/browser/v04b2*.test.js`，8 个套件共 132/132 通过。另有 6 组独立故障注入通过，覆盖待发与有效重试记录、持续作废失败、故障中重启和恢复后不重发。
- [接口测试](../../../test/notifications/v04b233NotificationStatusApi.test.ts)和[浏览器测试](../../../test/browser/v04b233NotificationStatusBrowser.test.ts)覆盖通知状态及本地裁决。独立复验确认键盘提交可用，1440px 和 390px 下无横向溢出，刷新前后通知数据一致。

**通知表缺列时的处理。** 启动时若发现通知表缺少 `lease_owner` 等基础列，工作台显示 `notification_schema_invalid` 并暂停通知。现有记录保持原样，新待办只在本地保存，仍可裁决、取消和续跑。请核查备份与在途发送结果，修复表结构后重启。程序不会猜测丢失的租约，也不会补发隔离期间未入队的提醒。

<a id="v04-b3"></a>
## V04-B3 飞书接入与送达确认

**已通过独立离线复验，离线开发与验收正式收尾。** 飞书只提醒，所有决定都回到本地工作台处理。真实发送默认关闭，未开放公网回调或远程审批。

### 如何判断通知结果

| 工作台状态 | 说明与操作 |
| --- | --- |
| 模拟发送 | 仅代表本地替身已完成演练。模拟回执不能登记为真实送达。 |
| 接口已受理 | 接口已返回消息标识，尚无本人收到提醒的证据。本人核实收到定向 @ 后才可在工作台确认。 |
| 真实送达 | 工作台已记录本人确认及审计事件。重复提交同一确认只产生一条审计，待办仍需单独裁决。 |
| 结果不明 · 待核查 | 先核查外部结果，系统不自动重发。通知异常不阻止处理仍有效的本地待办。 |

### 离线验收记录

验收基线为 `92160d7` 加当时未提交的 V04-B3 改动。主线程和独立验收者使用隔离副本，收尾前核对了 242 个文件，内容一致。运行环境为 Node.js 24.14.1 和 npm 11.11.0。测试使用临时 SQLite、回环服务和内存 HTTP 替身，未调用真实飞书或付费模型。

- [绑定与预检](../../../test/notifications/v04b3FeishuBindingAndPreflight.test.ts)覆盖默认关闭、专用凭据引用和项目隔离。预检不联网、不改队列，不向其他项目返回授权范围。
- [发送与确认](../../../test/notifications/v04b3FeishuDeliveryE2E.test.ts)覆盖定向提醒、发送前复核、有限重试、混合路由及回执审计。项目移除与绑定撤销在同一事务完成。授权变更后禁止改投或自动补发旧通知。
- [工作台浏览器回归](../../../test/browser/v04b3FeishuWorkbenchBrowser.test.ts)覆盖配置、预检和四种反馈。独立复验在 1440×980 和 390×844 下验证键盘确认与刷新，审计仅一条，待办保持待裁决，未发现横向溢出或控制台错误。

| 验证范围 | 结果 |
| --- | --- |
| 类型检查、前后端构建、全量测试 | 51 个套件，555/555 通过，零跳过、零取消 |
| V04-B2 与 V04-B3 通知专项 | 148/148 通过，含 V04-B2 的 132 项和 V04-B3 的 16 项 |
| 独立复验 | V04-B3 与[角色面板回归](../../../test/browser/roleConfigBrowser.test.ts)合计 17/17 通过，另有 10 组独立反例通过 |

独立反例覆盖模拟回执误认、跨项目授权、移除项目、历史积压、审计故障回滚和超时拦截等场景。其中 SQLite 写锁持续 230 毫秒，Worker 发送上限为 100 毫秒，鉴权完成后没有发起消息请求，通知进入待核查。

在装有项目依赖和可用浏览器的干净副本中，可按以下顺序复跑仓库检查。专项与全量有重叠，测试数量不累加。

```sh
npm run typecheck
npm test
node --test --test-concurrency=3 dist/test/notifications/v04b2*.test.js dist/test/browser/v04b2*.test.js dist/test/notifications/v04b3*.test.js dist/test/browser/v04b3*.test.js
node --test --test-concurrency=3 dist/test/notifications/v04b3*.test.js dist/test/browser/v04b3*.test.js dist/test/browser/roleConfigBrowser.test.js
```

### v0.4 真实联调

上述离线演练之外，用户另行批准一次真实定向提醒。本人确认收到后，工作台登记送达，重启后保留原待办并按本人决定续跑。[整体验收记录](../v0.4/v04-acceptance.md)列出验证范围与限制。默认关闭真实外发，单次验收授权不延续到后续任务。
