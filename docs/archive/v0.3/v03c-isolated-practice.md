# V03-C · 隔离项目端到端演练与本地待推送预览

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

## 1. 本轮范围与模式边界

V03-C 在不破坏既有 `offline_mock_fixture` 默认离线演练模式、不新建第二套状态机、不进入 `v0.4` 的前提下，新增显式可选的执行模式 `isolated_project_practice`：

| 维度 | `offline_mock_fixture`（默认，保持兼容） | `isolated_project_practice`（V03-C 隔离项目演练） |
| --- | --- | --- |
| 登记仓库只读性 | 只用于档案与基线绑定 | 从冻结基线 HEAD 建立无远端临时副本，不修改登记仓库 |
| 需求输入 | 固定内置 `deliveryFilter` 虚构样例 | 冻结用户真实自然语言需求并驱动 Design 定位目标入口 |
| 角色执行来源 | 离线 Mock 角色替身 | 离线角色替身（不启动真实 CLI，不调用付费模型） |
| 目标仓库脚本 | 不执行 | **明确不执行**（`repositoryScriptExecutionAuthorized = false`） |
| 程序验证方式 | Node.js 干净副本验证器 | SoloForge 受控本地 `Vite (configFile: false, envFile: false, server.fs.strict: true) + @vitejs/plugin-vue + Playwright (Chrome 沙箱开启) + loopback 模拟 API` 在干净重放副本上运行真实页面断言 |
| 交付边界 | 本地离线交付摘要 | 本地待推送预览（拟建新分支预览、候选 A/B 补丁与中文提交建议），`realDeliveryAuthorized` 固定为 `false` |

### v0.3.1 需求边界

本演练只支持给投递记录增加“只看结果不确定”的筛选。离线规则按完整语句识别，不支持任意自然语言开发。可以明确指定“刷新后仅保留在 URL”或“刷新后仅保留在浏览器本地存储”。未指定方式时再请求本地裁决，恢复执行时核对冻结版本和裁决选项。

“只筛选发送成功的记录，排除结果不确定和失败的记录”以及否定、冲突、未知附加目标均按 `design_not_ready` 停止，不生成候选。等待裁决、拒绝需求和设计完成均先结算执行时间，超时优先停止，人工等待本身不计入执行耗时。

## 2. 最小权限、沙箱安全与未核验项披露

- **不修改原始仓库与写前安全校验（P1-1）**：所有编辑、补丁重放和浏览器验证均在受控临时目录的无远端 `git clone --no-hardlinks --no-checkout` 隔离副本中执行。写入隔离副本前统一经 `safeWriteIsolatedFile()` 逐级校验父目录与目标文件符号链接、`realpath` 边界及路径策略，拒绝越界逃逸与覆盖已有同名测试/模块文件（`wx` 原子创建）。
- **不执行目标仓库脚本与严控浏览器沙箱（P1-2）**：不运行目标仓库 `package.json` 中的脚本，不安装依赖。验证阶段始终保持 Chrome 沙箱启用（禁止 `--no-sandbox`，沙箱启动失败即阻断）；Vite 启用 `configFile: false`、`envFile: false`、空 `envDir`、独立 `cacheDir`、`css.postcss.plugins: []`、`esbuild.tsconfigRaw` 与 `server.fs.strict: true` 最小白名单，拒绝加载目标仓库 `postcss.config.* / vite.config.* / .env*` 等可执行或敏感配置；Playwright 上下文级拦截全部 HTTP、弹窗（`popup`）、Worker 与 WebSocket 外联并完整记录，隔离能力不足时明确阻断。
- **路径白名单、补充约束与保护路径（P1-4）**：通过 `src/workspace/pathPolicy.ts` 统一支持 glob 模式、`forbiddenPaths`、保护路径与任务补充 `constraints`（例如限定只改 `web/App.vue` 即自动禁止新增 `test/**`，且约束只能收紧、不能放宽项目权限），并贯穿执行、硬性检查与 Reviewer 审阅；Reviewer 主动审查 diff、冻结裁决与证据，测试全绿也不能覆盖违规。
- **执行与交付双节点实时项目校验（P1-5）**：在任务派发、阶段切换、交付授权与详情/审阅视图读取时，实时校验项目登记状态、Git 实体身份、当前分支、HEAD 与权限边界；项目移除登记或发生任何漂移时，立即在任务详情与审阅视图一致撤销当前交付资格（`fixtureDeliveryEligible = false`），同时完整保留历史只读证据。
- **未核验项**（在预览、详情与交付汇总中显式披露）：
  1. 未执行目标仓库自带脚本（`package.json` 中的 `typecheck / test / build`），仅由 SoloForge 受控本地工具链验证。
  2. 未调用真实付费模型或外部 CLI，严格跨模型独立性未核验；Token 与模型费用保持 `unknown`。
  3. 未执行 `git add / commit / push` 或远端写入（`realDeliveryAuthorized = false`）。

