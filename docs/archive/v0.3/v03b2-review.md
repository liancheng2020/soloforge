# V03-B2 候选代码审阅与验收证据可视化

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

V03-B2 在现有 Vue 3 + TypeScript 本地工作台的任务详情页中补全只读审阅能力，让用户无需打开 SQLite、JSON 报告或终端，即可追溯执行时间线、每轮候选的基线代码差异、返工变化、逐项验收证据、Reviewer 审阅结论、硬性检查、交付资格依据与中文提交建议。

本轮严格保持只读审阅，不开放 V03-B3 人工裁决/取消/恢复执行操作，不接入真实模型或付费 API，不执行 `git add`、`git commit` 或 `git push`，且 `realDeliveryAuthorized` 固定为 `false`。

## 模块边界与复用关系

- `src/workspace/diffParser.ts`：统一 Unified Diff 结构化解析器，按文件/Hunk/行号解析增删统计与上下文，在 Hunk 行计数内准确区分代码行（含以 `---`、`+++` 开头的删增行）与真实文件头，O(1) 跟踪已输出行数与 Hunk/文件体积上限（延迟物化 Hunk、不输出空 Hunk 与空截断文件壳），统一单行截断契约（含后缀 `…（单行已截断）` 总长不超过 `maxLineChars`），保留完整 `fileSummaries` 与单文件按需读取能力。
- `src/workbench/evidenceValidator.ts`：V03-B1、V03-B2 与 `V02COrchestrator` 共享的登记证据完整性与合同校验器。统一执行路径隔离、逐段 `lstatSync` 防符号链接、SHA-256 校验、唯一有效 `candidate_diff` 登记核对、Tester `test_plan`/`independent_cases` 非空节点/尝试身份及 `v02c_plan_revisions` 修订一致性校验、按生命周期推导必要证据缺失诊断（区分未执行 / 缺失 / 损坏 / 历史失效），以及按 `evidenceType` 复用 `v02bContracts.ts` / `isV02CFourRoleReport` 的报告正文身份与合同校验，确保任务列表、任务详情、审阅视图、Diff 接口、受控证据抽屉与编排器授权口径完全一致。
- `src/workbench/reviewService.ts`：只读审阅聚合、受控 Diff 解析与受控证据读取服务。直接复用现有 SQLite 任务表、`WorkbenchTaskService` 冻结绑定与配置快照校验、`workbenchEvidenceValidator.ts`、`V02COrchestrator.verifyCandidateAuthorization()`、`resolveReworkHandoff()`、`inspectV02CHardChecks()`。当前 `deliverySummary` 与 `hardChecks` 严格绑定当前最新测试方案，绝不回退旧测试方案冒充当前通过，历史方案记录单独标注为已过期展示。不新增平行状态机，不复制前端授权判定。
- `src/workbench/server.ts`：在既有回环 HTTP 服务下扩展三个只读 `GET` 接口，完整复用 Host、同源 Origin/Fetch Metadata、HttpOnly 会话 Cookie、参数白名单与脱敏防护；保持 V03-B1 的 `/api/tasks*` 完全兼容，任务列表轮询不携带完整报告和 Diff。
- `web/src/reviewTypes.ts`：审阅接口前端类型定义。
- `web/src/components/TaskDetailPanel.vue`：顶部状态、当前最终候选、阻塞原因与交付资格概览，配合 WAI-ARIA 键盘可导航分区标签页（`执行时间线` / `候选与代码 Diff` / `逐项验收证据` / `交付摘要与提交建议` / `配置、额度与诊断`），通过请求序号与 `AbortController` 防止快速切换时旧响应覆盖新内容，切换候选时立即中止并清空证据抽屉防止跨候选串扰；当外部最新 `props.task` 与旧审阅缓存冲突或 `/review` 刷新失败时立即停用旧授权展示，始终呈现明确错误诊断与重试按钮。
- `web/src/components/TaskTimelineSection.vue`：按需求版本、轮次、角色、节点与执行尝试展示真实执行时间线、前置依赖、耗时、失败原因、返工/补测标识、只读裁决记录、分歧分类与计划修订，明确区分离线 Mock 角色、程序验证器（非 Agent）与 Reviewer 独立判断。
- `web/src/components/TaskCandidateDiffSection.vue`：候选切换与生命周期标识（当前最终候选 / 历史候选 / 已被替代 / 已失效 / 已退回）、三方独立门禁摘要、A→B 返工交接与文件对比、相对冻结基线的封存 Diff 审阅（文件切换、折叠、行号、增删标识与横向滚动）。
- `web/src/components/TaskAcceptanceSection.vue`：以冻结 `acceptanceCriteria` 为核心的逐项验收视图，分开展示基线验证、候选验证、干净副本重放与硬性检查，隔离当前测试方案与历史过期方案结果，并明确区分程序验证通过、硬性检查通过、Reviewer 同意与编排器最终授权。
- `web/src/components/TaskDeliverySummarySection.vue`：交付摘要、剩余风险、未满足条件、`fixtureDeliveryEligible` 与 `realDeliveryAuthorized=false` 双口径展示以及带明确来源标注的中文 Commit 建议只读复制。
- `web/src/components/EvidenceInspectorDrawer.vue`：按受控 `evidenceId` 查看已通过路径隔离、防符号链接、SHA-256 完整性校验与脱敏的登记证据内容。

## 只读 HTTP API

全部新增接口仅接受 `GET`，写方法返回 `405 method_not_allowed`；仅允许白名单查询参数，拒绝任意本地文件路径参数。

