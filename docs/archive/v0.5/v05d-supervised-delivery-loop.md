# V05-D · 受控交付闭环与安全边界

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

**2026-12-29 独立离线终验通过，阶段正式收尾。** 进入 [v0.5 / M3 整体验收](v05-acceptance.md)。基线为 `5b215af` 加未提交工作树，含未跟踪文件。主线程与独立验收副本的 298 项文件摘要一致。以下结果对应收尾文档更新前的代码快照。

## 终验记录

| 验收项 | 实测结果 |
| --- | --- |
| 首推和重推前撤权 | 远端预检后、Git 派发前撤销均返回 403，未新增分支。再次核查后仅重推原提交。 |
| 确认和令牌有效期 | 同人重启、撤销后恢复、仅能力查询观测到授权范围缩小后再恢复，旧确认和旧重推令牌均被拒绝。 |
| 项目授权 | 缺少项目许可、启动后临时增权、档案版本漂移均阻断。离线角色替身无法写入网络远端。 |
| 行为约束 | 含文件路径的命令禁令在创建前阻断。旧版生成的冲突任务重启后不能恢复或交付。 |
| 页面与证据 | 1440×900 和 390×844 验证完成态、撤权和历史回执。损坏验证证据或交付记录均触发保护，恢复后仍拒绝重复推送。 |

Node.js 24.14.1 与 npm 11.11.0 下，类型检查、前后端构建和全量 63 套 633 项全部通过。独立验收另跑 V05-D 专项 13/13 及附加浏览器验证 2/2。模拟推送中断时出现预期 HTTP 503，页面脚本错误为零。真实模型、飞书及网络仓库交付不在本阶段签收范围内。

## 1. 目标与范围

V05-D 将工作台串联为完整的受控交付闭环：

1. **可信宿主显式授权**：`supervised_delivery` 任务模式与交付策略默认全部关闭（`disabled`），仅能由可信宿主进程（CLI 启动参数或 `ServerOptions.supervisedDelivery` / `ServerOptions.delivery`）按项目显式授权开启，前端或 HTTP 请求不可自授真实执行或真实交付权限。
2. **真实任务执行、项目验证与独立审查串联**：复用现有 `V02COrchestrator`、`runV02CFourRoleTask`、`runProjectProfileVerification`（产出带 `verifiedCandidateTreeSha` 的 `profile_verification_evidence`）与三方门禁，将 `supervised_delivery` 任务在隔离临时副本中跑通至 `ready_for_delivery`，绝不修改已登记仓库原工作区。
3. **独立交付器与状态回写**：直接复用 V05-A/B 的 `GitDeliverer`；人工在工作台逐项核对并勾选确认后，条件创建新任务分支并回写任务状态为 `completed`。
4. **远端指纹白名单与安全凭据**：为 `authorized_remote` 增加 64 位 SHA-256 `remoteFingerprint` 白名单与安全环境变量凭据引用机制（HTTPS 使用一次性 `GIT_ASKPASS` 临时脚本，SSH 使用安全密钥文件路径与受控 `GIT_SSH_COMMAND`）；严禁配置文件或远端 URL 中出现明文凭据。
5. **离线任务隔离与故障恢复**：同一开启宿主授权的服务上，`offline_mock_fixture` 与 `isolated_project_practice` 仍严格保持 `realDeliveryAuthorized=false` 且禁止执行真实交付；覆盖实时撤销授权、重启撤销、基线漂移、并发双击、推送中断、重启核对与原提交重推。

## 2. 可信宿主授权与撤销边界

