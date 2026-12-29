# V05-C：第二仓库复用与多技术栈隔离验证

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

**2026-12-29 独立离线验收通过。** 基线为 `5b215af` 加工作区未提交改动，包含未跟踪的夹具与测试。主线程与独立验收者分别复制 294 个文件并核对摘要。角色和确认操作使用模拟输入，工作台、SQLite、浏览器、测试命令及临时 Git 裸库均实际运行。未调用真实模型、余额接口或通知服务，未向真实远端推送。

## 终验记录

| 检查 | 结果 |
| --- | --- |
| 初版验收清单 | 8 组错配均在开发前阻断。旧版已错误通过的任务重开后，绑定失效，无法恢复或交付。人工裁决产生的后续版本按对应版本记录核对。 |
| Python 必测项 | 正常候选的 3 个用例均实际执行成功。全跳过、部分跳过、基线跳过、必测项删除、空套件、等数改名和预期失败均无法交付，其中 6 组命令退出码为 0。 |
| 工作台 | 1440px 与 390px 覆盖未指定目标、指定临时裸库和交付后重开。仅允许只读核对，未出现执行或重推控件。12 组异常响应均被拒绝。 |
| 双仓记录 | 每项任务在重开 SQLite 后只有一条交付记录。两个裸库各新增一个分支，主分支不变，提交的唯一父节点与冻结基线一致。重新克隆后回归通过。 |
| 权限与重推 | 12 组宿主策略符合预期。回环假远端即使在允许名单内也收到 0 次连接。核查后重推沿用同一提交，撤销指纹授权或清空命令证据后均拒绝重推。 |

Node.js 24.14.1、npm 11.11.0、Git 2.53.0、Python 3.14.3。类型检查与前后端构建通过，项目全量 620/620，独立专项 9/9，余额哨兵自测 82/82，去重计数为 1。最近任务列表随后将执行模式标注为“离线 Mock 演练”，该文案调整另经类型检查、构建及 9 项浏览器回归验证。

## 1. 演练边界、离线来源与脱敏原则

- **可复现的仓内离线测试来源（无本机私有目录强依赖）**：默认不再依赖本机 `~/.dsh/...` 私有安装目录，改为使用仓库内置的干净离线快照 [test/fixtures/dsh-balance-sentinel](../../../test/fixtures/dsh-balance-sentinel)（`dsh-balance-sentinel@0.1.6`，MIT 协议，19 个文件）及清单 [manifest.json](../../../test/fixtures/dsh-balance-sentinel/manifest.json)。每次测试启动前由 `verifyBalanceSentinelFixtureManifest()` 严格校验清单版本（`0.1.6`）、`package.json` 一致性、文件列表及全部 19 个文件的 SHA-256 摘要，缺文件、版本不符或单字节篡改均立即抛错，**禁止静默跳过**。
- **隔离副本与源目录零改动**：每次演练仅从已核验快照复制到 `os.tmpdir()` 临时目录并初始化独立 Git 仓库与临时裸远端，执行前后逐文件比对源快照 SHA-256 清单确认零改动。
- **离线角色与交付范围**。通用入口 `runV02CFourRoleTask({ projectProfileRun })` 使用离线替身，记录 `sourceMode: "mock"`、`simulated: true`、`verifiedUpstreamModel: null`。预检拒绝与 `external` 混用、声明真实交付权限或使用监督交付模式。工作台全程保持 `realDeliveryAuthorized: false`。默认执行返回 `403 offline_drill_delivery_forbidden`。
- **本地演练例外**。仅测试宿主可在 `local_bare_test_remote` 模式下配置 `allowedBareRemoteRoot` 和 `localProfileDrills`，将任务 ID 绑定至临时目录内指定裸库的指纹。工作台请求不能授予此权限。演练沿用通过验收的任务与候选，使用 HTTP 模拟确认，未采集真实用户签名。测试核对新分支提交的父节点等于冻结基线、提交树等于验收树。
- **全程离线隔离**：全部余额查询与通知均使用模拟余额源、假通知器与可控时钟；每个验证/测试子进程均注入独立临时 `DSH_HOME`、`HOME` 与 `TMPDIR`，不访问真实余额接口、不发送真实通知、不调用付费模型、不推送真实网络远端。
- **脱敏演练证据留存**：两次演练的需求、验收项、命令、模拟确认请求、候选与提交摘要摘录见 [docs/examples/v05c-sanitized-drill-evidence.json](../../examples/v05c-sanitized-drill-evidence.json)（不含任何个人路径、密钥或凭据）。
- **零仓库名硬编码**：SoloForge 核心代码（`src/verification/projectProfileVerifier.ts`、`src/workbench/server.ts`、`src/orchestration/fourRole/orchestrator.ts`、`src/orchestration/fourRole/runner.ts`、`src/delivery/gitDeliverer.ts`）不包含按仓库名编写的分支。