## 3. FeedRelay 隔离副本端到端链路

在已登记的无远端 FeedRelay 隔离副本（基线 `64d2156700426fdfa6e247e1d60c30c99dd8969b`，`allowedPaths = ["web/**", "test/**"]`，`forbiddenPaths = ["server/**"]`）上，提交：

> 在 FeedRelay 的投递记录里，增加“只看结果不确定”的筛选，刷新后保留选择。不要改变消息发送行为。

系统完成以下可审计链路：

1. **Design（R1）**：只读定位 `web/App.vue` 入口，识别“刷新后保留选择”存在 `url_only` 与 `local_storage` 两种持久化语义，发起本地人工裁决（不派发开发、不轮询模型）。
2. **本地人工裁决 → R2 冻结（P1-3）**：冻结后的本地裁决同时驱动开发实现与程序验收——选择 `url_only` 时断言 URL 写入与跨独立上下文分享；选择 `local_storage` 时断言不写 URL、同上下文刷新保留且独立新上下文不继承；两种模式清除后刷新均显示全部记录；不匹配补丁或不支持选项均被拒绝。
3. **Tester 独立出题**：封存 `plan.json` 与独立浏览器用例脚本 `independent-cases.mjs`（按冻结裁决覆盖 AC-1..AC-4）。
4. **Develop 候选 A → Verify 候选 A**：干净副本重放补丁后在真实浏览器运行用例，AC-3 真实失败（取消筛选刷新后旧筛选复活），产出最小失败交接（不含测试源码）。
5. **Rework Develop 候选 B → Verify 候选 B（P2-1）**：根据 AC-3 失败交接修复实现；当路径策略同时允许 `web/**` 与 `test/**` 时，抽出真实实现模块 `web/uncertain-filter.ts` 由 `web/App.vue` 引入，并按 NodeNext 规则使用 `../web/uncertain-filter.js` 导入同一实现，生成配套测试 `test/uncertain-filter.test.ts`（当 `constraints` 限定仅改 `web/App.vue` 时则内联实现、绝不新增 `test/**`）；干净副本重放通过，AC-1..AC-4 与硬性检查全通过。
6. **Fresh-Session Review**：独立会话只读审阅候选 B 的 diff、冻结裁决、补充约束与程序验证证据并批准，写入建议中文提交信息 `feat: 支持筛选结果不确定的投递记录`。
7. **本地待推送预览与状态同步（P1-6 / P2-2）**：展示候选 B 差异、冻结基线、拟建目标新分支（`soloforge/...`，仅预览不自动创建/推送）、返工原因（AC-3）、未核验项与 `realDeliveryAuthorized = false`。演练脚本分离 Designer/Reviewer 连接与会话目录变量、服务端返回 `/favicon.ico` 204 消除 404 且绝不忽略任何控制台或资源错误；前端在 `recovery.inFlight` 期间保持轮询并在退出时同步刷新审阅视图，消除 `ready_for_delivery` 与 `fixtureDeliveryEligible` 的短窗口不同步。

