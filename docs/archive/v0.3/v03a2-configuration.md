# V03-A2 四角色配置与模型连接管理

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

本阶段在 V03-A1 本地 Web/SQLite 工作台上增加连接、四角色模板、项目绑定/覆盖、生效预览与不可变配置快照。它不创建任务、不启动 Codex/Claude CLI、不探测环境变量值或账号目录内容，也不发起模型请求。

## 模块边界

- `src/config/roleConfigTypes.ts`：领域类型、错误类型与快照 schema。
- `src/config/roleConfigStore.ts`：增量 SQLite 表、事务、乐观版本控制与快照存储。
- `src/config/roleConfigService.ts`：连接/模板/项目绑定 CRUD、引用检查、三层解析、离线检查和快照冻结。
- `src/workbench/server.ts`：在现有回环 HTTP 服务中挂载 `/api/configuration*` 与 `/api/projects/:id/role-config`。
- `web/src/components/ConnectionManager.vue`、`TemplateManager.vue`、`RoleConfigFields.vue`、`RoleOverrideFields.vue`、`EffectivePreview.vue`、`ProjectRoleSettings.vue`：角色设置和项目详情的独立组件。

权限、模型身份、工具协议兼容性与独立性判断直接复用 `executionConfig.ts`、`rolePermissions.ts`、`crossModelIndependence.ts` 和 `adapterCommon.ts`。

## 数据与兼容

复用同一工作台 SQLite 文件，仅 `CREATE TABLE IF NOT EXISTS` 新增：

- `workbench_connections`：连接配置 JSON、版本、名称与时间。
- `workbench_role_templates`：四角色模板 JSON、独立性策略、版本与时间。
- `workbench_project_role_bindings`：项目 ID、模板/模板版本、项目级角色覆盖、版本；随项目登记删除级联清理。
- `workbench_config_snapshots`：不可变快照 JSON、哈希与创建时间。

没有修改 V01/V02 任务表、事件、候选授权或历史证据。浏览器/服务端只接收结构配置和环境变量名；敏感的 `apiKey`、Token、Cookie、密码等字段在入口拒绝。固定 URL 仅允许不含账号密码、查询参数和 fragment 的基础 HTTP(S) 路径；敏感入口改用 `baseUrlEnvVar`。遗留异常 URL 不自动删除，但在连接/解析 API 输出中脱敏、标记配置错误并阻止冻结，直到用户显式修复。连接记录固定标为 `offline_unverified`，客户端不能写入核验通过状态。

## 配置层级

1. 个人模板给出四角色完整配置。
2. 项目绑定固定模板 ID 与版本，并可保存单角色字段级覆盖。
3. 单次覆盖只随一次解析/快照请求生效，不写回模板、项目或任务。

解析结果逐字段标明 `template`、`project_override` 或 `single_override`。模板或连接编辑后版本递增：旧项目绑定/角色引用会明确标为失效并阻断冻结，必须在对应编辑界面重新确认，不会静默采用新连接或新模型。多个角色/项目覆盖同时失效时允许逐个角色原子确认；修复任何一项不会自动确认其他过期引用，全部恢复前仍不可冻结。

## 离线检查语义

- **配置合法**：字段、工具/协议兼容、角色权限矩阵、连接引用版本、会话隔离与四角色结构均通过检查。
- **连接可用**：始终为 `offline_unverified`，因为本轮不读取环境变量值、不扫描账号目录、不探测网络/CLI。
- **可执行**：始终为 `false`，`executionAuthorized=false`；本阶段不创建任务。
- **实际模型**：默认未核验；请求模型、预期家族、网关回显、声明上游均不作为证明。
- `independent_session`：配置预检要求独立会话/目录引用不冲突；未真实执行时没有真实会话事实，不以模拟 `runId` 充当独立会话证据，也不认证跨模型，且不会提示“当前仅满足独立会话策略”。只有真实 `real_cli` + AI 来源、两个不同会话事实且目录配置无冲突时，API/页面/快照才一致标记该策略通过。会话证据与模型核验分开判定：即使模型未核验，真实 AI CLI 会话事实仍必须明确携带并匹配角色固定连接版本、当前连接版本以及当前连接 ID/provider；角色固定连接过期或任一元数据不匹配时不计为会话证据，Tester 使用同一规则。合法真实独立会话但模型未核验时仍保持 `independent_session_only`，不会升级为严格跨模型。目录配置冲突会覆盖并阻断整体独立性报告；`executionFacts.note` 根据冲突覆盖前的原始会话事实区分目录配置冲突、相同会话与不同会话。mock、fake_cli、legacy_unverified 或非 AI 来源即使携带 `runId` 也不计为真实会话事实。
- `strict_cross_model`：Developer/Reviewer 必须同时具备可信实际模型与不同规范家族证据；缺失、同模型、同家族、网关回显或路由漂移均阻断，且保持 `autoDowngraded=false`。
- Tester 的核验状态、实际家族、与 Developer 家族关系及独立会话目录检查单列展示，不替代 Developer/Reviewer 判定，也不开放旧执行入口。