## 2. 复用能力与安全门禁改动总览

| 编号 | 模块 | 改动说明 |
| --- | --- | --- |
| 1 (P1) | `src/orchestration/fourRole/runner.ts`、`src/orchestration/fourRole/types.ts`、`src/workspace/pathPolicy.ts` | 将项目档案验证器接入通用四角色执行入口 `runV02CFourRoleTask`（`projectProfileRun`）；采用诚实离线 Mock 角色替身，禁止伪造 `real_cli` 模型身份与交付授权，新建与续跑均要求显式 Reviewer，缺失或无效的审阅决定不能通过。角色只接收档案副本，验证前重新读取冻结快照。 |
| 2 (P1) | `src/storage/stateTypes.ts`、`src/orchestration/fourRole/orchestrator.ts`、`src/orchestration/v02cAuthorization.ts`、`src/orchestration/v02cRecovery.ts`、`src/workbench/evidenceValidator.ts`、`src/delivery/gitDeliverer.ts` | 新增 `profile_verification_evidence` 证据类型，并在 `commitVerification`、候选授权（`authorizeCurrentCandidate`）、恢复审计（`inspectTaskRecovery`）、证据审计（`auditTaskEvidences`）及交付器（`evaluateContext` 与 `verifyMidDeliveryInvariants`）中强绑定项目档案证据、`verifiedCandidateTreeSha`、候选标识与冻结 `baselineSha`；缺失、篡改、基线不符、树 SHA 不一致或交付中途篡改均立即阻断交付。 |
| 3 (P1) | `src/verification/projectProfileVerifier.ts` | 证据必须逐槽匹配冻结命令、可执行文件与参数，且每条命令均须确认正常退出、退出码为零。每条档案命令（`typecheck` / `build` / `test`）及 `independent_cases` 结束后立即执行逐文件 SHA-256、Git 文件模式（`100644` / `100755`）、符号链接与 `git write-tree` SHA 完整性核验；发现任何改写立即标记 `postCommandMutationDetected = true`、`mutatingStep` 并中止后续命令，防止后续命令恢复文件掩盖变更。 |
| 4 (P1) | `test/helpers/v05cSecondRepoFixture.ts`、`test/delivery/v05cSecondRepoReuse.test.ts` | 逐步断言 `30→10→8→2→失败→重启→失败→30→30` 全序列的状态、余额有效性、通知类型、中文标题/正文内容、严格顺序（`warn → critical → recovered`）及总次数（3 次），并补齐“预警状态查询失败误发恢复通知”的缺陷反例回归。 |
| 5 (P2) | `src/orchestration/fourRole/report.ts`、`src/workbench/evidenceValidator.ts`、`src/orchestration/fourRole/runner.ts` | 支持动态验收项数量（如 3 项 / 5 项 AC），同时在 `isV02CFourRoleReport` 与 `validateRegisteredEvidence` 中严格核对冻结验收清单、`review_report` 与 `collab_report` 逐条一致，拒绝缺项、重复项、乱序/多出项与状态错配（`collab_report_criteria_mismatch`）。 |
| 6 (P2) | `test/fixtures/dsh-balance-sentinel/`、`test/helpers/v05cSecondRepoFixture.ts` | 仓内固定 `dsh-balance-sentinel@0.1.6` 离线快照及 `manifest.json` 摘要清单，默认不依赖 `~/.dsh`，校验版本与全文件 SHA-256，异常直接失败不静默跳过。 |

