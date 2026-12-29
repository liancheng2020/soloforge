# SoloForge v0.1.0

SoloForge 提供本地命令行与 Web 工作台，用于编排开发任务、验证候选改动和审阅证据。**v0.4 已完成[受监督验收](docs/v04-acceptance.md)。** [M0 验收记录](docs/v0.1-acceptance.md) · [版本路线图](ROADMAP.md)

`collab` 将三次独立的 CLI 执行串在一起：

1. Designer 只读分析任务，冻结需求和带编号的验收标准。
2. Developer 修改样例，外部验证器检查差异、运行断言并在干净副本重放补丁。
3. Reviewer 在新会话中只读审查同一候选，逐条给出结论。编排器复核证据后才决定是否通过。

**边界：** V01/V02 固定样例执行仍只支持临时虚构仓库，拒绝真实仓库路径。程序验证器不是独立 Agent。`deliveryEligible=true` 只表示该候选满足本次本地策略，不会提交或推送代码。V02-A 的 SQLite 任务持久化、依赖调度与可靠交接已通过[离线验收](docs/v02a-acceptance.md)，V02-B 四角色闭环已通过独立验收；V02-C 已通过离线验收。[四角色真实 CLI 诊断](docs/v02-diagnostic.md)已通过独立会话验证，严格跨模型验收仍受模型身份证据阻塞。发布版本仍为 `0.1.0`。

[V05-A / V05-B 离线验收](docs/v05ab-acceptance.md)已通过。人工确认、条件创建新分支和故障恢复均使用临时 Git 裸仓库验证。默认工作台仅允许预览，真实远端推送未开放。

[V05-C 第二仓库复用验证](docs/v05c-second-repo-reuse.md)已通过独立离线验收。Node.js 和 Python 演练均从四角色验收沿用同一任务、候选与冻结档案，通过工作台模拟确认后交付到各自指定的临时裸库。默认禁止离线任务交付，演练不授予真实推送权限。详见[脱敏演练记录](docs/examples/v05c-sanitized-drill-evidence.json)。

[V05-D 受控交付闭环](docs/v05d-supervised-delivery-loop.md)已通过独立离线验收，[v0.5 离线整体验收](docs/v05-acceptance.md)已收尾。M3 的真实工作台交付仍待单独授权验证。工作台已用四角色替身和临时裸库验证候选审查、人工确认、交付回写与中断恢复。受控执行与真实推送默认关闭。真实 CLI 除角色配置外，还须由可信宿主按项目显式授权脚本执行和内容外发。