生产 HTTP 没有“核验通过”或核验事实开关。`RoleConfigService` 仅在测试构造时支持注入 `VerificationFactsProvider`，用于离线覆盖可信不同家族、同家族、回显和路由漂移反例。`verified` 事实必须显式提供真实 `real_cli` / AI 来源，并同时匹配角色固定连接版本、当前连接版本、事实携带的连接 ID/版本/provider、网关 attestation 与 requestId，再经现有模型核验函数校验请求模型、预期家族和实际模型；角色固定连接已过期时显示 `modelVerified=false`；缺失来源默认未核验，客户端不能补写。

## 预览与快照完整性

- `POST /api/configuration/resolve` 返回确定性 `previewDigest`（排除 `resolvedAt`），覆盖模板/连接/项目绑定、硬限制、独立性策略、全部单次覆盖以及解析后的检查/事实。
- `POST /api/configuration/snapshots` 必须携带 `expectedPreviewDigest`；服务在 SQLite `BEGIN IMMEDIATE` 事务内重新解析，摘要变化返回 `409 preview_stale`，避免检查与写入之间静默采用新配置。
- 接口 `409` 中的当前摘要只用于冲突定位，不信任客户端提交的完整解析结果；前端修改策略、覆盖或上下文后立即清除旧结果并忽略过期异步响应。
- 读取快照时同时校验 SQLite 独立列 `id`、`created_at`、`snapshot_hash` 与 payload 对应字段，再重新校验 schema、顶层允许字段、未知或敏感字段（禁止通过额外 `apiKey`/Token/Cookie 等进入响应）、`previewDigest`、重算内容哈希、角色结构及 URL 安全边界。损坏或不安全记录保留在 SQLite 但不作为有效快照返回；列表暴露结构化 `invalidSnapshots` 诊断，详情返回 `snapshot_integrity_failed`。哈希仅证明本地数据一致性，不等同于可信来源签名。

## HTTP API

全部接口沿用 V03-A1 的回环 Host、同源 Origin、HttpOnly 会话 Cookie、Fetch Metadata 写保护与 JSON 错误格式。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/configuration` | 连接、模板、项目绑定、快照摘要、权限矩阵与枚举 |
| POST/PATCH/DELETE | `/api/configuration/connections[/:id]` | 连接 CRUD；DELETE 支持 `expectedConfigVersion` 并检查引用 |
| POST/PATCH | `/api/configuration/templates[/:id]` | 创建模板、编辑名称/说明/策略 |
| PATCH | `/api/configuration/templates/:id/roles/:role` | 仅更新一个角色，其余三个保持不变 |
| PUT | `/api/projects/:id/role-config` | 绑定模板、保存/清除项目角色覆盖 |
| POST | `/api/configuration/resolve` | 按模板/项目/单次覆盖解析并离线检查 |
| POST/GET | `/api/configuration/snapshots[/:id]` | 强制预览摘要的冻结、完整性校验读取与诊断列表 |

## 离线复验

```bash
npm run typecheck
npm run build
npm test
npm run workbench -- --port 4317
```

浏览器测试默认使用临时 SQLite、临时 Git 仓库和临时截图目录。需要显式更新脱敏截图时运行：

```bash
UPDATE_SOLOFORGE_SCREENSHOTS=1 node --test dist/test/browser/roleConfigBrowser.test.js
```

相关回归：`test/workbench/roleConfig.test.ts`（20 项，服务与 SQLite）、`test/workbench/roleConfigApi.test.ts`（1 项，HTTP/重启）、`test/browser/roleConfigBrowser.test.ts`（1 项，真实 Chrome/窄屏）。这些均为离线开发自检，不代表独立验收或真实连接/模型验证。