| 方法 | 路径 | 允许查询参数 | 用途 |
| --- | --- | --- | --- |
| GET | `/api/tasks/:taskId/review` | 无 | 读取完整只读审阅视图（时间线、候选、逐项 AC、三方门禁、交付摘要、中文提交建议与分级证据诊断） |
| GET | `/api/tasks/:taskId/candidates/:candidateId/diff` | `file`、`requirementVersion` | 按受控候选 ID 读取相对于冻结基线的真实封存 Unified Diff，可选按安全相对路径过滤单文件 |
| GET | `/api/tasks/:taskId/evidences/:evidenceId` | `candidateId`、`requirementVersion`、`verificationPlanVersion` | 按受控证据 ID 读取并校验任务归属、候选/需求/方案版本绑定、符号链接、SHA-256 与脱敏内容 |

## 证据关联、安全边界与授权复核

1. **服务端严格归属与版本校验**：读取 Diff 或登记证据时，服务端校验 `taskId`、`candidateId`、`candidateDigest`、`requirementVersion` 与 `verificationPlanVersion`。跨任务、跨候选或版本错配的请求直接返回 `403`；目录穿越或未知查询参数返回 `400`。
2. **路径隔离、防符号链接与大小上限**：所有磁盘读取均经过 `readSafeEvidenceFile`，逐段使用 `lstatSync` 拒绝任何符号链接与非常规文件，再以 `realpathSync` 核验不逃逸任务证据目录，限制原始文件不超过 8MB，并核对 SHA-256 与数据库记录一致。
3. **证据损坏分级处置**：
   - **最终候选必要证据链**（`collab_report`、当前需求 `design_report`、当前最新 `test_plan` + `independent_cases`、最终候选的 `developer_report` / `candidate_diff` / 当前方案 `verification_report` / `review_report`，以及返工所依赖的上一轮失败验证或审阅退回报告）中任一项缺失、被篡改、结构不合法或为符号链接，立即撤销 `fixtureDeliveryEligible` 与编排器授权展示并输出结构化诊断。
   - **历史非必要证据**（如已被替代候选 A 的 `candidate_diff`）损坏会明确记录在证据诊断与风险提示中，但不会误伤当前有效最终候选的授权结论。
4. **四重门禁互不替代**：界面与后端均严格区分 `程序验证通过`、`硬性检查通过`、`Reviewer 同意` 与 `编排器最终授权`；程序用例通过但硬性检查失败时，不展示可交付；未执行或缺失记录明确标注缺失，不推断、不补造、不将未执行视为通过。
5. **A→B 返工审阅口径**：每个候选均展示相对于冻结基线的真实封存 Diff，绝不将两份基线 Diff 简单拼接冒充版本间差异；A→B 的变化通过真实持久化的 `minimalFailureHandoff`、修改文件集合变化与重测重审结论完整呈现。
6. **中文提交建议来源透明**：优先读取已通过 SHA-256 与结构校验的 Reviewer 审阅报告中的提交建议字段；当前封存报告未提供该字段时，基于冻结任务意图与候选元数据在本地确定性生成，并明确标注为“本地确定性生成（非 Reviewer 原始输出）”，不调用额外模型，不执行任何 Git 写入。

## 补测与刷新

- Tester 的执行轮次、输入版本必须匹配节点，封存的 `planPath`、`casesScriptPath` 必须匹配两份证据。已完成的补测轮次高于现存修订时，报告关键异常，旧方案仅作历史展示。
- 手动刷新同步选中任务的详情和审阅，分页列表仅展示未核验摘要；后台轮询不会取消主动选择。审阅失败或冲突时停用旧结论，重试先同步任务再核验审阅，二者一致后才恢复资格展示。
- 展示肯定结论前，客户端核对唯一最终候选与交付摘要的标识、轮次、摘要和需求版本，确认同一测试计划的验证、硬检查、独立审阅及编排器授权指向匹配的证据。任何必需字段缺失或结论冲突均提示重新核验。客户端不授予交付权限。

## 离线复验命令

```bash
npm run typecheck
npm run build
npm test
npm run demo
npm run demo:v02a
npm run demo:v02b
npm run demo:v02c
git diff --check
```

浏览器测试默认将临时数据库、临时 Git 仓库、临时证据与截图写入临时目录；仅当显式设置下列环境变量时才更新文档截图：

```bash
UPDATE_SOLOFORGE_SCREENSHOTS=1 node --test dist/test/browser/workbenchReviewBrowser.test.js
```

对应自动化测试文件：

- `test/workbench/workbenchReviewService.test.ts`：覆盖 AC01～AC09、AC11、AC12 的服务层与持久化回归。
- `test/workbench/workbenchReviewApi.test.ts`：覆盖鉴权、只读方法限制、参数白名单、列表精简、跨任务/跨候选/跨版本拦截与损坏撤销。
- `test/browser/workbenchReviewBrowser.test.ts`：真实 Chrome 桌面（1440×980）与 390px 窄屏交互、键盘导航、快速切换防串扰、刷新恢复、特殊字符安全渲染、零副作用与零控制台错误验证。

## 当前限制

- 仅支持只读审阅，不包含 V03-B3 人工裁决提交、任务取消或恢复执行操作。
- 不接入真实业务仓库执行、真实模型/CLI 探测、后台守护、飞书通知或 Git 远端交付。
- `realDeliveryAuthorized` 在本轮固定为 `false`。