- **默认关闭**：未显式传入宿主授权时，`GET /api/workbench/capabilities` 返回 `supervisedDelivery.enabled=false`，前端 `#task-execution-mode` 中 `supervised_delivery` 选项处于禁用态，`/api/tasks/preview` 返回 `canCreate=false`，`POST /api/tasks` 返回 `403 supervised_delivery_not_authorized`。
- **禁止客户端自授权限与明文凭据**：请求体包含 `authorizeRealDelivery`、`realDeliveryAuthorized`、`hostAuthorization`、`token`、`password`、`apiKey` 等未知或敏感字段时直接返回 `400 validation_error`。
- **实时与跨重启撤销**：`evaluateSupervisedHostAuthorization` 在任务预览、创建、恢复、详情投影、交付预览、交付执行和原提交重推各入口实时校验宿主授权（含 `isRevoked()` 动态撤销与项目白名单 `allowedProjectIds`）。一旦撤销或重启时未再次开启宿主授权，已有任务立即转为 `realDeliveryAuthorized=false`，交付执行与重推返回 `403 supervised_delivery_authorization_revoked`，且已确认的旧预览快照立即失效。
- **CLI 启动参数（默认全关）**：
  - `--delivery-mode disabled|local_bare_test_remote|authorized_remote`
  - `--delivery-remote <name>`、`--delivery-remote-fingerprint <sha256>`（可多次指定，启用 `authorized_remote` 时必填）
  - `--delivery-https-token-env <ENV_VAR>`（可选 `--delivery-https-username <user>`）或 `--delivery-ssh-key-env <ENV_VAR>`（可选 `--delivery-ssh-known-hosts <ENV_VAR>`）
  - `--authorize-supervised-delivery --supervised-project <id> [--supervised-auth-by <operator>] [--supervised-auth-at <iso>]`

  - 每个真实 CLI 项目还需分别指定 `--allow-project-scripts <id>` 和 `--allow-project-outbound <id>`，参数值必须与已批准的项目 ID 对应。前者准许在隔离副本中执行项目验证命令，后者准许向已核准的模型发送仓库内容。登记、模板选择和任务输入均不能授权。仅用替身的测试宿主通过 `scriptProjectIds` 指定项目，无需外发授权。
  - 项目登记默认禁止脚本、外发和安装依赖。可信宿主仅为本次受控模式加载逐项目授权，绑定启动时项目档案版本，权限不写回 SQLite 项目档案。变更项目验证命令或档案版本后，需要重新核对并启动服务。已冻结的旧任务缺少相关权限时只保留证据。离线任务继续使用禁止脚本和外发的默认边界。
  - 任务行为限制只可收窄权限。禁止执行脚本、禁止 Git 推送或禁止远端写入与受控交付流程冲突时，在创建前阻断。禁止调用外部模型时仅允许兼容的替身模式。只有完整匹配路径操作的限制才作为文件规则处理。带有文件名的命令禁令、推送限制和含义不明的限制均阻断，旧任务恢复与交付同样复核。
  - 启用受控执行还须同时传入 `--allow-real-execution --designer-config <file> --tester-config <file> --developer-config <file> --reviewer-config <file>`。四份 JSON 使用现有执行档案格式，角色与工作台选择的工具、模型、连接、校验与权限模式须一致，超时与工具权限不可扩大。每份档案须明确允许执行与发送仓库内容，密钥通过引用提供。
  - 本地裸库模式须指定 `--delivery-bare-root <dir>`，目录须为系统临时目录下的专用子目录。此参数只限制 Git 目标，CLI 四角色仍会使用真实模型。离线测试通过可信宿主注入 `fake_cli`，禁止网络交付。旧版受控模拟任务如未记录临时目录摘要，需在当前授权下重新创建，原有证据保留。
  - 预览与创建分别执行角色预检，摘要绑定执行来源、角色预检结果、授权范围与远端。运行时再次预检，失败时保存阻断原因。各角色启动、验证命令与审查前复核授权，撤销后停止后续调度。独立审查必须逐项返回唯一判定与非空证据。

交付确认和重推令牌绑定当前服务实例、授权和项目范围。即使仅在能力查询时观测到项目白名单、脚本许可或外发范围变化，也会作废旧确认与令牌。重启服务或检测到撤销后，即使同一人重新授权也要重新预览或核查。宿主必须让服务观测到撤销，或更新授权时间来标识新的授权。重推必须使用核查后新签发的令牌，继续使用原提交。Git 进程启动前同步复核授权及租约；已派发但结果不明时先核查。

## 3. 远端指纹白名单与安全凭据机制

