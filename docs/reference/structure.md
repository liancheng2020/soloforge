# 工程结构

从用户操作找代码时，先找对应入口，再沿下表进入实现。目录按职责组织。命令、报告、数据库和接口中的旧版本标识属于兼容协议，迁移文件时保留。

## 执行路径

| 职责 | 入口与边界 |
| --- | --- |
| 命令行 | [cli.ts](../../src/cli.ts) 分派命令，[taskCli.ts](../../src/taskCli.ts) 负责持久化任务命令。构建后的入口仍为 `dist/src/cli.js` |
| 工作台 | [server.ts](../../src/workbench/server.ts) 管理本地 HTTP、安全校验和服务生命周期。[projects.ts](../../src/workbench/projects.ts) 负责登记、检查与存储项目 |
| 任务 | [taskBindings.ts](../../src/workbench/taskBindings.ts) 校验输入和持久化绑定。[taskService.ts](../../src/workbench/taskService.ts) 创建、调度、控制和恢复任务 |
| 角色 | [config](../../src/config/) 管理配置与快照。[roles](../../src/roles/) 管理执行策略、模型身份和角色输出。[adapters](../../src/adapters/) 负责进程、协议解析和工具诊断 |
| 编排 | [taskOrchestrator.ts](../../src/orchestration/taskOrchestrator.ts) 管理通用状态转换。单执行者、三角色、封存方案和完整四角色分别由 [runner](../../src/orchestration/runner.ts)、[collabRunner](../../src/orchestration/collabRunner.ts)、[sealedPlan](../../src/orchestration/sealedPlan/) 和 [fourRole](../../src/orchestration/fourRole/) 实现 |
| 隔离与验证 | [workspace](../../src/workspace/) 负责文件边界、差异、重放。[verification](../../src/verification/) 执行独立验证。[scenarios](../../src/scenarios/) 保存样例与特定场景行为 |
| 数据 | [stateStore.ts](../../src/storage/stateStore.ts) 管理 SQLite 连接、事务和读写。[migrations.ts](../../src/storage/migrations.ts) 保存迁移定义，[rowDecoders.ts](../../src/storage/rowDecoders.ts) 对读取结果做运行时校验 |
| 审阅 | [reviewService.ts](../../src/workbench/reviewService.ts) 汇总 [证据审计](../../src/workbench/evidenceValidator.ts)、[候选](../../src/workbench/candidateReview.ts)、[验收矩阵](../../src/workbench/criteriaMatrix.ts) 和 [时间线](../../src/workbench/reviewTimeline.ts) |
| 通知与交付 | [notifications](../../src/notifications/) 管理本地待办通知、派发与核查。[delivery](../../src/delivery/) 单独控制交付权限、Git 写入和结果核销 |

## 四角色与程序验证

[runner.ts](../../src/orchestration/fourRole/runner.ts) 加载或冻结配置，核对租约、预算和取消状态，分派阶段并封存[最终报告](../../src/orchestration/fourRole/finalizeReport.ts)。每个阶段通过 [orchestrator.ts](../../src/orchestration/fourRole/orchestrator.ts) 提交结果，状态转换与证据写入保留在同一事务内。

| 阶段 | 执行 | 事务内复核与推进 |
| --- | --- | --- |
| 设计 | [designStage](../../src/orchestration/fourRole/designStage.ts) | [commitDesign](../../src/orchestration/fourRole/commitDesign.ts) |
| 独立出题 | [planStage](../../src/orchestration/fourRole/planStage.ts) | [commitTestPlan](../../src/orchestration/fourRole/commitTestPlan.ts) |
| 开发 | [developStage](../../src/orchestration/fourRole/developStage.ts) | [commitDevelop](../../src/orchestration/fourRole/commitDevelop.ts) |
| 程序验证 | [verifyStage](../../src/orchestration/fourRole/verifyStage.ts) | [commitVerification](../../src/orchestration/fourRole/commitVerification.ts) |
| 审查 | [reviewStage](../../src/orchestration/fourRole/reviewStage.ts) | [commitReview](../../src/orchestration/fourRole/commitReview.ts) |

## 数据契约与前端

- [shared/contracts](../../shared/contracts/) 定义前后端共用的数据结构。[src/contracts](../../src/contracts/) 保存执行器和历史报告的领域类型及校验器，[types.ts](../../src/types.ts) 保留原有导出面。
- [workbenchApi.ts](../../web/src/workbenchApi.ts) 封装请求，[workbenchResponses.ts](../../web/src/workbenchResponses.ts) 在数据进入界面前校验响应，[notificationResponses.ts](../../web/src/notificationResponses.ts) 处理通知和送达回执。
- [components](../../web/src/components/) 管理交互和可访问性。[display](../../web/src/display/) 统一日期、SHA、用量、裁决和交付展示。授权决定仍在后端。

## 测试与构建

[测试入口](../../scripts/test.mjs) 从 `test/` 递归发现 `*.test.ts`，排除 `fixtures/`，映射到对应的编译文件。缺少编译文件时失败。使用 `npm test` 从源文件重建后执行，默认并发度为 3。

| 目录 | 覆盖范围 |
| --- | --- |
| [execution](../../test/execution/) | CLI、身份、权限、计费、协议、进程与协作 |
| [orchestration](../../test/orchestration/) | 状态机、租约、封存、取消、恢复、预算和交接 |
| [workbench](../../test/workbench/) | 项目、配置、任务 API、审阅与隔离演练 |
| [browser](../../test/browser/) | 真实浏览器操作、桌面和窄屏布局 |
| [notifications](../../test/notifications/) | 本地发件箱、派发、重启恢复与飞书替身 |
| [delivery](../../test/delivery/) | 工作台交付、故障演练和双仓复用 |
| [helpers](../../test/helpers/) 和 [fixtures](../../test/fixtures/) | 共享准备工具、固定快照和校验清单 |

测试根目录保留跨进程启动的 CLI 替身和 worker。新增混合浏览器套件时同步维护 `mixedBrowserSuites`。离线回归中的仓库、角色、通知与 Git 目标需保持隔离。