## 3. 双仓交付演练的项目档案

| 维度 | 第二仓库：余额哨兵（`dsh-balance-sentinel@0.1.6` 离线快照副本） | 第三仓库：最小 Python 3 仓库（`quota-guard`） |
| --- | --- | --- |
| 技术栈（只读检查结果） | `["nodejs"]`，`manifestPath: "package.json"`，`packageManager: "unknown"` | `["python"]`，`manifestPath: "pyproject.toml"`，`packageManager: "unknown"` |
| 确认命令（`commands`） | `typecheck: null`, `build: null`, `test: "node scripts/selftest.mjs"` | `typecheck: null`, `build: "python3 -B -m py_compile quota_guard/guard.py tests/test_guard.py"`, `test: "python3 -B -m unittest discover -s tests -p test_*.py"` |
| 允许路径（`allowedPaths`） | `["lib/**", "scripts/**"]` | `["quota_guard/**", "tests/**"]` |
| 禁止路径（`forbiddenPaths`） | `[".git/**", "package.json", "index.js"]` | `[".git/**", "pyproject.toml"]` |
| 动态验收项数量 | 5 项（`AC-1..AC-5`） | 3 项（`AC-1..AC-3`） |
| 候选改动性质 | 新增隔离回归脚本 `scripts/verify-query-failure-recovery.mjs`，验证查询失败与重启恢复状态机 | 修复基线 `quota_guard/guard.py` 在 `remaining=None` 时误发恢复通知的缺陷并新增 `tests/test_query_failure.py` |

## 4. 余额哨兵逐步通知断言序列（`warn: 20, critical: 5`）

在独立 `DSH_HOME`、模拟余额源、假通知器与可控时钟下，独立用例脚本对真实 `lib/balance.js` 与 `lib/state.js` 逐步核验：

| 步骤 | 输入事件 | `alert.level` | `balance.ok` | 本步通知类型与精确标题 | 累计通知数 |
| --- | --- | --- | --- | --- | --- |
| 1 | `30 CNY` | `normal` | `true` | 无 | `0` |
| 2 | `10 CNY` | `warn` | `true` | `warn`：`余额哨兵 · DeepSeek 余额预警：¥10.00，低于 ¥20.00` | `1` |
| 3 | `8 CNY` | `warn` | `true` | 无 | `1` |
| 4 | `2 CNY` | `critical` | `true` | `critical`：`余额哨兵 · DeepSeek 余额告急：¥2.00，低于 ¥5.00` | `2` |
| 5 | 查询失败（`network`） | `critical` | `false` | 无（严禁误发恢复） | `2` |
| 6 | 重启（`saveState → loadState`） | `critical` | `false` | 无（磁盘恢复保持告警态） | `2` |
| 7 | 重启后查询失败（`http-503`） | `critical` | `false` | 无（严禁误发恢复） | `2` |
| 8 | 冷却后 `30 CNY` | `normal` | `true` | `recovered`：`余额哨兵 · DeepSeek 余额已恢复：¥30.00` | `3` |
| 9 | 再次 `30 CNY` | `normal` | `true` | 无（严禁重复恢复） | `3` |

同时包含独立反例回归：向候选 `lib/balance.js` 注入“处于 `warn` 状态遇到查询失败时误切回 `normal` 并排队发送 `recovered`”缺陷后，即便项目自带去重脚本通过，独立验收用例 `case-ac2-warn-query-failure-no-false-recovery` 仍准确捕获并阻断任务通过与交付。

另有两组跨重启回归。冷却到期遇到查询失败时，已排队的恢复通知必须等待有效读数，恢复后只发一次。上一轮已送达、下一轮告警发送失败时，第二轮即使重启后余额回升也不应发送恢复。候选脚本和独立用例均须能捕获这两种故障。

## 5. 反例与回归矩阵

均由 [test/delivery/v05cSecondRepoReuse.test.ts](../../../test/delivery/v05cSecondRepoReuse.test.ts) 与 [test/helpers/v05cSecondRepoFixture.ts](../../../test/helpers/v05cSecondRepoFixture.ts) 自动化覆盖：