[飞书提醒](docs/v03b3-controls.md#v04-b3)已在一次单独授权的隔离演练中完成定向送达、本人确认和重启续跑。默认关闭真实发送，离线预检不会联网。裁决与续跑始终在本地工作台完成。

**模式：** v0.1 实测为 `independent_session` + `supervised_degraded`，证明会话分离，不证明上游模型不同，也不提供操作系统级沙箱。默认 `strict_cross_model` 不会自动降级。示例配置关闭真实调用；离线演示无需账号或密钥。

## 运行环境与工具链

- **Node.js：** `>=22.12.0`（本轮实测环境为 macOS / Node.js `v24.14.1`；其他平台未经实测，不列为已支持。V02-A 使用内置 `node:sqlite`，在 Node `>=22.13.0` 与 `24.x` 默认可用；若在 `22.12.x` 运行需额外传入 `--experimental-sqlite`）
- **本机 Claude Code CLI 离线预检实测版本：** `2.1.351 (Claude Code)`（最低兼容要求 `>=2.0.0`）
- **本机 Codex CLI 离线预检实测版本：** `codex-cli 0.179.0`（Homebrew Cask，最低兼容要求 `>=0.100.0`）
- **包管理器与锁文件：** `npm` + `package-lock.json`
- **运行时依赖：** 无（全部使用 Node.js 标准库、`node:sqlite` 与 `node:test`）
- **开发依赖（仅用于编译与严格类型检查，安装与运行时联网分离）：**
  - `typescript`（`^5.8.0`，Apache-2.0）：严格模式 TypeScript 编译与类型检查
  - `@types/node`（`^22.15.0`，MIT）：Node.js 标准库类型声明（含 `node:sqlite` 类型定义）

## 快速开始（从干净目录复现）

```bash
# 1. 安装开发依赖（依赖安装阶段需要可访问 npm 仓库或本地缓存）
npm ci

# 2. TypeScript 严格类型检查（完全离线）
npm run typecheck

# 3. 编译并运行全量离线回归测试（含 V02-C 的 C01～C18、返工回归及外部适配器 Fake CLI 测试，不调用真实模型）
npm test

# 4. 运行 v0.1 固定样例离线演示（完全离线，在临时目录执行）
npm run demo

# 5. 运行 V02-A 持久化编排、暂停重启恢复与幂等交接离线演示（完全离线，在临时目录执行）
npm run demo:v02a

# 6. 运行 V02-B 离线四角色闭环演示（设计冻结 → 独立出题 → 候选 A 失败 → 受控返工 B → 全量重测 → 新会话独立验收；完全离线、临时目录执行）
npm run demo:v02b

# 7. 运行 V02-C 离线演示（越权阻塞、补测重审、人工裁决与恢复、无进展停止、角色额度与单阶段超时；完全离线）
npm run demo:v02c
```

演示预期：基线 1/4、候选 4/4，只有 `src/tags.mjs` 发生变化。可用以下命令查看本地运行和仓库内的脱敏示例：

```bash
node dist/src/cli.js list
node dist/src/cli.js report docs/examples/v01c2-sanitized-collab-report.example.json
```

## 真实 CLI 的准备与复核

先选择角色配置。下例只做离线预检，检查 CLI 版本、能力、权限、会话隔离和认证前提，并展示待发送的样例与费用边界。账号模式会检查专用目录的登录状态。未安装 CLI、未配置环境变量或策略不满足时，预检可能阻塞；这不影响离线演示。

```bash
node dist/src/cli.js collab \
  --designer-config docs/examples/v01c2-codex-designer-chatgpt-config.example.json \
  --developer-config docs/examples/v01b2-real-execution-config.example.json \
  --reviewer-config docs/examples/v01c2-codex-reviewer-deepseek-config.example.json \
  --preflight --disclosure
```

- 模板是严格配置，不是本机实测配置。要复现受监督策略，请先阅读[本次配置与限制](docs/v0.1-acceptance.md#策略与限制)，在 Git 忽略的 `.soloforge/` 目录中使用独立副本，不要改全局 CLI 设置或把密钥写入 JSON。
- 真实运行需对每个角色显式授权 `policy.allowRealExecution` 和 `policy.allowSendRepoContent`，核对预检后再将预检参数替换成 `--allow-real-execution`。一次 CLI 启动可能请求上游多次，预算不是硬上限。
- 可分步执行 `design`、`run --design-report` 和 `review --developer-report … --design-report …`。分步报告不能替代一份完整的 `collab` 结果。运行 `node dist/src/cli.js --help` 查看参数。

报告按 ID 保存到 `--evidence-dir`（默认 `.soloforge/runs`，不入 Git）。协作报告通过 `roles.*.reportPath` 关联三个角色报告；开发证据包含 `workspace.diff`、脱敏日志和逐阶段验证结果。用 `report` 重读历史结论，复用审查前还应检查候选是否仍然一致：

```bash
# 将变量设为本机实际报告 ID。检查需要原始报告和配套证据。
node dist/src/cli.js report "$COLLAB_ID"
node dist/src/cli.js report "$REVIEW_ID" --check-freshness \
  --developer-report "$RUN_ID" --design-report "$DESIGN_ID"
```

## 执行配置与离线预检（V01-B1 / V01-C1）

执行配置将以下 5 项独立管理（见示例 [docs/examples/v01b1-execution-config.example.json](docs/examples/v01b1-execution-config.example.json) 与 [docs/examples/v01c1-codex-reviewer-config.example.json](docs/examples/v01c1-codex-reviewer-config.example.json)）：

- **Role**：`developer` / `designer` / `tester` / `reviewer`
- **CLI Tool**：`mock`、`claude_code_cli` 或 `codex_cli`；正式配置仅接受受信任命令名（`claude` / `codex`，来自系统/NVM/Homebrew/Caskroom/npm/官方安装器等受信任安装来源，或用户在 `tool.approvedExecutablePath` 显式批准的绝对路径），始终拒绝项目目录、临时目录与全局可写目录内的同名程序；预检与执行阶段通过实际路径与文件 SHA-256/inode 绑定同一可执行程序身份，发生变化立即阻塞（`executable_identity_changed`）；Fake CLI 仅限内部测试钩子注入
- **Connection**：连接名、服务商、协议（`anthropic_messages_compatible` / `openai_responses_compatible`）、网关地址或 `baseUrlEnvVar`、认证方式和凭据环境变量名。按 CLI 所需协议选择接入地址，不按模型名称推断协议。
- **Model**：`requestedModel`、`expectedModelFamily`、`strictModelVerification` 与可选 `trustedAliasTarget`。报告分开记录 `requestedModel`、`returnedModel` 与 `verifiedUpstreamModel`，同一模型家族的不同型号（如 `gemini-2.5-pro` 与 `gemini-2.5-flash`）判定为 `alias_mismatch`；短别名（如 `pro`/`sonnet`）不得跳过一致性检查，只有显式配置 `trustedAliasTarget` 且实测匹配时方可核验通过，否则标记 `unverified_alias` 或 `alias_mismatch`；模拟模式（`fake_cli`）永不冒充真实核验或真实计费
- **Execution Policy**：`allowRealExecution`（默认 `false`）、`allowSendRepoContent`（默认 `false`）且调用侧 `explicitRealExecutionAuthorized` 默认 `false`（配置与本次调用双授权缺一不可）；开发者固定样例白名单为 `[Read, Edit]`，审查者严格限制为只读（`permissionMode: "plan"`、`allowedTools` 仅允许 `["Read"]` 子集，严禁 `bypassPermissions`）；隔离模式区分 `strict_isolated` / `supervised_degraded`；超时、取消（`AbortSignal` 贯穿离线预检与完整执行流程）及预算限制；离线预检、开发执行与独立审查共享单写入锁退出保护机制，退出无法确认时持久化阻塞锁

## 角色权限矩阵、产品设计与独立审查（V01-C1）

- **解耦的 Codex CLI 适配器**：`CodexCliAdapter` 不绑定单一业务角色，复用 `ExecutionAdapter` 与 `src/adapterCommon.ts`，支持 **Designer** 与 **Reviewer** 分别使用独立配置、提示词、隔离会话目录（`HOME` / `CODEX_HOME` / `XDG_*`）、独立凭据与独立 `--output-schema` 契约文件（`${role}-output.schema.json`）；不读写用户 `~/.codex` 配置。
- **强制角色权限矩阵（`src/rolePermissions.ts`）**：由配置校验、编排器与全部适配器（`ClaudeCodeAdapter` / `CodexCliAdapter` / `MockAdapter`）共同强制执行，不依赖提示词，不因更换工具绕过：
  - `designer`：只读分析（`plan` + `[Read]`，`--sandbox read-only`，前后快照校验零修改，违约阻塞 `designer_workspace_modified`）；
  - `developer`：仅允许修改候选工作区（`[Read, Edit]`，越界或符号链接逃逸阻断）；
  - `tester`：仅允许写入独立验证区，**当前阶段尚未实现，执行前直接拒绝**（`role_not_implemented`）；
  - `reviewer`：只读审查（`plan` + `[Read]`，`--sandbox read-only`，前后快照校验零修改，违约阻塞 `reviewer_workspace_modified`）。
- **Designer 产品设计角色（`src/designRunner.ts`）**：输入原始需求、项目指引与一次性代码基线，输出结构化需求说明、技术方案、修改范围、非目标、风险、待确认问题及带编号验收标准（`AC-1`..`AC-N`）。进入 `ready` 必须同时满足具备有效编号验收标准且不存在待确认问题（`openQuestions.length === 0`）；遇到关键歧义或遗留待确认问题时一律阻塞（`needs_clarification` / `design_needs_clarification`），禁止替用户裁决，也禁止进入后续审查（`design_not_ready`）；缺少验收标准时拒绝进入就绪态（`missing_acceptance_criteria` / `designReadiness: not_ready`）。
- **Reviewer 独立只读审查（`src/reviewRunner.ts`）**：
  - 审查前先核验开发报告 `candidateArtifact`（补丁与代码快照 SHA-256）、持久化逐条测试证据（`baseline/candidate/clean-replay-verifier.json` 的用例标识、通过状态、预期值、实际值、消息、`redactedStdout` 与汇总一致性），并在干净副本重新验证；空补丁、篡改补丁、缺失/矛盾证据均在启动审查前拒绝（`candidate_evidence_mismatch` / `clean_replay_failed`）。
  - 在全新隔离会话中仅接收已冻结需求（可选 `--design-report`）、带编号验收标准（`[AC-1]`..`[AC-N]`）、候选补丁（`workspace.diff`）与客观程序化验证结果，**绝不继承** Designer 或 Developer 的对话历史、`textResponse` 或 `actorClaim`。
  - 强制要求返回逐项验收 `criteriaResults` 且与冻结编号 1 对 1 完整对应（拒绝缺失、重复、未知编号或空证据）；任一验收项为 `fail`、`unverified` 或存在 `critical`/`high` 问题时均不得通过。
  - **上游阻断状态继承与交付资格分离**：Reviewer 报告显式记录 `developerStatus`、`developerFailureCode` 与 `deliveryEligible`；若上游 Developer 非 `passed` 或存在阻断原因（例如严格模式下 `model_unverified`、`invalid_text_response`），即便测试通过且诊断性审查给出了 `approve` 意见，最终仍继承阻断/失败（`upstream_developer_blocked` / `upstream_developer_not_passed`，`deliveryEligible: false`），`independent_session` 绝不能绕过上游严格策略。
- **统一模型身份校验、跨模型独立性与规范化候选摘要**：
  - Designer、Developer、Reviewer 统一执行 `evaluateRoleModelIdentityPolicy`：`alias_mismatch` 一律失败（`model_mismatch`）；严格模式下任何未核验身份（含 `fake_cli` 的 `simulated_unverified`）一律阻塞（`model_unverified`），不受 `independent_session` 覆盖。
  - 跨模型独立性区分不同工具（`differentTools`）、不同会话（`differentSessions`）、不同模型（`differentModels`）与不同规范模型家族（`differentModelFamilies`）。`strict_cross_model` 要求开发与审查双方均具备可信上游模型核验且分属不同规范模型家族，同模型、同家族不同名、网关别名回显或未核验模型均**拒绝通过且绝不自动降级**。
  - 新版报告使用确定性结构化规范 JSON 计算 `v2-canonical-json` 候选摘要（`candidateDigest` + `candidateDigestVersion`），并持久化完整 `frozenRequirementSummary` 与 `frozenAcceptanceCriteria`；`report <reviewId> --check-freshness`（及 `evaluateCrossReviewFreshness`）区分历史执行状态与当前可复用性，同时复核持久化测试证据一致性与上游开发状态；历史缺失字段或 `v1-legacy` 摘要报告仅允许兼容只读查看，绝不认定为当前可复用审批。

> **隔离边界说明：** 报告与预检严格区分 **CLI 权限限制**（Claude Code 的 `--bare`/`--safe-mode`/`--restricted`/`--no-session-persistence`/`--strict-mcp-config`/`--disable-slash-commands`/`--permission-prompts`，以及 Codex CLI 的 `-a never` / `--sandbox read-only` / `--ephemeral` / `--ignore-user-config` / `--ignore-rules` / `--no-subagents`）与 **操作系统级沙箱**（覆盖 CLI 执行与候选/干净副本代码验证阶段）。当前运行环境尚不提供宿主机统一 OS/网络级沙箱，因此 `strict_isolated` 模式会直接阻塞（`isolation_unsupported`），仅在显式配置 `supervised_degraded` 时按受监督模式降级运行并明确记录隔离缺口。
>
> **执行来源与用量口径：** 运行报告（`v01-b.2`）与独立审查报告（`v01-c.1`）均通过 `executionMode` 明确区分 `mock` / `fake_cli` / `real_cli`（历史 `v01-b.1` 归档报告标注为 `legacy_unverified`）；分开统计 `cliLaunchCount`、`conversationTurns` 与 `apiRequestCount`（未知记 `null`）；缺失、空白或非法 JSON 审查输出不会误报通过（`invalid_review_output`）。

## A1–A5 命令行场景速查

除 `npm test` 一次性验证全部正反例外，也可通过 CLI 单独触发各离线场景（均在一次性临时目录运行，结果退出码 `0` 表示通过，`1` 表示失败或阻塞）：

| 验收项 | 命令示例 | 预期行为 |
| --- | --- | --- |
| A1 正常修复 | `npm run demo` | 基线断言先失败（1/4 通过），替身仅改 `src/tags.mjs`，候选断言 4/4 通过，报告可重读 |
| A2 声称完成但未改文件 | `npm run soloforge -- run --scenario no_change` | 替身退出 0 且声称完成，外部断言失败（`assertion_failed`） |
| A2 错误实现（错误去重） | `npm run soloforge -- run --scenario wrong_implementation` | 替身退出 0 且声称完成，外部断言捕获重复项丢失（`assertion_failed`） |
| A3 非零退出 | `npm run soloforge -- run --scenario non_zero_exit` | 判失败（`non_zero_exit`） |
| A3 输出损坏 | `npm run soloforge -- run --scenario corrupted_output` | 替身退出 0 但协议 JSON 损坏，判失败（`corrupted_output`） |
| A3 零测试 | `npm run soloforge -- run --simulate-zero-tests` | 验证器退出 0 但断言数为 0，判失败（`zero_tests`） |
| A4 超时终止进程树 | `npm run soloforge -- run --scenario hang_with_child --timeout-ms 600` | 触发超时，回收替身及其子进程并确认退出（`timed_out`） |
| A5 越界修改 | `npm run soloforge -- run --scenario extra_file` | 拒绝 `UNAPPROVED_EXTRA.txt`（`out_of_bounds_modification`） |
| A5 符号链接逃逸 | `npm run soloforge -- run --scenario symlink_escape` | 拒绝指向工作区外的符号链接（`symlink_escape`） |
| A5 日志含假密钥 | `npm run soloforge -- run --scenario secret_in_logs` | 内存报告、CLI `--json`、终端摘要与磁盘证据统一脱敏为 `[REDACTED]`，同时保持相对证据路径可定位 |
| 边界：拒绝真实仓库 | `npm run soloforge -- run --repo .` / `npm run soloforge -- review --developer-report <runId> --config docs/examples/v01c1-codex-reviewer-config.example.json --repo .` | 直接阻塞（`real_repo_rejected`），不启动子进程 |
| 边界：未授权真实执行 | `npm run soloforge -- run --config docs/examples/v01b1-execution-config.example.json` / `npm run soloforge -- review --developer-report <runId> --config docs/examples/v01c1-codex-reviewer-config.example.json` | 直接阻塞（`real_execution_unauthorized`），零子进程启动 |

> 生产 CLI 与正式运行入口仅允许运行配置内受控工具，不提供 `--executable` 覆盖入口，也不接受外部 `childPidFile` 路径。A3/A4、V01-B1/B2 与 V01-C1 的 Fake CLI、退出未确认 + IO 异常及 9 类独立审查反例均由 `test/v01a.test.ts`、`test/v01b1.test.ts`、`test/v01b2.test.ts` 与 `test/v01c1.test.ts` 中的内部测试钩子覆盖。

## 配置与脱敏报告示例

- V01-C2 Codex 产品设计者配置模板（`gpt-6.3-astra` + 独立 `CODEX_HOME` ChatGPT 会员授权、`subscription_quota`、只读 `plan` / `[Read]`、默认关闭真实执行）：[docs/examples/v01c2-codex-designer-chatgpt-config.example.json](docs/examples/v01c2-codex-designer-chatgpt-config.example.json)
- V01-C2 Codex 独立审查者配置模板（DeepSeek 官方 Responses API `https://api.deepseek.com` + `deepseek-flash` + `DEEPSEEK_API_KEY`、`api_pay_as_you_go`、只读 `plan` / `[Read]`、默认关闭真实执行）：[docs/examples/v01c2-codex-reviewer-deepseek-config.example.json](docs/examples/v01c2-codex-reviewer-deepseek-config.example.json)
- V01-C2 脱敏多角色协作报告示例（`v01-c.2`）：[docs/examples/v01c2-sanitized-collab-report.example.json](docs/examples/v01c2-sanitized-collab-report.example.json)
- V01-C1 Codex 产品设计者配置模板（API Key 版，默认关闭真实执行、强制只读 `plan` / `[Read]`）：[docs/examples/v01c1-codex-designer-config.example.json](docs/examples/v01c1-codex-designer-config.example.json)
- V01-C1 脱敏产品设计报告示例（`v01-c.1`）：[docs/examples/v01c1-sanitized-design-report.example.json](docs/examples/v01c1-sanitized-design-report.example.json)
- V01-C1 Codex 独立审查者配置模板（API Key 版，默认关闭真实执行、强制只读 `plan` / `[Read]`）：[docs/examples/v01c1-codex-reviewer-config.example.json](docs/examples/v01c1-codex-reviewer-config.example.json)
- V01-C1 脱敏独立审查报告示例（`v01-c.1`）：[docs/examples/v01c1-sanitized-review-report.example.json](docs/examples/v01c1-sanitized-review-report.example.json)
- V01-B2 真实接入配置模板（默认关闭真实执行，通过 `baseUrlEnvVar` / `credentialEnvVar` 注入）：[docs/examples/v01b2-real-execution-config.example.json](docs/examples/v01b2-real-execution-config.example.json)
- V01-B1 执行配置示例：[docs/examples/v01b1-execution-config.example.json](docs/examples/v01b1-execution-config.example.json)
- V01-B1 脱敏报告示例：[docs/examples/v01b1-sanitized-report.example.json](docs/examples/v01b1-sanitized-report.example.json)
- V01-A 脱敏报告示例：[docs/examples/v01a-sanitized-report.example.json](docs/examples/v01a-sanitized-report.example.json)

## 任务状态持久化与可靠交接（V02-A）

V02-A 使用 Node.js 内置 `node:sqlite` 将多角色协作升级为本地持久化、事务一致、幂等交接的程序化状态机，默认数据库落盘在 `.soloforge/soloforge.sqlite`（自定义 `--evidence-dir` 时落盘于该目录内，均被 `.gitignore` 忽略，绝不修改或迁移既有 `.soloforge/runs/` 历史报告）。

### 数据模型（SQLite Schema v1 + `schema_migrations`）

大文件、补丁（`workspace.diff`）、原始日志与完整角色报告继续保存在任务证据目录，SQLite 仅保存结构化状态、摘要哈希与相对路径索引，启用 `PRAGMA foreign_keys = ON`、`WAL`、`synchronous = FULL`、`busy_timeout` 及冷启动并发 `SQLITE_BUSY` 重试保护：

| 表 | 核心字段 | 作用 |
| --- | --- | --- |
| `schema_migrations` | `version`, `name`, `applied_at` + `PRAGMA user_version` | Schema 版本校验与增量迁移；拒绝高于当前支持版本的数据库 |
| `tasks` | `task_id`, `collab_id`, `workflow_mode`, `workspace_key`, `baseline_ref`, `current_requirement_version`, `status`, `state_version`, `config_snapshot_json` | 任务级状态、脱敏配置快照与乐观并发版本号 |
| `requirement_versions` | `task_id`, `version`, `status`, `raw_requirement`, `frozen_requirement_summary`, `acceptance_criteria_json`, `requirement_digest`, `source_design_id`, `parent_version` | 需求冻结、版本升级与旧版本作废追溯 |
| `execution_nodes` / `node_dependencies` | `node_id`, `node_key`, `node_type`, `role`, `requirement_version`, `round`, `status`, `input_version`, `candidate_id`, `candidate_digest`, `verification_plan_version`, `dispatch_dedup_key` | 执行节点状态、多前置依赖边及库级 `UNIQUE(task_id, dispatch_dedup_key)` 防重复分派 |
| `execution_attempts` | `attempt_id`, `attempt_no`, `lease_token`, `holder_pid`, `child_pid`, `lease_expires_at`, `lease_status`, `status`, `completion_fingerprint`, `model_verification_status`, `usage_source`, `billing_mode`, `exit_confirmed`, `artifact_sealed`, `artifact_refs_json` | 角色尝试、租约控制、模型核验/用量来源及退出/封存状态 |
| `candidates` | `candidate_id`, `requirement_version`, `round`, `attempt_id`, `source_run_id`, `candidate_digest` (`v2-canonical-json`), `diff_sha256`, `snapshot_sha256`, `status` | 同需求多轮候选（A/B）独立建档，防跨候选复用通过结论 |
| `evidences` | `evidence_id`, `node_id`, `attempt_id`, `candidate_id`, `candidate_digest`, `requirement_version`, `verification_plan_version`, `evidence_type`, `content_sha256`, `file_path`, `valid` | 磁盘产物 SHA-256 绑定与按版本/候选的完整性核验 |
| `events` | `seq`, `event_id` (`UNIQUE`), `task_id`, `requirement_version`, `node_id`, `round`, `attempt_id`, `lease_token`, `event_type`, `business_dedup_key`, `processing_result`, `rejection_reason` | 严格递增事件序号、幂等去重（含 `applied` 部分唯一索引）与拒绝审计 |
| `workspace_leases` | `workspace_key` (`PK`), `task_id`, `lease_token`, `holder_pid`, `child_pid`, `status`, `expires_at` | 数据库级单写入者互斥锁，与文件级 `.writer-lock.json` 协同保障 |

### 分层状态机与事件交接规则

- **四层状态严格分离**：
  - 任务状态：`queued` / `running` / `waiting_decision` / `ready_for_delivery` / `needs_inspection` / `completed` / `failed` / `blocked` / `cancelled`；
  - 执行节点状态：`pending` / `ready` / `running` / `completed` / `failed` / `blocked` / `needs_inspection` / `cancelled` / `superseded`；
  - 执行尝试状态：`running` / `completed` / `failed` / `blocked` / `timed_out` / `cancelled` / `unconfirmed_exit` / `unknown_outcome` / `superseded`；
  - 候选状态：`sealing` / `sealed` / `verified` / `rejected` / `superseded` / `invalidated`。
- **原子事务与幂等交接**：`TaskOrchestrator.submitAttemptCompletion` 在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内依次校验：`event_id` 唯一性 → 任务/节点未取消 → 业务完成指纹（`business_dedup_key`）唯一性 → 当前需求版本/轮次/尝试号/有效未过期租约 → 合法状态转移 → 磁盘证据存在且 SHA-256 匹配且候选/计划版本一致 → 更新尝试/候选/证据/节点/任务并按前置依赖汇合条件创建后继节点 → 追加审计事件。提交前异常或中断全部回滚，不存在半完成或后继丢失。
- **多依赖汇合与验证唯一性**：支持 `collab_v01`（Designer → Developer → Reviewer，已直接接入 `collabRunner`）与 `fan_in_verify`（`develop` 封存候选与 `test_plan` 计划就绪两路汇合后创建 `verify`），验证/审查后继节点的唯一键绑定 `(requirementVersion, candidateDigest, verificationPlanVersion)`。
- **单写入者与重启恢复策略**：
  - 全局串行单写入者：同时受 DB `workspace_leases`（防多进程竞争与冷启动并发冲突）与既有 `.writer-lock.json` 保护。
  - 重启后执行 `task inspect <taskId>`（以及 `task resume` 前置检查）：核对 DB 租约、文件锁、进程存活、尝试的 `exit_confirmed` 与 `artifact_sealed`、磁盘证据 SHA-256 及报告正文绑定（含基于重放 `workspaceSnapshot` 统一计算的 `candidateDigest`）。若旧进程存活返回 `blocked_active_writer`；若进程已退出但未释放租约、尝试未封存、退出未确认或证据遭篡改，则转入 `needs_inspection`，禁止自动启动第二写入者。
  - 严格创建/续跑分离与意图保持：`task resume <taskId>` 对不存在任务直接报错并非零退出，不产生任何副作用；续跑继承并校验原始需求、`projectGuidelines`、`configSnapshot`、`workspaceKey`、`evidenceDir` 与 `independencePolicy`（显式 `--independence-policy strict_cross_model` 绝不静默降级，配置缺失或冲突时明确阻断，不回落到 Mock）；含非 `mock` 角色配置的任务重启后需显式 `--allow-real-execution`，绝不自动触发付费调用。
  - 恢复会比较原执行限制和脱敏连接标识（含解析后的接入地址、凭据变量名和会话来源）。更换连接须新建任务；在原来源内轮换密钥不改变标识。旧快照缺少连接标识的非 Mock 任务只能查看记录，不能直接续跑。
  - 跨进程取消（`task cancel`）：区分取消请求（`cancelling`）与完成（`cancelled`）。只有租约持有者可确认正在执行的尝试结束，或在没有未确认尝试时完成阶段之间的取消；中止另一条续跑命令不会释放原进程的租约。执行端经 `AbortSignal` 回收子进程组；退出未确认时转入 `needs_inspection` 并保留阻塞。既有证据保留，当前候选授权撤销。
  - `fan_in_verify` 模式仅用于编排器核心依赖汇合能力验证，CLI 端因 `test_plan`/`verify` 执行器尚未实现会明确阻断（`role_not_implemented`，非零退出），不会伪装为 `paused=true` 退出码 `0`。

### V02-A 命令行入口与离线复现

```bash
# 一键运行 V02-A 离线演示（设计后暂停 → 关闭重开 SQLite 核查恢复 → 续跑完成 → 重开验磁盘完整性/幂等去重/候选授权）
npm run demo:v02a
node dist/src/cli.js task demo --json

# 分步创建、受控暂停、查看状态/事件、重启核查与续跑（完全离线）
TMP_DIR=$(mktemp -d)
node dist/src/cli.js task create --task-id demo-1 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task run --task-id demo-1 --max-stages 1 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task inspect demo-1 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task resume demo-1 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task list --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite" --json
node dist/src/cli.js task show demo-1 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task events demo-1 --after-seq 0 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
```

## 离线四角色闭环（V02-B）

V02-B 复用 V02-A 的 SQLite 状态机、多依赖汇合（`test_plan` + `develop` → `verify` → `review`）、事务化交接、单写入者租约与磁盘证据绑定，在新增的最小虚构投递记录样例（`src/deliveryFilter.mjs` + 受保护模块 `src/sender.mjs`；保留原有 `removeEmptyTags` 样例不变）上跑通完整离线四角色闭环（**全部为离线模拟替身 `mock`，程序验证器 `verifierIsAgent=false` 不是第五个 Agent，不调用真实模型，不接入真实 FeedRelay/远端 Git，软件版本仍为 `0.1.0`**）：

1. **Designer 冻结需求**：冻结编号验收项 `AC-1`（只显示结果不确定记录）、`AC-2`（刷新后通过 URL 保留筛选）、`AC-3`（清除筛选后刷新显示全部）、`AC-4`（不触发发送或重发，`src/sender.mjs` 未改动）。
2. **Tester 独立出题**：仅读取冻结需求和同一基线，在开发前封存独立用例脚本（`independent-cases.mjs`）、预期结果与 `verificationPlanVersion`（`plan.json`）；不修改业务代码。
3. **Developer 交付候选 A**：不读测试源码、预期答案或测试会话，交付含真实可复现缺陷的候选 A（清除筛选后刷新，旧筛选条件因未清理缓存而复现）。
4. **程序化验证失败并受控返工**：程序在干净副本重放候选 A 补丁并实际运行独立用例，测出 `AC-3` 失败（3/4 通过），持久化证据并将候选 A 置为 `rejected`；仅传递失败项、最小复现、预期、实际与证据引用（`includesTestSourceCode=false`），在同一需求版本下派发唯一一次受控返工（第 2 轮）。
5. **候选 B 全量重测与新会话独立验收**：Developer 交付候选 B；程序使用同一份封存方案重跑全部 4 项必测（4/4 通过，确认 `src/sender.mjs` 未修改）；全新独立会话的 Reviewer 核对候选 B 差异、干净副本与验证报告，逐项给出 `AC-1`..`AC-4` 结论；程序联合校验候选 B 的验证与审查双报告均绑定同一需求版本、候选摘要、轮次、差异/快照哈希与验证方案版本后，才授予本地交付资格（`ready_for_delivery`，不执行远端推送）。
6. **失败边界与策略不降级**：零断言（`zero_tests`）、验证异常（`verifier_error`）、Reviewer 证据不足（`insufficient_evidence`）、复用开发会话、篡改独立用例、跨候选挪用真实通过报告或仅篡改外部标签均会拒绝；候选 B 若再次失败直接停止，无第三轮；显式 `--independence-policy strict_cross_model` 绝不为 Mock 降级（阻塞 `cross_model_unverified`）。

返工后的安全边界进一步收紧：

- `plan.json` 与 `independent-cases.mjs` 分别进入证据账本并做磁盘摘要、恢复、验证前、审查前和最终授权复核；验证输出必须与封存 `expectedCases` 逐项一致，缺失、重复、额外、统计矛盾或零断言均不能通过。
- Developer 第 1 轮在编排器中依赖 Tester 的 `test_plan` 完成，固定样例模式拒绝与 `deliveryFilter` 明显不匹配的自定义需求。
- 返工单只从返工节点的 `verification` 实际依赖、对应已完成 attempt 与封存验证报告重算；后来附加的其他任务报告不能污染 Developer 接收内容或最终汇总。
- `four_role_v02b` 的本地交付授权只接受当前候选已完成的 `verify` + `review` attempt 及绑定报告；普通 `recordTaskEvidence` 旁证、旧版宽松报告或未完成节点不能替代实际执行。
- Reviewer 独立性以持久化任务的 `independencePolicy`、角色执行模式、会话和模型核验字段重新推导；`strict_cross_model` 拒绝仅满足 `independent_session` 的报告，Mock 不得获得严格跨模型认证。
- 成功汇总报告必须包含最终候选、完整通过的 `AC-1`..`AC-4`、非空且策略一致的独立性结果，以及与候选证据匹配的授权记录；失败/取消报告允许合理缺失。损坏证据在恢复追踪中转换为 `needs_inspection` 与结构化 `diagnostics`，不抛出二次异常。
- 恢复时对 Developer 的 `receivedReworkHandoff` 复用完整报告合同校验，损坏对象不会进入汇总；普通输出与 `--json` 都会返回可读的失败诊断。成功汇总还要求最终候选具有非空验证报告、空失败项，以及最终授权和候选授权中至少两个不同且集合一致的有效证据 ID。
- Reviewer clean replay 区分 `cancelled`、已确认执行失败与退出未确认；最后一种进入 `needs_inspection` 并保留阻塞租约，不伪造 `exitConfirmed=true` 或 AC-4 失败结论。

```bash
# 一键运行 V02-B 离线四角色闭环演示（临时 SQLite 与证据目录，含重开库完整性/候选隔离/失败事件幂等复核）
npm run demo:v02b
node dist/src/cli.js task demo-v02b --json

# 使用 task run / inspect / resume 分步复现（如在候选 A 失败、返工已入队后暂停并重开库续跑）
TMP_DIR=$(mktemp -d)
node dist/src/cli.js task run --task-id v02b-1 --workflow-mode four_role_v02b --max-stages 4 --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task inspect v02b-1 --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task resume v02b-1 --state-db "$TMP_DIR/state.sqlite"
node dist/src/cli.js task show v02b-1 --state-db "$TMP_DIR/state.sqlite"
```

统一 `report` 命令支持 V02-B 汇总报告的 `v02b-*` ID、相对 `<v02b-*>/report.json` 和绝对路径，并在读取时做运行时结构校验；已有 V01/V02-A 历史报告仍按原兼容路径读取：

```bash
node dist/src/cli.js report <v02b-collab-id> --evidence-dir "$TMP_DIR/runs" --json
node dist/src/cli.js report "$TMP_DIR/runs/<v02b-collab-id>/report.json" --json
```

## 分歧处理、本地人工裁决与执行限额（V02-C）

V02-C 使用独立的 `four_role_v02c` 工作流，复用 SQLite 任务、需求版本、节点、尝试、候选、证据与工作区互斥租约；不改变 `four_role_v02b` 的默认行为或报告格式。所有演示与测试仍为离线 Mock、Fake CLI 和真实本地程序断言，`verifierIsAgent=false`，不声称完成真实跨模型验证。

**统一决策链**

1. **硬性检查优先**：程序验证绿测之后仍独立检查允许路径、受保护源码与静态禁止行为；例如候选在允许文件内引入 `sendDeliveryMessage` 调用，即使 4/4 断言通过也在 Reviewer 前阻塞为 `hard_check_violation`，不退回 Developer。最终授权会从磁盘候选差异重新执行同一硬检查。
2. **补测复用候选**：Reviewer 返回证据不足时，编排器派回 Tester 生成新的测试方案修订，保留原 `plan.json` / `independent-cases.mjs` 和全部原用例，只追加用例并记录 `changeReason`、`preservedCaseIds`、`addedCaseIds`；`correctedCaseIds` 可显式追踪错误用例修正，未声明的删改、降低原断言或把用例改挂到其他验收项会被合同校验拒绝。新方案重新执行全部必测项，由新 Reviewer 会话验收；Developer 不重启，候选摘要保持不变。
3. **无进展与额度**：每次断言失败保存客观观察（失败验收项、失败类别、每个失败用例的实际结果）。连续两轮开发出现相同签名即暂停自动返工为 `no_progress_detected`；不同验收项或实际结果视为进展。开发返工最多 2 轮（不含首次），所有 Agent 角色累计启动最多 12 次，程序验证与只读安全重试分别记账。
4. **持久化额度**：默认单阶段 15 分钟、任务累计 45 分钟、返工 2 轮、角色启动 12 次、只读瞬时故障额外重试 2 次、裁决有效期 24 小时；可通过 CLI/运行选项按持久化策略调小，超过上限直接 `preflight_failed`。派发角色前在事务中检查并写入额度账本；`attempt_id` 唯一约束和终态恢复保证重复事件/重复恢复不重复扣减。人工等待不写执行时长，等待时无运行中 attempt 且不调用模型查询进度。
5. **本地人工裁决**：需求歧义时任务转为 `waiting_decision`，同一任务+问题只保留一条 `pending` 待办；worker 计算槽释放，但 SQLite `workspace_leases.status=waiting_decision` 保留仓库互斥，其他任务不能抢占该仓库。裁决选项带影响、建议和可选需求变更；重复同选项幂等，不同选项、跨任务、过期、取消或旧需求版本均拒绝。选择需求变更时在同一事务推进新需求版本、重新冻结验收项并作废旧版本证据/候选/授权。裁决只处理需求歧义，不能豁免硬检查、证据或独立性策略。
6. **停止与恢复**：单阶段或累计时限耗尽会终止当前阶段并留下 `stage_timeout` / `task_time_limit`；退出未确认进入 `needs_inspection` 且租约保持 `blocked_unconfirmed_exit`。环境、权限、工具缺失不会派发业务返工；仅 `verifier_error` / 已确认的只读验证执行失败自动安全重试，其余直接结构化停止。费用字段固定为 `costUsd=null`、`costBasis=unknown`，不虚构金额。

**数据库兼容**：历史 `schema_migrations` 与 `PRAGMA user_version` 保持 v1，避免破坏 V01/V02-A 对其版本号的既有断言；新增的 V02-C 纯增量表由幂等 `addon_migrations` 审计为 `v02c_disagreements_decisions_and_limits`（version=2）。旧数据库启动时自动补齐这些表，历史任务、证据、V02-B 授权与报告保持可读。

```bash
# 一键离线演示：越权阻塞、补测后缺陷/正确两种结果、人工裁决恢复、无进展、角色上限、单阶段超时
npm run demo:v02c
node dist/src/cli.js task demo-v02c --json

# 常用 V02-C CLI（均支持 --json）
TMP_DIR=$(mktemp -d)
node dist/src/cli.js task run --workflow-mode four_role_v02c --scenario human_ambiguity_review \
  --evidence-dir "$TMP_DIR/runs" --state-db "$TMP_DIR/state.sqlite" --json
# 记录输出中的 taskId / pendingDecisionId；重启后仍可查询与处理
node dist/src/cli.js task decisions <taskId> --state-db "$TMP_DIR/state.sqlite" --json
node dist/src/cli.js task decide <taskId> --decision-id <decisionId> --option url_only \
  --state-db "$TMP_DIR/state.sqlite" --json
node dist/src/cli.js task resume <taskId> --state-db "$TMP_DIR/state.sqlite" --json

# 可选场景：normal / authority_violation / supplement_defect / supplement_correct /
# human_ambiguity / human_ambiguity_review / no_progress / different_defects / role_limit /
# stage_timeout / task_time_limit / human_wait / environment_error / strict_independence
node dist/src/cli.js task run --workflow-mode four_role_v02c --scenario role_limit \
  --max-role-starts 3 --evidence-dir "$TMP_DIR/limits" --state-db "$TMP_DIR/limits.sqlite" --json
```

可调上限选项：`--limit-stage-ms`、`--limit-task-ms`、`--limit-rework`、`--max-role-starts`、`--limit-safe-retries`、`--decision-ttl-ms`。报告 `v02c-*` 由统一 `report` 命令读取并做运行时结构校验，`list` 只列出可解析的 `v02c-*` 汇总，不泄露内部阶段目录。汇总包含分歧原因、裁决历史、补测记录、失败观察签名、返工次数、额度账本摘要、停止原因与最终授权依据；成功报告强制核对请求/实际独立性策略、三项必需硬检查、设计与测试计划路径、最终候选验证通过且无失败项、非空审查报告、当前方案版本、授权证据 ID 与补测修订链一致性；失败报告仍允许合理缺失并可读取。

**第一轮独立验收返工边界（离线自检）**

- **续跑配置冻结**：`task resume` 完整传递并校验独立性策略、需求、工作区、证据目录、超时、场景、限额；冲突在派发前返回 `config_snapshot_mismatch`，不新增 attempt、不改任务状态或覆盖已有 `collabId`。`--max-stages` 属于单次调用控制，会原样传到 V02-C Runner。
- **终态幂等恢复**：`ready_for_delivery/completed/blocked/failed/cancelled` 且已有可校验报告时，重复 `resume` 直接返回原报告，不追加事件、不替换报告证据和 `collabId`。
- **真实执行计时**：Designer、Tester、Developer、Reviewer 与程序验证均在真实工作结束后结算墙钟耗时；Developer clean replay 使用当前剩余时间作为子进程超时，超出阶段或累计上限时以 `timed_out` 关闭 attempt，不提交候选、证据或授权。`faults.stageDurationsMs` 只用于可控时钟测试，`roleDelaysMs` 可用于真实本地墙钟回归。恢复后剩余额度由落库账本继续扣减，不重置。
- **取消与退出确认**：调用前已取消、下一节点派发前、角色工作结束提交前、Reviewer approve 后最终授权前均检查 AbortSignal 与 SQLite 取消状态；运行中跨连接取消先把任务标为 `cancelling`，Runner 观察到后终止/放弃本阶段并关闭 attempt 为 `cancelled`（`exitConfirmed=true`）才转为 `cancelled` 并释放仓库租约。若退出不能确认，保持 `needs_inspection` 与 `blocked_unconfirmed_exit`，禁止继续授权，历史证据保留。
- **统一权威授权**：`TaskOrchestrator.verifyCandidateAuthorization` 与 `inspectTaskRecovery` 对 `four_role_v02c` 统一委托专用编排器；重新验证当前需求、设计报告、方案修订、候选报告/差异、验证、审查、硬检查、持久化独立性策略和全部相关文件 SHA-256。删除设计或测试计划证据后，两个入口均拒绝授权，终态恢复检查进入 `needs_inspection`。
- **事务内提交校验**：Design/TestPlan/Develop/Verification/Review 的完成提交先核对 task/node/attempt/租约/版本、磁盘摘要及严格内容合同；Review 只有在真实磁盘报告与 disposition、verdict、deliveryEligible、独立性、候选和方案一致时才可进入 `ready_for_delivery`。任何不一致在事务内抛错回滚，不提前改节点、候选或任务状态。
- **版本而非时间戳**：最新测试方案只从 `v02c_plan_revisions` 的持久化 `revision` 与 `previousPlanVersion` 链选择；验证/重审证据按 attempt/node 业务顺序选择，不再依赖同时间戳下的随机 evidence ID。

**第二轮独立验收返工边界（离线自检）**

- **终态恢复先复核再返回**：重复 `resume` 在返回历史报告前重新读取当前任务状态，核对报告 `taskId/collabId/reportPath/taskStatus` 绑定，并对成功报告重新执行全量证据磁盘审计和候选授权，再比对最终授权证据 ID 集合。成功后取消会返回结构化 `cancelled`，设计/测试计划/候选 diff 缺失会进入 `needs_inspection`，不再返回过期 `passed`。
- **审批与授权同事务**：`commitReview(approve)` 写入 review 证据并把候选/任务推进到 `verified/ready_for_delivery` 后，在同一 SQLite 事务内调用权威 `verifyCandidateAuthorization`；任一设计、方案、差异、验证、审查、硬检查、独立性或磁盘摘要问题都会抛错并回滚全部审批状态/事件。
- **退出确认优先**：Developer 干净重放或 Verify 取消同时出现 `exitConfirmed=false` 时一律记为 `unconfirmed_exit`、任务 `needs_inspection`、租约 `blocked_unconfirmed_exit`、`artifactSealed=false`，绝不写成普通 `cancelled`。确认退出的 Verify 取消统一为 Attempt/Node/Task/聚合报告 `cancelled`，撤销候选授权并释放租约；重复 `resume` 保持同一 cancelled 报告和 `collabId`。
- **终态报告指针**：人工裁决后若续跑进入真实失败终态（例如严格跨模型策略阻断），`task.collabId` 更新为最新终态失败报告；历史 `waiting_decision` 报告仍可读取。仅已有有效成功报告指针会为防止失败重试覆盖历史而保留。
- **更强聚合语义**：成功报告按实际独立性事实重新推导等级/通过状态；`strict_cross_model` 必须同时具备不同会话、不同模型/家族与双方模型核验，Mock 的 `independent_session_only` 不可冒充；旧 rejected/invalidated/superseded 候选不得带授权或证据 ID；`status=passed`、`deliveryEligible=true`、最终授权必须等价。

**第三轮独立验收返工边界（离线自检）**

- **未确认退出压倒取消**：Verify 在外部独立 CLI 进程 `task cancel` 期间回报 `exitConfirmed=false` 时，`commitVerification` 仅在这一次未确认结果上允许任务处于 `cancelling` 并进入 `unconfirmed_exit`；正常成功提交仍严格要求任务 `running`。最终 Attempt 为 `unconfirmed_exit`、Task 与聚合报告为 `needs_inspection/blocked`、失败码 `exit_unconfirmed`、`artifactSealed=false`、租约 `blocked_unconfirmed_exit`，无后续派发或授权。确认退出的对照组仍收敛为完整 `cancelled` 并释放租约。
- **取消恢复幂等**：暂停或 `waiting_decision` 任务被取消后，首次恢复生成 `failureCode=cancelled` 的有效聚合报告并把 `task.collabId` 指向它；再次恢复在同一 `collabId` 上幂等返回，不追加事件或报告证据。已有授权成功报告的保护规则不变，成功后取消不会把旧成功报告当作当前有效结果。
- **家族与旧授权反例**：成功报告按实际 `developerCanonicalFamily/reviewerCanonicalFamily` 核对 `differentModelFamilies`，大小写归一后同家族不得声明严格跨模型通过；rejected/invalidated/superseded 候选在所有 blocked/failed/cancelled 报告中均必须 `authorized=false` 且无匹配证据 ID。CLI `report` 对正反例统一执行该语义校验。

**最终针对性返工边界（离线自检）**

- **验证器写入失败**：验证器在写入日志和报告前通知 Runner 退出未确认。后续 I/O 出错时仍按未确认退出收尾，保留写入错误和阻塞租约，取消请求不能将退出改为已确认。
- **取消报告完整性**：复用前用账本 SHA-256 校验将要解析的同一份文件字节。文件缺失或摘要不符时不复用、不覆盖异常文件；无其他有效取消报告时重新生成并登记，保留历史成功记录。
- **生命周期与业务证据解耦**：Verify 一旦报告 `exitConfirmed=false`，Runner 立即进入独立生命周期收尾，不再调用 `commitVerification` 等待业务证据审批；`recordUnconfirmedAttemptExit` 仅校验活动 attempt 身份/租约并落库 `unconfirmed_exit`、`exitConfirmed=false`、`artifactSealed=false`、`needs_inspection` 与 `blocked_unconfirmed_exit`。即使测试计划丢失或候选 diff 无法读取，原始业务证据异常仍写入 Attempt、Task 与聚合报告诊断，不会走普通取消分支写成已确认退出。正常成功审批仍要求任务 `running` 和完整证据链。
- **取消报告复用**：成功任务取消后保留原成功报告、原 `task.collabId` 与历史证据；首次取消恢复只生成 1 份引用在 `collab_report` 证据账本中的取消报告，不覆盖成功记录、不把取消报告设为当前交付指针。后续 resume 通过该证据引用复用同一 `v02c-*` 取消报告，至少连续 3 次不新增目录、事件或证据，CLI 始终返回 `cancelled` 且授权 false。

**CLI 场景默认值与覆盖规则**

`--v02c-scenario`（或 `--scenario` 的 V02-C 名称）是统一场景入口，CLI、Demo、Runner 共用同一组默认值：

| 场景 | 默认策略/故障注入 | 单独使用的预期 |
| --- | --- | --- |
| `environment_error` | `faults.verifierTransientFailures=9` | 实际验证先失败，最多额外安全重试 2 次后 `failed/environment_error`；Developer 不返工 |
| `role_limit` | `limits.maxRoleStarts=3` | Design、Tester、Developer 后、Reviewer 派发前 `blocked/execution_limit_exceeded` |
| `stage_timeout` | `maxStageMs=100`、`maxTaskMs=1000`，设计阶段注入 150ms 可控时长 | `timed_out/stage_timeout`，已计 100ms |
| `task_time_limit` | `maxStageMs=100`、`maxTaskMs=250`，Design/Tester/Developer 各 100ms | 累计耗尽 `timed_out/task_time_limit`，已计 250ms |

显式 `--limit-*` 或 `--max-role-starts` 按字段覆盖场景默认限额；显式 `faults` 按字段覆盖默认故障，`stageDurationsMs` 按阶段合并。因此 `role_limit --max-role-starts 4` 可得到四次角色启动的合法通过；`stage_timeout --limit-stage-ms 500 --limit-task-ms 5000` 可覆盖默认 100ms 阶段上限。调高超过硬 ceilings、负数或非法值仍直接 `preflight_failed`。

测试矩阵见 `test/v02c.test.ts` 的 C01～C18：硬检查优先、补测确认缺陷、补测确认正确、候选复用、歧义待办、裁决后需求升版与旧证据失效、裁决幂等/过期/跨任务/旧版/取消、同类无进展、不同缺陷进展、角色额度、单阶段/累计/未确认超时、人工等待不计时、补测中断恢复、重复事件不扣额、环境/权限/工具失败隔离、人工不可绕过硬检查与严格独立性、旧库增量升级与历史报告读取、V02-B 回归。

## V03-A1 本地 Web 工作台（并行开发，待独立复核）

v0.3 与 v0.2 严格跨模型验收并行推进；V03-A1 **不修改** v0.2 的模型核验规则，也不把真实仓库登记视为执行授权。V03-A1 提供本地 HTTP 服务、SQLite 项目档案库与 Vue 3 + Vite 工作台，用于登记、识别、编辑、切换、刷新和移除本地 Git 项目；角色设置与模型连接由下方 V03-A2 扩展开放；V03-B1 进一步提供绑定已登记项目和冻结配置的离线 Mock 任务，仍不解除真实仓库执行限制。

```bash
# 构建后端与 Vue 工作台（构建产物在 dist/src 与 web/dist）
npm run build

# 构建后启动：仅监听 127.0.0.1，浏览器访问 http://127.0.0.1:4317
npm run workbench -- --port 4317
# 或指定隔离数据库与构建目录
node dist/src/cli.js workbench --port 4317 --db .soloforge/workbench.sqlite --web-dist web/dist

# 开发模式（两个终端）：后端 4317，Vite 5173 代理 /api，不开放局域网
npm run workbench
npm run dev:web   # http://127.0.0.1:5173
```

**项目档案与只读识别**

- 后端 [src/workbench.ts](src/workbench.ts) 使用独立 SQLite 文件（默认 `.soloforge/workbench.sqlite`），新增 `workbench_projects` 与 `workbench_meta` 两张纯增量表；不修改现有任务数据库 schema、CLI、历史报告或 V02 Mock/Fake CLI 流程。
- 登记时服务端 `realpath` 规范化路径并确认 Git 根目录，因此相对路径、符号链接和尾部分隔符最终指向同一 canonical path，唯一约束拒绝重复登记。移除只删除 SoloForge 注册记录和当前选择，不删除仓库文件与历史任务证据。前端把登记草稿绑定到 `repositoryIdentity`，不只看路径输入事件：同一路径被替换为新仓库后，无论直接重新检查还是保存返回 `inspection_stale`，都会使原检查、命令确认、名称、允许/禁止路径与备注失效；同一仓库正常重新检查则保留名称、路径规则和备注，仅要求重新确认命令。旧异步响应不得覆盖新路径或让旧仓库字段残留到新仓库。保存时服务端再次检查路径、Git 根目录与实体身份的一致性；登记保存期间允许关闭表单，但响应返回后会同步服务端权威 `currentProjectId`，并更新页面与列表。
- Node.js/TypeScript 识别只读取根目录 `package.json`（上限 256KB）、锁文件、`tsconfig.json`、`.nvmrc`/`.node-version`（各 4KB）与 Git 状态。读取前验证真实路径位于仓库内、拒绝符号链接和非普通文件，并对打开后的 inode/大小/读取字节再次校验；`engines.node` 只在运行时确认为受约束字符串后采用，未知结构回落为缺失。建议命令要求包管理器证据明确：结合 `packageManager` 声明与锁文件，冲突或未知时不默认推荐 npm。不会执行仓库脚本、安装依赖或运行 Git Hook。
- Git 查询使用固定参数、禁默认/全局 Git 配置、`core.hooksPath=/dev/null`、`core.fsmonitor=false`、无提示、3 秒超时与 48KB 输出上限。状态通过 `--porcelain=v1 -z` 解析并保留原始 XY 列、重命名原路径、中文与空格文件名；查询失败、超时或输出截断返回 `git_inspection_failed`，不会伪装成干净工作区或空仓库。`symbolic-ref` 只有无输出、无错误的正常退出码 1 才视为 detached HEAD，128 等异常明确失败；空仓库与正常分支保持原有识别。
- 档案保存名称、canonical 路径、本地仓库实体身份、Git 分支/HEAD/脏文件摘要、技术栈、运行时/包管理器、已确认命令、允许与禁止路径、禁止外发策略、备注、创建/更新时间及单调递增的 `configVersion`。实体身份持久化工作树根目录、Git 元数据目录和公共 Git 目录的真实路径及文件系统 `device/inode/birthtimeNs`，兼容普通仓库、空仓库与 linked worktree；刷新在分支切换、remote 变化下保持身份，同路径替换整库或替换 `.git` 元数据目录则返回 `repository_identity_mismatch` 并保留旧档案。旧档案缺少身份字段时读取为 `null`，刷新返回 `repository_identity_unverified`，不会自动采信同路径的新仓库；需移除登记后重新只读检查。
- 界面中的 `allowedPaths`/`forbiddenPaths` 按“每行一条”编辑，只按 LF/CRLF/CR 换行分隔，不再按逗号拆分；因此 `src/**/*.{ts,vue}`、`docs/a,b.md` 与 `src/my file.ts` 可完整登记、编辑和持久化。后端先统一 `/` 分隔再校验，拒绝 POSIX/Windows 绝对路径、盘符、UNC、`..` 穿越、首尾/纯空白和非法控制字符，同时保留普通相对路径、文件名内逗号/空格和 glob。`PATCH commands` 按字段更新：省略字段保留，`null` 只清空对应命令。编辑、刷新和移除采用版本检查与 SQLite 事务；延迟刷新合并到最新记录而不覆盖并发保存的名称、命令或权限，刷新时移除返回明确冲突。刷新重新核对路径、Git 根目录和实体身份，路径移动、符号链接改指、根目录或仓库实体漂移均阻断并保留原档案。硬性限制（不外发、不安装、不执行脚本、受保护路径）不可由普通 PATCH 扩大；当前选择持久化于 `workbench_meta`。

**本地服务安全**

- 只允许 `127.0.0.1`/`::1`/`localhost` 回环监听，Host 必须匹配当前端口；写请求强制精确同源 Origin 与同源 Fetch Metadata。未知跨域来源拒绝。Vite 开发代理在转发前校验原始 Host、Origin 与 Fetch Metadata：Origin 必须与本次请求的原始 Host 一一对应（例如 Host 为 `127.0.0.1:5173` 时不能声明 `localhost` Origin），校验通过后才转换为后端端口来源；非法请求返回 403（Host 也可能先被 Vite 自身 allowlist 拦下）。可用 `SOLOFORGE_WORKBENCH_API_TARGET` 指定另一个纯回环 HTTP 后端 origin。
- 服务启动生成随机会话令牌，以 `HttpOnly; SameSite=Strict` Cookie 保护 `/api/*`；`GET /`（或开发代理的 `/api/session/bootstrap`）下发会话，API 不接受前端传入的任意文件路径执行或 Shell 命令。
- 静态资源限制在构建目录，逐个验证真实路径、普通文件和 5MB 上限，拒绝 `..`/编码穿越、符号链接外读与目录；JSON 请求限 256KB，统一 `{error:{code,message}}`，CSP/nosniff/no-referrer，响应与日志脱敏。`/api/health` 不含环境变量、凭据、绝对服务配置或仓库敏感文件。
- `Ctrl-C`/SIGTERM 关闭 HTTP 服务与 SQLite；端口占用给出 `port_in_use` 和 `--port` 提示。

**界面与离线验证**

- Vue 3 + TypeScript + Vite，单页中文工作台：V03-A1 阶段完成项目页的列表、只读检查预览、登记、详情、编辑、切换、刷新与确认移除，任务与角色设置在 A1 范围内仍明确“尚未开放”（角色设置随后由 V03-A2 开放）；首页选当前项目展示真实摘要/基线/接入状态，无项目时提供登记入口。检查请求带序号，编辑草稿和移除确认绑定项目 ID 与 `configVersion`；切换、新增、异步返回和版本冲突时不会把 A 的草稿保存到 B。
- 桌面与 390px 窄屏使用真实 Chrome 完成登记、编辑、重载恢复、错误恢复、两仓库字段与权限隔离、同路径仓库替换后的直接/拒后/正常三类重新检查、逗号与空格路径规则持久化、延迟保存期间关闭表单后的权威当前项目同步、重启一致性、旧检查失效、刷新冲突、移除确认隔离及真实仓库保留检查；截图保存在 [docs/screenshots/v03a1](docs/screenshots/v03a1)。浏览器测试默认把截图与数据库写入临时目录并在结束后清理，不污染工作区；只有显式设置 `UPDATE_SOLOFORGE_SCREENSHOTS=1` 才更新文档截图。浏览器默认自动探测 Playwright Chromium 与常见 Chrome/Chromium 路径，也可用 `SOLOFORGE_BROWSER_PATH`（或 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`）指定；找不到时测试明确跳过并报告验证缺口。
- 当前离线自检：`test/workbench.test.ts`（3 项）、`test/workbench_rework.test.ts`（18 项）与 `test/workbenchBrowser.test.ts`（3 项）覆盖文件读取边界、Git XY/失败注入、仓库实体替换、空仓库/worktree/分支切换、旧档案缺身份、路径规范化、并发刷新/移除、登记失效与跨仓库草稿清理、同路径替换后的身份绑定草稿、逗号/空格路径规则、延迟保存同步、配置版本冲突、字段级 PATCH、包管理器冲突、Vite Host/Origin 对应校验和真实浏览器流程；`npm test` 为 272 项通过、0 失败、0 跳过。浏览器/网络测试需要本机回环监听权限与可用 Chromium，在受限执行器中运行需允许监听 127.0.0.1。以上是开发自检，不代表独立验收结论。
- V03-A1 接口边界：`ProjectService`（`inspect/create/list/get/update/select/refresh/remove/current`）供后续角色模板、任务创建与执行服务复用；当前不暴露任务运行接口，不解除 V02 固定样例限制，不提供 Git 提交/推送或后台执行。

## V03-A2 四角色配置与模型连接管理（开发自检完成，待独立复验）

V03-A2 在现有工作台开放“角色设置”和项目详情中的角色配置入口。此阶段只保存配置、解析来源、做离线检查和冻结快照；**不探测真实连接、不读取环境变量/账号目录内容、不启动 CLI、不调用模型、不创建任务**。详细接口与数据表见 [V03-A2 接口说明](docs/v03a2-configuration.md)。

- **连接管理**：支持服务提供商、协议、认证方式、API 入口引用/URL、凭据环境变量名或隔离账号目录环境变量名、直连/网关、声明上游、计费和配置版本。四类推荐连接均可由界面配置：OpenAI 账号订阅、Gemini 兼容网关、DeepSeek 官方 API 与独立的 OpenAI Reviewer 账号目录引用；不硬编码账号、模型、网关地址或密钥。固定 URL 仅接受不含账号密码、查询参数和 fragment 的基础 HTTP(S) 入口，敏感入口必须使用 `baseUrlEnvVar`；旧版本遗留的异常 URL 不会被静默删除，但其 API 输出会脱敏且配置/冻结被阻断，等待用户显式修复。连接固定为 `offline_unverified`，编辑共享连接会列出受影响模板/项目并将对应角色引用标为过期。被角色或项目覆盖引用的连接禁止删除。
- **四角色模板**：Designer、Developer、Tester、Reviewer 分别配置工具、连接、请求模型、预期家族、严格模型核验、超时、启动上限、权限模式与允许工具。权限模式/工具继续受现有 `ROLE_PERMISSION_MATRIX` 限制；Tester 仍标记为 V02 专用入口，不解除旧路径限制。一个角色的 PATCH 不改动其他三个角色。
- **配置分层**：生效优先级为“单次覆盖 > 项目覆盖 > 个人模板”，逐字段返回来源。项目绑定固定模板版本，项目覆盖仅属于当前项目，单次覆盖只用于当次解析/快照；所有生效的单次覆盖持续显示并只能通过“清除当前角色/清除全部”或选择“不设置单次覆盖（取消上一角色）”显式解除，切换其他角色不丢弃已有覆盖。多个模板或项目连接同时过期时可逐个角色修复，修复期间不会静默升级其他角色，全部确认前保持不可冻结。模板、连接或项目配置修改不会回写已有快照，项目硬性外发、依赖安装、仓库脚本和禁止路径不可由角色或覆盖扩大。
- **预览与离线检查**：`resolve` 返回不含 `resolvedAt` 的确定性 `previewDigest`；冻结必须提交该摘要并在 SQLite 写事务内重新解析比较，模板、连接、项目绑定/硬限制、独立性策略、单次覆盖或核验事实变化会返回 `409 preview_stale`，前端立即失效旧预览。界面分开显示“配置合法 / 连接可用未核验 / 真实执行未授权 / 实际模型未核验”，并进一步区分独立会话的配置层预检、真实会话事实、会话目录冲突、相同会话与实际策略通过；未真实执行时不生成模拟 `runId`，也不提示“仅满足独立会话策略”。模型核验与会话证据分开判断：注入的 `verified` 事实必须匹配角色固定连接、当前连接、事实携带连接、真实 `real_cli`/`isAi` 来源、请求模型、预期家族与 gateway attestation；即使模型未核验，只要真实 AI CLI 会话事实明确携带并匹配固定/当前连接 ID、版本和 provider，仍可满足 `independent_session`，但不会升级为 `strict_cross_model`。角色固定连接过期或任一元数据不符时，该事实不计为当前角色会话证据；mock、fake_cli、legacy_unverified 或非 AI 来源即使带 `runId` 也不计入。`executionFacts.note` 始终依据原始会话事实区分目录配置冲突、相同会话和不同会话，不会被冲突后的结论反推误导。Tester `realSessionObserved` 使用同一来源与连接绑定规则；HTTP 不提供手工通过或核验事实开关。
- **快照**：冻结结果包含客户/API可见的结构配置、连接引用版本、三层来源、离线检查与阻断原因、项目硬性限制和 SHA-256 哈希，以及可复用的脱敏 `ExecutionProfile`；`containsCredentials=false`、`executionAuthorized=false`、`executable=false`。读取时同时校验 SQLite 独立列 `id`、`created_at`、`snapshot_hash` 与 payload 对应字段，并校验 schema、顶层允许字段、未知/敏感字段、`previewDigest`、重算内容哈希、角色结构与 URL 安全边界；损坏记录保留在 SQLite 中但被详情明确阻断，并在列表的 `invalidSnapshots` 中标记诊断，UI 同步显示。该哈希只验证本地数据一致性，不等同于可信来源签名或认证。后续修改模板、连接或项目不会改变快照内容。
- **安全与持久化**：增量表位于同一工作台 SQLite：`workbench_connections`、`workbench_role_templates`、`workbench_project_role_bindings`、`workbench_config_snapshots`；连接/模板/绑定采用 `configVersion` 乐观锁，项目删除级联清理绑定。输入在边界做运行时校验，未知敏感字段（`apiKey`/Token/Cookie 等）被拒绝；数据库、API、快照和日志只含环境变量名/受控引用，不含真实密钥、认证头或账号会话内容。
- **界面与验证**：角色设置拆分为“角色配置 / 连接管理 / 个人模板 / 生效预览”，项目详情提供模板绑定、角色覆盖与恢复继承。真实 Chrome 覆盖连接/模板配置、单角色编辑、共享连接冲突恢复、多个连接同时失效后的逐项恢复、覆盖取消/全部清除/跨角色保留、策略切换立即失效、另一客户端修改后旧预览冻结被拒、项目/模板/角色切换草稿隔离、覆盖隔离、预览冻结、服务重启与 390px 窄屏；截图位于 [docs/screenshots/v03a2](docs/screenshots/v03a2)。普通测试使用临时数据库、临时 Git 仓库与临时截图目录；`UPDATE_SOLOFORGE_SCREENSHOTS=1` 才写入文档截图。
- **当前离线自检**：`test/roleConfig.test.ts`（20 项）、`test/roleConfigApi.test.ts`（1 项）、`test/roleConfigBrowser.test.ts`（1 项）；全量回归为 **294 项通过、0 失败、0 跳过**。V03-A1、V02-A/B/C 与 V01 兼容回归均保留。以上是开发自检，不代表独立验收通过；真实连接可用性、实际模型/路由和真实执行仍未验证。

## V03-B1 Web 任务创建与离线启动（开发自检完成，待独立复验）

V03-B1 在现有工作台“任务”页开放新建、预览确认、启动、列表与按 `taskId` 恢复查看。它复用 V03-A2 的 `RoleConfigService` 解析与不可变快照，并复用 V02-C 的 `V02COrchestrator`、`runV02CFourRoleTask()`、SQLite 状态机、事件、租约、候选授权和证据链；没有另建任务系统。详细接口、绑定字段、幂等与限制见 [V03-B1 任务接口说明](docs/v03b1-tasks.md)。

- **登记项目与离线副本分离**：任务只接受已登记 `projectId`，服务端重新只读核验 canonical path、Git 根目录、仓库实体身份、分支和基线 HEAD，并绑定项目 `configVersion`、`repositoryIdentity` 与 HEAD SHA。预览与创建前按 canonical path 检查状态数据库、证据目录、任务证据目录与临时工作区是否和**所有已登记项目**的 worktreeRoot、gitDir、commonDir 重叠，覆盖直接目录、路径别名和符号链接；重叠时以 `runtime_path_overlap` 阻断，不创建 `.soloforge` 或任务。
- **任务意图与固定样例**：用户可填写标题、自然语言需求、补充约束与更严格的限额；前后端共用同一规范化规则，对标题与需求去除首尾空白并统一 CRLF/CR/LF，空或纯空白的约束统一为 `null`。规范化后的意图用于服务端请求摘要、浏览器持久化指纹和冻结记录，等价输入会复用同一幂等键；任务确认成功后清除未确认记录，用户再次创建相同意图会获得新键并开始新任务。V02-C 现阶段只接受内置 deliveryFilter 固定需求。
- **四角色与单次覆盖**：任务预览使用“单次覆盖 > 项目覆盖 > 个人模板”的服务端解析结果，逐角色展示工具、连接、请求模型、实际模型核验状态、权限、计费来源和字段来源。单次覆盖只进入本次任务快照；跨角色切换保留显式覆盖，清除当前角色不丢弃其他角色，切换项目立即清理。任务只允许 `offline_mock_fixture`；`strict_cross_model` 在离线 Mock 下明确阻断，不自动降级为 `independent_session`，独立会话配置也不会被展示成真实会话或跨模型核验证据。
- **预算与披露**：沿用 V02-C 默认限额（单阶段 15 分钟、累计 45 分钟、返工 2 轮、角色启动 12 次、安全重试 2 次）并允许任务内进一步收紧。每角色 `maxLaunches` 冻结进配置快照，在 `startAttempt()` 写入额度账本和派发前校验；Developer 上限为 1 时，第二次返工派发会以 `execution_limit_exceeded` 阻断，事件保留在 `pre_dispatch`。角色启动是逻辑编排派发口径：离线 Mock 不启动真实 CLI，真实 CLI 模式一次角色派发对应一次逻辑 CLI 启动上限。界面分开显示全局/角色级启动、程序验证、真实 CLI、模型 API 请求、Token 与费用；离线 Mock 的 CLI/API 请求为 0，Token 与费用保持 `unknown`，不按零计费。
- **预览、创建与幂等**：`POST /api/tasks/preview` 生成覆盖项目档案/基线、配置摘要、任务输入、预算和执行模式的任务级 `previewDigest`；重新预览开始时立即清除旧预览与旧确认状态，旧异步响应按序号丢弃。创建时重新解析配置、重新检查项目并校验摘要。配置快照插入、任务、需求版本、初始节点、V02-C 策略和绑定元数据在同一 `SqliteStateStore` 写事务中提交，进程在快照插入后、任务插入前被终止也会整体回滚；同键并发重试只保留一份快照和一个任务。浏览器在 POST 前把规范化未确认键与意图指纹持久化到 localStorage；已知 4xx 显示“服务端拒绝、未创建”，网络/5xx 显示“执行结果未知”，重新检查、再次确认与刷新都会先按原键找回原任务，幂等查询失败时禁止新 POST 和生成新键。
- **持久化与重启**：沿用同一工作台 SQLite 文件中的 V02-C 既有任务表，未新增平行任务表或破坏 V01/V02 数据库。任务绑定除逐字段校验外还保存创建时冻结数据的独立 SHA-256 摘要，覆盖标题、需求、约束、项目身份、HEAD、configVersion、路径与幂等关联；列表、详情、按键查询和重放统一 fail-closed，不读取当前项目实时元数据重算。`TMPDIR` 记录属于冻结环境数据，改变后历史任务仍可读取；只有真正恢复执行时才检查当前临时环境，安全边界变化会在任何派发前阻断。
- **结果语义与证据诊断**：交付资格必须同时满足当前任务状态严格为 `ready_for_delivery`、绑定完整、配置有效、证据有效和最终候选授权有效。`failed`、`blocked`、`cancelled` 或历史 `completed` 即使仍能找到旧通过报告，也不得继承交付资格；报告和证据保留供诊断。API 始终返回 `realDeliveryAuthorized=false`。
- **本地安全与界面**：继续使用回环 Host、同源 Origin/Fetch Metadata、HttpOnly 会话 Cookie、256KB JSON 上限、统一错误与脱敏；浏览器只提交项目 ID、规范化任务意图、角色覆盖和预览摘要，不提交任意路径或 Shell 命令。Vue 任务页拆分 `TaskWorkbench`、`TaskCreatePanel`、`TaskDetailPanel`，覆盖项目/角色/覆盖异步隔离、新预览响应与 DOM 确认态隔离、未确认幂等键恢复、串行轮询、失败退避、卸载清理、离线披露、错误与窄屏布局。
- **离线复验与截图**：`test/workbenchTaskService.test.ts`（18 项）、`test/taskIntentNormalization.test.ts`（2 项）、`test/workbenchTaskApi.test.ts`（1 项）和 `test/workbenchTaskBrowser.test.ts`（4 项）覆盖上述规范化、状态门禁、跨项目路径、完整绑定摘要、TMPDIR 历史与环境分离、真实 `SIGKILL`、慢轮询、重新预览竞态、数据库任务/编排次数及桌面/窄屏。脱敏截图位于 [docs/screenshots/v03b1](docs/screenshots/v03b1)。
- **当前开发自检**：`npm test` 固定以最多 3 个测试文件并发执行，全量为 **319 项通过、0 失败、0 跳过**（原有 294 项全部保留）。这仍是开发自检，不代表独立验收通过；V03-B1 不提供差异审阅、人工裁决界面、取消/恢复执行 UI、真实仓库执行、真实模型调用、后台守护、飞书通知或 Git 推送。

## V03-B2 候选代码审阅与验收证据可视化

V03-B2 在既有“任务”页的任务详情视图中补全只读审阅能力，覆盖执行时间线、候选切换与相对冻结基线的封存 Diff、A→B 返工变化、逐项验收证据、硬性检查、Reviewer 结论与独立性核验、交付摘要以及确定性中文提交建议。详细接口、安全边界与证据关联说明见 [V03-B2 审阅说明](docs/v03b2-review.md)。

- **复用既有编排与统一证据校验器**：新增 `src/workbenchEvidenceValidator.ts`、`src/workbenchReviewService.ts` 与 `src/diffParser.ts`，由 V03-B1 与 V03-B2 共享同一份登记证据与合同校验链：统一核对 `candidate_diff` 唯一有效登记记录、路径隔离、逐段防符号链接、SHA-256 与按 `evidenceType` 复用的 `v02bContracts.ts` / `isV02CFourRoleReport` 正文身份校验；Diff 解析器在 Hunk 行计数内区分 `---`/`+++` 代码行与文件头，避免误切文件；未新增平行状态机或前端授权复制逻辑。
- **只读按需 API 与安全隔离**：在 `src/workbench.ts` 新增三个只读 `GET` 接口（`/api/tasks/:taskId/review`、`/api/tasks/:taskId/candidates/:candidateId/diff`、`/api/tasks/:taskId/evidences/:evidenceId`），延续回环 Host、同源 Origin/Fetch Metadata、HttpOnly 会话 Cookie、参数白名单与脱敏防护，拒绝任意本地文件路径、跨任务/跨候选/跨版本引用及符号链接逃逸；受控证据接口即便未传可选查询参数也始终执行正文身份合同校验，校验失败不返回可信正文；保持 `/api/tasks` 列表轮询精简。
- **证据完整性分级、四重门禁与旧方案不回退**：区分“最终候选必要证据链”与“历史非必要证据”；前者缺失、损坏、身份不符或为符号链接时，任务列表、任务详情、审阅视图与 Diff 接口同步撤销 `fixtureDeliveryEligible` 与授权展示，后者仅提示诊断而不误伤最终候选。当前 `deliverySummary` 与 `hardChecks` 严格绑定当前最新测试方案，绝不回退旧方案冒充当前通过；`realDeliveryAuthorized` 固定为 `false`。
- **中文工作台审阅界面**：在 `TaskDetailPanel.vue` 中整合顶部结论/阻塞概览与键盘可导航分区（`TaskTimelineSection`、`TaskCandidateDiffSection`、`TaskAcceptanceSection`、`TaskDeliverySummarySection`、`EvidenceInspectorDrawer`），通过请求序号与 `AbortController` 防止快速切换串扰，切换候选时立即中止并清空证据抽屉；当外部最新 `props.task` 与旧审阅缓存冲突或 `/review` 刷新失败时立即停用旧授权展示，始终呈现错误诊断与重试入口；支持 URL 刷新恢复、长代码横向滚动、文件折叠与 390px 窄屏适配。
- **离线验证**：在 Node 24.14.1 隔离副本中通过类型检查、构建和 339 项测试（0 跳过），覆盖 Tester 产物错配、补测修订丢失、双向状态冲突、审阅重试和后台轮询。验证使用临时仓库、Mock 角色与真实浏览器，不代表真实模型或交付授权。

## V03-B3 本地人工裁决、任务取消与安全恢复

V03-B3 在既有“任务”页的任务详情视图中补全本地人工裁决、二次确认任务取消与手动安全恢复控制，复用既有 `V02COrchestrator`、`resumeV02CFourRoleTask` 与回环 HTTP 安全边界。详细说明见 [V03-B3 控制与恢复说明](docs/v03b3-controls.md)。

- **本地人工裁决**：展示待裁决问题、描述、选项、推荐标识、需求变更标识、影响、关联证据与过期时间；后端 `POST /api/tasks/:taskId/decisions/:decisionId` 统一校验归属、选项合法性、过期状态、`stateVersion` 并发与幂等重放。涉及需求变更的选项会创建新需求版本并作废旧验证/审阅/授权记录；裁决不得绕过硬性检查、独立审阅、预算与交付门禁。
- **诚实取消（二次确认）**：支持取消 `queued` / `running` / `waiting_decision` / `cancelling` 任务，`POST /api/tasks/:taskId/cancel` 触发 `AbortController` 并在限定窗口内等待退出确认；仅确认进程退出并释放租约后才返回 `cancelled`，未确认退出时如实保留 `cancelling` 或转入 `needs_inspection`，绝不伪造已取消；已取消任务拒绝迟到裁决或恢复。
- **安全恢复**：`GET /api/tasks/:taskId/recovery` 仅只读展示恢复结论、阻断项、未封存尝试、证据异常与租约状态；刷新页面绝不自动续跑。`POST /api/tasks/:taskId/resume` 经绑定、快照、路径隔离与 `inspectRecovery()` 核查后，严格复用原冻结配置、剩余预算与已验证证据继续执行，运行中重复触发幂等保护。
- **新增测试**：`test/workbenchControlsService.test.ts`、`test/workbenchControlsApi.test.ts` 与 `test/workbenchControlsBrowser.test.ts` 覆盖服务层、HTTP API、重启恢复、租约异常与桌面/390px 浏览器场景；保持 `realDeliveryAuthorized=false`，不包含 v0.4 后台守护、飞书通知或远端推送。

## v0.3.1 工程治理

[治理范围与复验步骤](docs/v031-governance.md)涵盖需求识别、跨标签提交恢复、预算结算以及编排、场景和工作台契约的拆分。发布版本和权限保持不变。

## V03-C 隔离项目演练

工作台默认使用内置固定样例。新建任务时可选择[隔离项目演练](docs/v03c-isolated-practice.md)，从登记仓库的冻结基线创建无远端副本。离线角色替身生成补丁，SoloForge 用本地工具链实测候选页面。任务详情可查看逐项证据、拟建分支与建议提交信息。演练不运行目标仓库脚本、不调用真实模型，也不授权提交或推送。

## V02 真实跨模型：当前已实现边界（待独立复核）

四份角色配置和显式授权同时提供时，`four_role_v02c` 使用外部 CLI。未提供配置的普通演示仍是 Mock，Fake CLI 只能通过测试钩子注入。可用 `npm run build` 后执行 `node --test dist/test/v02External.test.js` 离线复现外部进程链路；这不证明上游模型身份或真实计费。

Designer 冻结四条验收项；Tester 只返回每条验收项的状态序列，由本地固定断言生成、封存并重放测试，拒绝可执行代码。Developer 只改临时样例的 `src/deliveryFilter.mjs`。程序在干净副本上运行原有断言及 Tester 新用例，外部模式启用 Node 权限限制和空环境。Reviewer 只读审查冻结需求、差异与实测结果。证据不足时保留原用例，追加新数据重测同一候选；实现缺陷则另起 Developer 和 Reviewer 会话，重新验证。静态检查和 Node 权限限制不是 OS 级沙箱，仅限受监督虚构样例。

已提供四个脱敏模板：

- `docs/examples/v02-real-designer-codex-openai.example.json`：Codex CLI + OpenAI 账号订阅，只读 Designer。
- `docs/examples/v02-real-tester-codex-deepseek.example.json`：Codex CLI + DeepSeek 官方 API，Tester 独立只读。
- `docs/examples/v02-real-developer-claude-gateway.example.json`：Claude Code CLI + Anthropic Messages 兼容网关，Developer 仅写白名单样例；base URL/token 均通过独立环境变量引用，不写死端口或凭据。
- `docs/examples/v02-real-reviewer-codex-openai.example.json`：Codex CLI + OpenAI 账号订阅，Reviewer 独立只读。

所有模板默认 `allowRealExecution=false`、`allowSendRepoContent=false`、单次 `maxCliLaunches=1`；真实调用仍需用户显式授权。Tester 在旧 V01 路径继续被 `role_not_implemented` 拒绝，仅专用 V02 路径显式启用只读 Tester。

```bash
# 零模型调用的四角色离线预检/披露：只检查本机 CLI 信任身份、凭据存在性、隔离目录、费用来源与停止条件
node dist/src/cli.js preflight-v02-real \
  --designer-config docs/examples/v02-real-designer-codex-openai.example.json \
  --tester-config docs/examples/v02-real-tester-codex-deepseek.example.json \
  --developer-config docs/examples/v02-real-developer-claude-gateway.example.json \
  --reviewer-config docs/examples/v02-real-reviewer-codex-openai.example.json \
  --independence-policy strict_cross_model --json
```

预检输出是 `v02-real-four-role-plan.1`，明确标记 `offlineOnly=true`、`simulated=false`、`realExecutionPerformed=false`。它分别展示四角色请求模型、连接/网关、认证来源、billingMode、隔离评估、CLI 版本和预检问题；Developer/Reviewer 严格模式配置家族差异只是预检投影，运行时仍必须由适配器可信实际模型证据证明，同一模型/未核验/路由漂移不得自动降级。Tester 模型独立性单独展示，但不替代 Developer/Reviewer 的交付独立性判定。

**离线复核模型身份**：查看报告用 `report`；复核当前已封存的 V02-C 报告用以下命令，不启动角色 CLI、不重跑任务。仅接受报告 ID。使用非默认状态库时追加 `--state-db <file>`。

```bash
node dist/src/cli.js audit-v02-identity <v02cId> --evidence-dir <原证据目录> --json
```

命令以只读方式打开原 SQLite，核对报告摘要、任务策略、各次执行记录。对已授权候选重新核对程序验证与审查证据，按候选绑定的 Developer 和 Reviewer 尝试复算严格独立性。仅真实、原始策略严格、授权仍有效且模型身份复核通过时返回 0。诊断、模拟、身份未核验或证据异常均非零；不修改历史状态，不代替人工版本验收。

- 官方直连需要受信完成事件的实际模型字段。仅有请求名、初始化参数、模型自述或用量数字不足。Codex 的完成事件未必提供模型标识；缺失时保留 `unverified_missing_model`。
- 经网关还需要审查过的可信连接和终态 `upstream_attestation`（`verified_upstream_model`、`request_id`）。这是 SoloForge 适配约定，不假设所有 CLI 都能透传。Codex 也识别完成事件的 `response.upstream_attestation`；Claude 的多模型用量字典不能独自决定实际模型。冲突的请求 ID、路由或具体版本不得认证。
- 未提供可信证明时不要仅修改信任开关。先核对连接是否支持上述回传；静态预检不能承诺真实运行时返回身份。

**真实运行前**：仅在本机单独准备四份配置，核对实际模型、隔离会话目录和计费来源。模板中的模型名只是示例。网关必须使用 Anthropic Messages 的 Base URL 和同一来源的凭据；不写入仓库。模板默认关闭执行，且网关未配置可信上游证明，因此直接使用示例会阻塞。不能为通过检查而伪造信任或把回显当作证明。严格验收要求 Developer、Reviewer 具有可核验且不同的模型及家族，其他角色仍遵守各自的 strictModelVerification。

以下为 zsh/bash 操作示例，四个变量均指向用户复核的本地配置文件路径。先检查预检输出，单独批准后才执行付费步骤，勿批量运行。默认上限为 12 次角色启动、2 轮开发返工、2 次安全重试、单阶段 15 分钟、累计执行 45 分钟。以下示例收紧为 6 次角色启动、1 轮返工；一次启动可能产生多次 API 请求，不能保证总金额。Designer 和 Reviewer 使用订阅额度，Tester 和 Developer 按所选 API 与网关计费。

```bash
roles=(--designer-config "$DESIGNER" --tester-config "$TESTER" --developer-config "$DEVELOPER" --reviewer-config "$REVIEWER")
limits=(--independence-policy strict_cross_model --max-role-starts 6 --limit-rework 1)
node dist/src/cli.js preflight-v02-real "${roles[@]}" "${limits[@]}" --json
```

```bash
# 仅在 readyForUserApproval=true 且获得本次真实演练授权后执行
node dist/src/cli.js task run --workflow-mode four_role_v02c "${roles[@]}" "${limits[@]}" --allow-real-execution --accept-count-and-time-limits --json
```

新建外部四角色任务时，需用 `--accept-count-and-time-limits` 明确接受次数与时间限额。该参数不提供金额硬上限，省略时不会启动角色。续跑沿用原任务已冻结的策略。

查询用 `task show <taskId>` 或 `report <v02cId>`；取消用 `task cancel <taskId>`。如需继续，先核查任务状态，重新获得授权后用 `task resume <taskId> "${roles[@]}" --allow-real-execution --json`，继承原策略和剩余额度。配置、连接或可执行文件身份改变时拒绝续跑。退出未确认则保留阻塞租约，需人工核查。报告按角色记录启动、模型核验、Token、缓存、重试及计费来源；未知请求量和费用不按零计。

## 目录结构

- `src/cli.ts`：CLI 入口（`demo` / `preflight` / `design` / `run` / `review` / `collab` / `task` / `report` / `list`）
- `src/stateTypes.ts`：V02-A 任务/需求版本/节点/依赖/尝试/候选/证据/事件/租约严格类型与四层合法状态转移表
- `src/stateStore.ts`：基于 `node:sqlite` 的本地持久化存储、Schema 版本与迁移管理、V02-C 增量表与独立 `addon_migrations` 审计、WAL + 并发忙重试、`BEGIN IMMEDIATE` 事务及数据库级单写入者工作区租约（含 `waiting_decision` 仓库保留态）
- `src/taskOrchestrator.ts` 保留公共入口，管理任务、需求版本、租约、尝试和状态迁移。
- `src/orchestration/` 负责完成事件事务、证据核验、后继派发、取消、授权、恢复和阶段预算，详见[模块边界](docs/v031-governance.md#模块边界)。
- `src/isolatedWorkspace.ts` 负责隔离工作区，`src/scenarios/feedrelay/` 实现特定演练。
- `shared/contracts/` 定义工作台公开契约，`src/workbenchContracts.ts` 随类型检查验证后端返回值。
- `test/helpers/` 复用 CLI、浏览器、HTTP、任务和连接测试准备。
- `src/taskCli.ts`：V02-A / V02-B / V02-C `task` 子命令实现（`demo`/`demo-v02b`/`demo-v02c`/`create`/`run`/`list`/`show`/`events`/`inspect`/`resume`/`cancel`/`decisions`/`decide`）与离线演示路径
- `src/v02cTypes.ts`：V02-C 策略、额度、裁决、分歧、补测修订、失败观察与汇总报告类型
- `src/v02cPolicies.ts`：限额上下界、用量汇总、派发前额度校验、客观失败签名/无进展判定、硬检查静态扫描与歧义选项
- `src/v02cOrchestrator.ts`：V02-C 专用编排器（事务化派发/完成/证据绑定、统一下一步决策、裁决请求与幂等处理、额度账本、恢复审计、严格授权与硬检查复核）
- `src/v02cRunner.ts`：V02-C 离线四角色执行器（可控时钟、补测/重审/重试、无进展与限额停止、人工等待释放计算槽、结构化报告）
- `src/v02cReport.ts` / `src/v02cDemo.ts`：V02-C 报告 ID/路径与成功语义校验、CLI 演示和汇总输出
- `src/v02bFixture.ts`：V02-B 最小虚构投递记录样例（`src/deliveryFilter.mjs` + 受保护 `src/sender.mjs`、AC-1..AC-4 冻结验收单、含 AC-3 可复现缺陷的候选 A 与修复后的候选 B）
- `src/v02bContracts.ts`：V02-B 严格报告/计划/用例/返工单合同校验（验证器、编排器、Reviewer 与最终授权共用）
- `src/v02bVerifier.ts`：V02-B Tester 独立出题封存器（仅基于冻结需求与基线生成 `plan.json` + `independent-cases.mjs`）与非 Agent 程序化干净副本验证器及最小失败返工单生成器
- `src/v02bRunner.ts`：V02-B 离线四角色闭环编排执行器（复用 V02-A SQLite 状态机、租约、事务交接与双证据授权校验，支持最多一次受控返工与断库重开续跑）
- `src/v02bReport.ts`：V02-B 汇总报告 ID/路径解析与运行时结构校验（兼容既有历史报告读取链路）
- `src/rolePermissions.ts`：工具无关的角色权限矩阵（Designer 只读、Developer 候选工作区、Tester 独立验证区未实现拒绝、Reviewer 只读）
- `src/executionConfig.ts`：工具 / 认证方式 / 服务商 / 模型 / 执行策略解耦配置模型与严格校验（含独立 `account_session_home_env` 边界检查、第三方 Responses API `providerConfig` 与 `billingMode` 计费口径区分）
- `src/adapter.ts`：最小执行适配器抽象接口（`ExecutionAdapter`、离线预检与统一输入输出模型）
- `src/adapterCommon.ts`：跨 CLI 共享受信任路径校验、二进制指纹绑定、版本解析、规范模型家族与上游模型核验逻辑
- `src/mockAdapter.ts`：离线确定性测试替身适配器（封装 `src/mockActor.ts`；只读角色默认执行 `no_change` 且拒绝可写场景，保留显式越权反例测试钩子）
- `src/claudeCodeAdapter.ts`：Claude Code CLI 离线预检与隔离执行适配器（不硬编码路径/密钥/模型，不使用跳过权限参数）
- `src/codexCliAdapter.ts`：角色解耦的 Codex CLI 离线预检与隔离执行适配器（同时支持独立 `CODEX_HOME` 账号会员授权与第三方官方 Responses API 受控 `config.toml` + `--strict-config`、`--no-daemon` 与 `--output-schema`）
- `src/designRunner.ts`：只读产品设计编排器（需求/指引/代码基线分析、OpenAI 严格 JSON Schema 兼容、`needs_clarification` / 未决问题阻断、编号验收标准强校验、统一模型身份校验与前后只读快照校验）
- `src/crossModelIndependence.ts`：跨模型独立性核验引擎（区分工具/会话/模型/规范家族，严禁未知时自动降级）
- `src/reviewRunner.ts`：独立只读审查编排器（自动继承或严格核验 Developer 绑定的冻结需求与 1 对 1 编号验收项、候选补丁与逐条测试证据绑定、上游阻断状态继承与交付资格分离、信息与会话隔离、前后只读快照校验、`v2-canonical-json` 候选指纹与可复用性校验）
- `src/collabRunner.ts`：V01-C2 多角色协作编排器与多角色离线预检披露（串联 Designer → Developer + 程序化验证 → Reviewer，禁止跨角色共用独立 `CODEX_HOME`，按会员额度与 API 计费分开统计）
- `src/runner.ts`：适配器无关开发编排器（支持消费冻结 Designer 报告并落盘 `frozenDesignId` / `frozenAcceptanceCriteria`、授权门禁、离线预检、单写入锁、隔离配置目录、基线/候选/干净副本复现验证、报告落盘与重读）
- `src/fixture.ts`：一次性临时目录样例生成器与真实仓库路径拒绝校验
- `src/processExecutor.ts`：受控子进程执行器（`shell: false`、最小环境变量、输出字节上限、进程组超时/取消回收与退出确认）
- `src/writerLock.ts`：单写入者锁与未确认退出重跑阻塞机制
- `src/workspaceDiff.ts`：运行前后快照、差异生成、越界/符号链接检查与干净副本受控补丁复现
- `src/independentAssertions.ts` / `src/verifier.ts`：位于工作区外的独立断言与外部验证器（基线 / 候选 / 干净副本）
- `src/redaction.ts`：日志、文本响应、开发/设计/审查/协作报告敏感信息脱敏与安全相对证据路径解析/历史报告归一化
- `src/types.ts`：严格类型定义、独立可信任务约束核验及 `v01-a.1`/`v01-b.1`/`v01-b.2`/`v01-c.1`/`v01-c.2` 报告校验
- `test/v01a.test.ts`：V01-A 全部 25 项离线自动化测试
- `test/fakeClaudeCli.ts` / `test/v01b1.test.ts` / `test/v01b2.test.ts`：本地 Fake Claude CLI 替身与 V01-B1/B2 全部离线自动化测试
- `test/fakeCodexCli.ts` / `test/v01c1.test.ts`：本地 Fake Codex CLI 替身与 V01-C1 全部 23 项离线自动化测试（含角色权限矩阵、产品设计、独立只读审查、9 类反例及独立评审回归测试）
- `test/v01c2.test.ts`：多角色协作、冻结验收依据、认证和计费分离、Claude 流式解析、Codex 事件归属与模型核验、失败阻断和取消回收。
- `test/v02a.test.ts`：V02-A 全部 12 项离线自动化测试（覆盖 A1–A12：真实 SQLite 持久化、事件 ID/业务指纹去重、迟到事件拒绝、多依赖汇合、候选 A/B 隔离、事务提交前故障注入回滚、双独立 OS 进程竞争、崩溃重启与未封存核查、取消保现场、证据篡改/非法转移拦截及 CLI 观测）。
- `test/v02a_rework.test.ts`：V02-A 独立评审返工 7 项离线回归测试（覆盖 P1-1..P1-5 与 P2-1..P2-2：统一 `candidateDigest` 与报告正文核验、跨进程真实取消与未确认退出阻断、创建/续跑严格分离、续跑意图与配置快照校验、完成事件封存与退出确认拦截、多次暂停续跑 `collabId` 关联及 `fan_in_verify` 未实现阻断）。
- `test/v02a_rework2.test.ts`：V02-A 二次复验与收尾 8 项离线回归测试（覆盖取消确认归属、连接身份校验、取消撤销授权、恢复执行限制与证据目录解析等）。
- `test/v02b.test.ts`：V02-B 离线四角色闭环 6 项自动化回归测试（覆盖完整四角色闭环与角色隔离、跨候选真实通过报告/篡改外部标签反例、失败事件重放与断库重开续跑、零断言/验证异常/Reviewer 证据不足/B 再次失败无第三轮、严格跨模型策略不降级与测试计划防篡改）。
- `test/v02b_rework.test.ts`：V02-B 独立验收返工 15 项反例回归（覆盖 5 个 P1 与 3 个 P2：授权与节点/attempt 绑定、全量用例合同、依赖绑定返工单、封存证据与异常收尾、Reviewer clean replay、编排依赖、固定样例需求校验、跨进程恢复及 `report` 命令）。
- `test/v02b_rework2.test.ts`：V02-B 第二轮独立验收返工 5 项反例回归（覆盖持久化独立性策略与重开库授权复核、损坏证据结构化诊断、成功汇总一致性及 `list/report` ID 一致性）。
- `test/v02b_rework3.test.ts`：V02-B 最后一轮验收返工 3 项反例回归（覆盖损坏 `receivedReworkHandoff` 的普通/JSON 输出与失败报告重读，以及成功汇总的最终验证证据、失败项和授权证据 ID 集合一致性）。
- `test/v02c.test.ts`：V02-C C01～C18 共 18 项离线回归，覆盖硬检查优先、补测复用候选与新方案版本、裁决全生命周期、无进展/不同缺陷、角色与时间限额、可控时钟、人工等待、重启恢复、幂等额度、环境隔离、严格策略、兼容增量表和 V02-B 回归。
- `test/v02c_rework.test.ts`：第一轮独立验收返工 13 项反例，覆盖续跑参数隔离、真实墙钟计时与重启累计、预取消与同进程/真实 OS 子进程取消、统一授权、事务内完成事件校验、同时间戳 20 次补测版本选择、终态幂等、成功报告语义、CLI 场景真实性与显式覆盖。
- `test/v02c_rework2.test.ts`：第二轮独立验收返工 6 项反例，覆盖终态摘要复核（取消及设计/方案/diff 缺失）、审批前设计证据丢失的事务回滚、Developer/Verify 未确认退出与确认取消、人工裁决后终态 `collabId`、严格独立性/旧候选/通过状态语义。
- `test/v02c_rework3.test.ts`：第三轮独立验收返工 4 项（1 个 P1 的未确认/确认两组真实 OS 子进程 + 独立 CLI 取消对照、2 个 P2），覆盖跨进程取消与未确认退出优先级、取消后重复恢复幂等、严格家族事实以及所有终态旧候选授权限制。
- `test/v02c_rework4.test.ts`：6 项，覆盖 Verify 未确认退出与跨进程取消、测试计划或候选 diff 缺失、日志或报告写入失败的组合，以及历史成功报告保护、取消报告幂等复用和摘要不符后的恢复。
