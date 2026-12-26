# v0.3.1 工程治理

起点为 `7d11618`。v0.3 的验收只覆盖指定离线场景。治理阶段不改变数据库、证据格式、付费调用或交付权限，不启动 v0.4。

## 范围

V031-A、C、D 已完成开发自检，待独立复核。V031-B 的列表、单行故障隔离与其余接口健壮性尚未完成。V031-E 在所有治理项完成后独立复验。

2026-12-26 在干净副本使用 Node.js 24.14.1 和 npm 11.11.0 自检。旧代码上的三个反例均失败。修改后前后端类型检查、构建与 379 项测试通过，零跳过，包含原有 375 项和新增 4 项。FeedRelay 基线 `64d2156` 的候选 A 仅 AC-3 失败，B 通过 4/4，两份补丁可重放。1440px 三列、390px 单列，控制台、HTTP 和请求失败均为零。该结果仅覆盖离线演练，未核验严格跨模型独立性。

## 本轮回归

| 项目 | 修复前 | 本轮应满足 |
| --- | --- | --- |
| 需求识别 | 否定目标也能触发筛选演练 | 逐句检查目标和持久化要求。矛盾或无法识别时阻断，不创建裁决或候选。授权时重新核对原文和已生效的裁决 |
| 创建响应丢失 | 第二个标签页恢复后，原页面重试又发起一次创建 | 复用同一个提交键，原页面找回原任务。收到残缺响应时保留键，不再创建第二个任务 |
| 设计超时 | 已超预算仍能进入等待裁决 | 三种设计出口都先结算。超时不派发后继，取消及未确认退出仍按原规则处理 |

## 模块边界

- `src/taskOrchestrator.ts` 保留调用入口。`src/orchestration/attemptCompletion.ts` 持有完成事务，先调用 `completionValidation.ts` 校验证据，再写入尝试、候选和事件，最后由 `completionDispatch.ts` 派发后继。同一事务内任意一步失败应整体回滚。
- `reportValidation.ts` 校验报告内容，`evidenceAudit.ts` 核查磁盘证据与上游关联。取消、授权、恢复各自独立，V02-C 保留专用的授权与恢复条件。`stageBudget.ts` 区分模拟耗时与实际执行耗时。
- `src/isolatedWorkspace.ts` 管理仓库身份、隔离副本和文件操作。`src/scenarios/isolated.ts` 连接编排器与场景实现，`src/scenarios/feedrelay/` 管理需求、入口定位、设计、测试计划、补丁、开发、验证和评审。旧入口 `src/v03cIsolatedPractice.ts` 仅提供兼容导出。
- `shared/contracts/` 是配置、任务、审阅和预算的前后端公共定义。`src/workbenchContracts.ts` 检查后端领域类型能否满足公开响应。编译期检查不覆盖全部运行时 HTTP 输入。共享序列化保持历史摘要与任务指纹算法。
- `test/helpers/` 复用临时仓库、连接、任务数据、CLI、浏览器及 HTTP 辅助函数。测试侧保留独立的摘要计算，不调用生产函数生成预期值。

## 复验步骤

使用项目要求的 Node.js 版本和锁文件依赖，在 SoloForge 根目录执行以下命令。浏览器用例需本机 Chrome 或 Chromium，跳过项单独报告。

```sh
npm run typecheck
npm test
node --test --test-name-pattern=V031 dist/test/v03cIsolatedPractice.test.js dist/test/workbenchTaskBrowser.test.js
git diff --check
```

按 [V03-C 操作说明](v03c-isolated-practice.md) 复验冻结基线。记录候选 A 的 AC-3 失败、B 的四项通过、补丁重放结果、桌面与窄屏布局、浏览器异常及原仓库状态。不得使用真实模型、目标仓库脚本或真实交付。

## 后续验收

- 同一项目 10 条等待裁决任务，列表服务层三次取中位数。原基线约 1960ms，目标 200ms 以内。列表未核验时不展示肯定性交付资格，执行前仍须实时核验。
- 一行异常配置不影响其他任务查询，异常任务只读、不可执行，保留原数据。
- HTTP 成功响应缺字段、错误 JSON、超时与断开均有明确结果。写入结果未知时保留原提交键。
- 运行 `npm run typecheck`、`npm test` 和 [FeedRelay 复验](v03c-isolated-practice.md)，检查原有 375 项测试、新增反例、桌面与窄屏。保持真实交付关闭。