| 对应返工项 | 回归与反例覆盖 |
| --- | --- |
| Item 1 | `runV02CFourRoleTask({ projectProfileRun })` 双技术栈端到端跑通；验证角色尝试均为 `mock` 且 `verifiedUpstreamModel = null`；预检拒绝伪造 `realDelivery: true` / `supervised_delivery`；角色修改档案不影响冻结验证，缺失 Reviewer 或返回空决定均拒绝；未指定裸库指纹的离线演练被 `GitDeliverer` 以 `403 offline_drill_delivery_forbidden` 阻断 |
| Item 2 | 同一四角色任务通过工作台模拟确认，拒绝未确认与错配目标，重复提交返回原 SHA。两个项目各自交付到临时裸库，远端树 SHA 严格等于 `verifiedCandidateTreeSha`；反例覆盖命令记录清空或退出失败后重算摘要、档案证据文件缺失、内容篡改、`verifiedCandidateTreeSha` 篡改（含重签数据库摘要）、交付中途篡改（`409 delivery_snapshot_changed`）、冻结 `baselineSha` 不一致，全部阻断 |
| Item 3 | `build` 改写候选文件且 `test` 试图恢复时，验收器在 `build` 后立即失败并确认 `test` 从未执行；仅修改文件可执行位（`chmod 0o755`，`100644->100755`）被立即检出；`independent_cases` 新增文件被检出；禁止路径 `pyproject.toml` 被修改拦截；shell 元字符与解释器拒绝；核心代码零仓库名硬编码 |
| Item 4 | 逐步断言 `30→10→8→2→失败→重启→失败→30→30` 通知类型、精确标题/正文、顺序与次数；预警态查询失败误发恢复通知反例被 AC-2 独立用例拦截，过期恢复与跨轮误发反例分别由 AC-3 和 AC-4 双重检查 |
| Item 5 | 5 项 AC 与 3 项 AC 动态报告均通过；`isV02CFourRoleReport` 拒绝缺项、重复项、乱序项与多出项；`validateRegisteredEvidence` 拒绝 `collab_report` 与 `review_report` 逐条结果不一致（`collab_report_criteria_mismatch`） |
| Item 6 | 默认来源指向仓内 `test/fixtures/dsh-balance-sentinel`（不含 `.dsh` 私有路径）；清单版本错误、文件单字节篡改、清单缺失均立即抛错，不静默跳过 |

## 6. 可复现验证命令

v0.5 离线收尾时，仓内 0.1.6 测试副本做了两处本地适配。`lib/localapi.js` 增加监听就绪和失败通知，默认桥接端口保持不变。`scripts/selftest.mjs` 使用系统分配的回环端口，增加 B0 双实例隔离检查，原有 82 项全部保留。清单仍校验 19 个文件，当前[演练样例](../../examples/v05c-sanitized-drill-evidence.json)对应适配后的候选树。上文的 82/82 为适配前记录。

```bash
npm run typecheck
npm run build
SOLOFORGE_PRINT_DRILL=1 node --test dist/test/delivery/v05cSecondRepoReuse.test.js
node --test --test-concurrency=3 dist/test/delivery/v05*.test.js dist/test/browser/v05*.test.js
npm test

# 独立 DSH_HOME / HOME 下只读运行仓内余额哨兵 selftest（83 项全离线）
TMP_DSH=$(mktemp -d)
HOME="$TMP_DSH" DSH_HOME="$TMP_DSH" node test/fixtures/dsh-balance-sentinel/scripts/selftest.mjs
HOME="$TMP_DSH" DSH_HOME="$TMP_DSH" node test/fixtures/dsh-balance-sentinel/scripts/verify-dedup.mjs
rm -rf "$TMP_DSH"
```

设置 `SOLOFORGE_PRINT_DRILL=1` 时，专项测试输出两行以 `V05C_EVIDENCE ` 标记的 JSON，按 Node.js、Python 顺序记录。每次创建独立临时仓库，基线、指纹和提交标识可能不同，应在同一次运行中比较各环节绑定。

[脱敏演练记录](../../examples/v05c-sanitized-drill-evidence.json)摘自独立专项。确认请求由测试脚本模拟，只对本次临时裸库生效。