实现集中在 [src/delivery/deliveryAuth.ts](../../../src/delivery/deliveryAuth.ts)、[src/delivery/gitPrimitives.ts](../../../src/delivery/gitPrimitives.ts) 与 [src/delivery/gitDeliverer.ts](../../../src/delivery/gitDeliverer.ts)：

- **明文凭据硬拦截**：`hasPlaintextCredentialInRemoteUrl` 拦截 URL 内嵌 `user:pass@`、HTTP(S) 用户信息与敏感查询参数（`token`/`password`/`secret`/`key`/`auth`/`sig`/`credential` 等）。命中时 `inspectGitRemote` 强制返回 `remoteAllowedByPolicy=false`、`plaintextCredentialDetected=true` 且 `rawTarget=null`（不将含密原始 URL 暴露给上层），交付器返回 `delivery_plaintext_credential_forbidden`。
- **远端指纹白名单**：`authorized_remote` 强制校验非空、格式合法的 64 位十六进制 SHA-256 指纹集合，并核对规范化远端指纹；未命中白名单时禁止推送。
- **安全凭据引用**：仅接受合法环境变量名，禁止内联 PEM 私钥或常见令牌前缀（`ghp_`、`sk-`、`glpat-` 等）。
  - **HTTPS**：`withGitCredentialEnv` 在临时目录创建 `0700` 一次性 `GIT_ASKPASS` 脚本（通过私有环境变量读取令牌，命令行参数与输出不出现密钥），执行完毕后在 `finally` 中立即清理。
  - **SSH**：仅接受指向现有普通文件的密钥路径环境变量，拼装 `GIT_SSH_COMMAND`（关闭密码与交互提示、可选指定受控 `known_hosts`），严禁将私钥内容放进命令行或落盘至证据目录。
- **诚实来源隔离**：`fake_cli` 替身执行后端标明 `simulated=true`，严格限制仅允许交付到本地临时裸仓库；若目标远端为网络远端，预览与交付器均返回 `fake_cli_network_delivery_forbidden` 阻断。
- **分支保护**：沿用 `GitDeliverer` 规则，禁止向 `main`/`master`/受保护分支推送，禁止覆盖远端已存在分支，仅允许条件创建新任务分支。

## 4. 闭环流程与契约扩展

- **共享契约**：
  - [shared/contracts/task.ts](../../../shared/contracts/task.ts)：新增 `WorkbenchCapabilitiesView`（`v05d.workbench-capabilities.1`），扩展 `TaskExecutionDisclosure`（`supervised_repository_workspace`、`hostAuthorization`、`remoteCheck`、`credentialStatus`）与 `TaskBinding.authorization.repositoryScriptExecution`。
  - [shared/contracts/delivery.ts](../../../shared/contracts/delivery.ts)：新增 `DeliveryCredentialMode`、`DeliveryCredentialStatusView`、`DeliveryHostAuthorizationView`，并在 `DeliveryPreviewView` 增加可选 `hostAuthorization` / `credentialStatus`。
- **后端与编排器**：
  - [src/orchestration/fourRole/runner.ts](../../../src/orchestration/fourRole/runner.ts) 与 [src/roles/executor.ts](../../../src/roles/executor.ts)：支持 `SupervisedRepositoryRunInput`，在隔离 detached 临时克隆中执行 4 角色阶段与 `runProjectProfileVerification`，生成 `profile_verification_evidence`（含 `verifiedCandidateTreeSha`）并写入三方门禁。
  - [src/workbench/taskService.ts](../../../src/workbench/taskService.ts) 与 [src/workbench/server.ts](../../../src/workbench/server.ts)：提供 `GET /api/workbench/capabilities`，将 `supervisedDelivery` 与 `delivery` 策略统一注入 `WorkbenchTaskService` 与 `GitDeliverer`；预览与创建阶段前置校验宿主授权、项目允许路径与至少一项项目验证命令。