验证页在本机提供 CSS 所需的样式接口，不加载 Vite 热更新客户端。验证器、专项测试和演练脚本均显式开启 Chromium 沙箱并检查实际启动参数。正常页面的 AC-4 必须没有 WebSocket、外联、弹窗、资源或控制台错误。演练脚本遇到阻断或失败会报告停止原因。

同一条允许范围内可列出多个路径，独立的范围限制取交集，禁止和保护路径优先。例如“仅允许修改 web/**，test/** 保持不变”只能生成内联实现。无法解析或无法证明有有效交集的范围会阻断创建。专项测试和演练脚本只将新增的模块和配套测试复制到临时目录，用 SoloForge 的 TypeScript 按 NodeNext 编译后运行，检查实际通过数，拒绝空跑或跳过。

## 4. P3 窄屏布局修复

修复 `web/src/style.css` 中第 11 行 `.summary-grid` 规则位于 `@media(max-width:980px)` 之后导致窄屏仍按三列渲染的问题：补充媒体查询覆写 `@media(max-width:980px){.summary-grid{grid-template-columns:minmax(0,1fr)}}`，并通过浏览器回归测试直接断言桌面 `1440×980` 为 3 列、窄屏 `390×844` 为 1 列且横向溢出 `<= 1px`。

## 5. 独立复核最短步骤

```bash
# 1. 类型检查与全量构建测试（含 V03-C 自动化回归与 P3 布局断言）
npm run typecheck
npm test

# 2. 对真实 FeedRelay 隔离副本运行严格端到端演练脚本（不修改原始仓库）
node scripts/v03c-e2e-practice.mjs \
  --source /Users/lianchengwuyou/Downloads/codex-project/feedrelay \
  --baseline 64d2156700426fdfa6e247e1d60c30c99dd8969b \
  --output /tmp/soloforge-v03c-e2e-out
```

脚本会校验原始 FeedRelay 仓库前后 `HEAD` 与 `git status --porcelain` 零变更、验证候选 A/B 补丁在干净基线副本上通过 `git apply --check`、验证桌面与 `390px` 布局列数及溢出，并将脱敏汇总与截图输出到 `--output` 目录（不会写入源码仓库）。

<a id="v03-acceptance"></a>

## 6. v0.3 本地工作台离线验收

2026-12-26，基于 SoloForge `4c9087b` 及本次执行来源修复，使用 Node.js 24.14.1 和 npm 11.11.0。FeedRelay 基线见第 5 节。

| 检查 | 实测结果 |
| --- | --- |
| 项目、角色与任务 | 类型检查和构建通过。全量 375 项通过，零跳过，覆盖角色配置与单次覆盖、幂等创建、审阅、裁决、取消、恢复与回环请求防护。 |
| 执行来源 | 两种模式的预算来源、回退建议、详情标题和正文一致。封存建议优先，缺少可信任务绑定的回退草案不推断模式。 |
| 筛选与返工 | 网页裁决选择仅保留 URL，候选 A 仅 AC-3 失败。B 通过筛选、刷新与新窗口保留、清除后恢复全部、无发送副作用四项检查。两个补丁均能重放，B 配套测试通过。 |
| 刷新与恢复 | 等待裁决、运行中和完成后刷新，创建、裁决、恢复请求各一次。模拟审阅请求中断后隐藏旧摘要，重试恢复。完成及重试后均为 1 个任务、1 个裁决、2 个候选、8 次执行尝试、41 个事件。 |
| 浏览器 | 1440×980 和 390×844 下核对标题、正文及布局。正常演练未记录控制台或 HTTP 错误，主动注入的审阅失败单独核对。 |

项目脚本可复现基线演练。刷新和故障注入为额外专项复验。验收仅覆盖模拟数据与渠道、离线角色和受控副本上的本地待推送预览。未运行 FeedRelay 自带脚本、调用真实模型或推送。v0.2 严格跨模型结论不变。