- **工作台前端**：
  - [web/src/components/TaskWorkbench.vue](../../../web/src/components/TaskWorkbench.vue) 与 [web/src/components/TaskCreatePanel.vue](../../../web/src/components/TaskCreatePanel.vue)：拉取 `/api/workbench/capabilities`，只读展示可信宿主授权状态并在未授权/撤销时禁用 `supervised_delivery` 选项，预览与确认文案诚实披露隔离副本、预算限额与交付前人工确认。
  - [web/src/components/TaskDeliveryPanel.vue](../../../web/src/components/TaskDeliveryPanel.vue)：展示宿主授权芯片与凭据状态芯片，并保留完整的核对、勾选确认、推送与中断后核对重推交互。
  - [web/src/workbenchResponses.ts](../../../web/src/workbenchResponses.ts)：严格校验 `/api/workbench/capabilities` 与 `supervised_delivery` 响应契约，同时保持所有离线模式的只读/禁止真实交付断言不放松。

## 5. 回归测试覆盖矩阵

- **集成与安全回归（[test/delivery/v05dSupervisedDeliveryIntegration.test.ts](../../../test/delivery/v05dSupervisedDeliveryIntegration.test.ts)）**：
  - `T1`：默认关闭 `supervised_delivery`，客户端伪造授权字段/明文凭据字段被拒绝。
  - `T2`：CLI 参数校验、远端指纹白名单校验、明文凭据 URL 阻断（含响应零泄露检查）、一次性 `GIT_ASKPASS` 临时脚本创建与清理、SSH 密钥路径模式校验与 `fake_cli` 网络远端阻断。
  - `T3 & T4`：完整 HTTP API 闭环（预览 -> 创建 -> 4 角色执行 + 项目档案验证 -> 独立审查 -> 禁止 `main` 分支 -> 并发双击幂等保护 -> 条件创建新分支 -> 校验远端 `commitSha` 与 `candidateTreeSha` -> 任务状态回写 `completed` -> 用户脏仓库零改动 -> 同服离线任务严格隔离）。
  - `T5`：实时撤销授权、无授权重启后继续阻断、以及仓库基线 HEAD 漂移阻断。
  - `T6`：推送已落地但回写前断网 -> 重启 -> `reconcile` 识别 `reconciled_pushed` 并回写 `completed`；推送前中断 -> 重启 -> `reconcile` 识别 `remote_absent_retryable` -> 人工确认按原 `commitSha` 重推成功。
  - `T7` 从 CLI 参数解析四份档案，注入模拟子进程，验证预检、执行、审查与临时裸库交付。
  - `T8–T10` 覆盖执行未授权、冻结后预检失败、授权与目标变更、替身越界、运行中撤销、缺少或重复审查条目。
  - `T11–T12` 覆盖项目许可、档案漂移、任务行为冲突、同人再授权、重启与 Git 启动前撤销。T6 另覆盖权限收缩后恢复、旧重推令牌拒绝、重推启动前撤销与核查后复用原提交。
- **真实浏览器 E2E（[test/browser/v05dSupervisedDeliveryBrowser.test.ts](../../../test/browser/v05dSupervisedDeliveryBrowser.test.ts)）**：
  - `B1`：默认关闭时浏览器新建面板禁用 `supervised_delivery` 并显示默认关闭提示（1440px 无横向溢出、零控制台/页面错误）。
  - `B2 & B3`：1440px 桌面端与 390px 窄屏完整跑通新建 -> 预览 -> 4 角色执行 -> 交付面板核对 -> 勾选推送 -> 临时裸库验证；随后注入 `pre-receive` 超时触发 `needs_inspection` -> 重启服务 -> 浏览器核对与原提交重推 -> 实时撤销授权后新建面板禁用，交付面板同步更新宿主授权。完成态分别展示历史回执、当前宿主权限与禁止重复交付的限制，证据损坏仍须核查。

## 6. 边界与未验证项

- 本轮所有自动化测试仅使用隔离临时 Git 裸仓库与诚实标记 `simulated=true` 的 `fake_cli` 角色替身，未调用真实付费模型，也未推送到任何真实 Git 网络远端。
- 真实专用测试远端联调需另行获得明确授权（指定仓库、允许创建的分支前缀、远端指纹白名单与环境变量凭据），并通过独立验收复核。
