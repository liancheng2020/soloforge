# SoloForge（V01-A / V01-B1 执行适配器与离线预检）

当前仓库已完成 **V01-A** 并实现了 **V01-B1**：在保留离线固定样例（`removeEmptyTags`）与 `MockAdapter` 的基础上，抽象了最小 `ExecutionAdapter` 接口，新增 `ClaudeCodeAdapter`、独立执行配置模型（Role / CLI / Connection / Model / Execution Policy）、离线预检（`preflight`）、干净副本复现验证（clean-copy replay）及费用/模型核验报告（当前 Schema `v01-b.2`，同时兼容重读 `v01-a.1` 与历史 `v01-b.1` 报告）。

> **明确边界：**
> - V01-B1 仅执行离线预检与本地 Fake CLI 自动化验证，**默认关闭真实 AI CLI 执行**（需配置 `policy.allowRealExecution=true`、`policy.allowSendRepoContent=true` 及 CLI 显式 `--allow-real-execution` 授权）；不自动进入 V01-B2 真实模型联调。
> - 不接受真实仓库路径（传入 `--repo` 将直接阻塞拒绝）；仅在一次性临时目录创建只含虚构数据的样例副本。
> - 不包含 V01-C、Web 工作台、SQLite、飞书通知或 Git 推送；不修改用户全局 Claude Code 配置。
> - 差异扫描、越界路径校验、符号链接逃逸检查与独立 CLI 配置目录用于守住样例边界，**不能替代操作系统级进程/文件系统隔离**。

## 运行环境与工具链

- **Node.js：** `>=22.12.0`（本轮实测环境为 macOS / Node.js `v24.14.1`；其他平台未经实测，不列为已支持）
- **本机 Claude Code CLI 离线预检实测版本：** `2.1.351 (Claude Code)`（最低兼容要求 `>=2.0.0`）
- **包管理器与锁文件：** `npm` + `package-lock.json`
- **运行时依赖：** 无（全部使用 Node.js 标准库与 `node:test`）
- **开发依赖（仅用于编译与严格类型检查，安装与运行时联网分离）：**
  - `typescript`（`^5.8.0`，Apache-2.0）：严格模式 TypeScript 编译与类型检查
  - `@types/node`（`^22.15.0`，MIT）：Node.js 标准库类型声明

## 快速开始（从干净目录复现）

```bash
# 1. 安装开发依赖（依赖安装阶段需要可访问 npm 仓库或本地缓存）
npm ci

# 2. TypeScript 严格类型检查（完全离线）
npm run typecheck

# 3. 编译并运行 V01-A（25 项）与 V01-B1（16 组）全部自动化测试（完全离线）
npm test

# 4. 运行固定样例离线演示（完全离线，在临时目录执行）
npm run demo

# 5. 运行 Claude Code CLI 离线预检（仅检查版本、参数能力、凭据环境变量是否存在；零模型调用、零费用、不打印密钥）
npm run preflight -- --config docs/examples/v01b1-execution-config.example.json
npm run preflight -- --config docs/examples/v01b1-execution-config.example.json --json

# 5b. 运行 V01-B2 离线预检并输出真实执行前披露清单（展示即将发送的虚构样例、模型、权限、超时与费用边界；零模型调用）
npm run preflight -- --config docs/examples/v01b2-real-execution-config.example.json --disclosure

# 6. 查看历史运行列表与重新读取运行报告（支持直接传入 CLI 输出的 <runId>/report.json）
npm run soloforge -- list
npm run soloforge -- report <runId>
npm run soloforge -- report <runId>/report.json --json
```

每次运行都会在 `--evidence-dir`（默认 `.soloforge/runs`，已被 `.gitignore` 忽略，不入 Git）下的 `<runId>/` 目录独立落盘 `report.json`、`workspace.diff`、`actor.stdout.log`、`actor.stderr.log`、`baseline-verifier.json`、`candidate-verifier.json`（V01-B1 额外落盘 `clean-replay-verifier.json`），多次运行互不覆盖。报告内仅记录相对 `--evidence-dir` 的安全路径（如 `<runId>/workspace.diff`），避免暴露宿主机目录名中的敏感信息并拒绝路径穿越；`report` 命令可直接重读 CLI 输出的 `<runId>/report.json`，同时兼容重读 `v01-a.1` 与历史 `v01-b.1` 报告（历史 `v01-b.1` 缺失来源与隔离元数据时自动标记为 `legacy_unverified`，绝不推断为真实模型调用或真实费用）。

## 执行配置与离线预检（V01-B1）

执行配置将以下 5 项独立管理（见示例 [docs/examples/v01b1-execution-config.example.json](docs/examples/v01b1-execution-config.example.json)）：

- **Role**：`developer` / `designer` / `tester` / `reviewer`
- **CLI Tool**：`mock` 或 `claude_code_cli`；正式配置中 `claude_code_cli` 仅接受受信任命令名 `claude`（仅允许来自系统/NVM/Homebrew/npm/官方安装器等受信任安装来源，或由用户在 `tool.approvedExecutablePath` 显式批准的绝对路径），始终拒绝项目目录、临时目录与全局可写目录内的同名程序；预检与执行阶段通过实际路径与文件 SHA-256/inode 绑定同一可执行程序身份，发生变化立即阻塞（`executable_identity_changed`）；Fake CLI 仅限内部测试钩子注入
- **Connection**：连接名、服务商、协议（`anthropic_messages_compatible`）、网关地址、`authType` 与仅含环境变量名的 `credentialEnvVar`（拒绝明文密钥）
- **Model**：`requestedModel`、`expectedModelFamily`、`strictModelVerification` 与可选 `trustedAliasTarget`。报告分开记录 `requestedModel`、`returnedModel` 与 `verifiedUpstreamModel`，同一模型家族的不同型号（如 `gemini-2.5-pro` 与 `gemini-2.5-flash`）判定为 `alias_mismatch`；短别名（如 `pro`/`sonnet`）不得跳过一致性检查，只有显式配置 `trustedAliasTarget` 且实测匹配时方可核验通过，否则标记 `unverified_alias` 或 `alias_mismatch`；模拟模式（`fake_cli`）永不冒充真实核验或真实计费
- **Execution Policy**：`allowRealExecution`（默认 `false`）、`allowSendRepoContent`（默认 `false`）且调用侧 `explicitRealExecutionAuthorized` 默认 `false`（配置与本次调用双授权缺一不可）；固定样例工具白名单严格限定为 `[Read, Edit]`；`permissionMode` 仅允许 `acceptEdits` / `dontAsk` / `plan`（严禁 `bypassPermissions`）；隔离模式区分 `strict_isolated` / `supervised_degraded`；超时、取消（`AbortSignal` 贯穿离线预检与完整执行流程）及预算限制；离线预检与正式执行共享单写入锁退出保护机制，退出无法确认时持久化阻塞锁，正常预检失败则正常释锁不产生死锁

> **隔离边界说明：** 报告与预检严格区分 **CLI 权限限制**（`--bare` / `--restricted` / `--no-session-persistence` / `--strict-mcp-config` / `--disable-slash-commands` / `--permission-prompts` 及 `[Read, Edit]` 白名单）与 **操作系统级沙箱**（覆盖 CLI 执行与候选/干净副本代码验证阶段）。V01-B1 当前运行环境尚不提供 OS 级沙箱，因此 `strict_isolated` 模式会直接阻塞（`isolation_unsupported`），仅在显式配置 `supervised_degraded` 时按受监督模式降级运行并明确记录隔离缺口。
>
> **执行来源与用量口径：** 新版报告（`v01-b.2`）通过 `executionMode` 明确区分 `mock` / `fake_cli` / `real_cli`（历史 `v01-b.1` 归档报告标注为 `legacy_unverified`）；分开统计 `cliLaunchCount`（CLI 启动次数）、`conversationTurns`（对话轮次 `num_turns`）与 `apiRequestCount`（实际 API 请求次数，未知记 `null`）；缺失、空白或非字符串文本响应不会误报成功（`invalid_text_response`），并与代码修改、独立验证分别判定。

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
| 边界：拒绝真实仓库 | `npm run soloforge -- run --repo .` | 直接阻塞（`real_repo_rejected`），不启动子进程 |
| 边界：未授权真实执行 | `npm run soloforge -- run --config docs/examples/v01b1-execution-config.example.json` | 直接阻塞（`real_execution_unauthorized`），零子进程启动 |

> 生产 CLI 与正式运行入口仅允许运行配置内受控工具，不提供 `--executable` 覆盖入口，也不接受外部 `childPidFile` 路径。A3/A4 与 V01-B1 的 Fake CLI、退出未确认 + IO 异常组合故障等均由 `test/v01a.test.ts` 与 `test/v01b1.test.ts` 中的内部测试钩子覆盖。

## 配置与脱敏报告示例

- V01-B2 真实接入配置模板（默认关闭真实执行，通过 `baseUrlEnvVar` / `credentialEnvVar` 注入）：[docs/examples/v01b2-real-execution-config.example.json](docs/examples/v01b2-real-execution-config.example.json)
- V01-B1 执行配置示例：[docs/examples/v01b1-execution-config.example.json](docs/examples/v01b1-execution-config.example.json)
- V01-B1 脱敏报告示例：[docs/examples/v01b1-sanitized-report.example.json](docs/examples/v01b1-sanitized-report.example.json)
- V01-A 脱敏报告示例：[docs/examples/v01a-sanitized-report.example.json](docs/examples/v01a-sanitized-report.example.json)

## 目录结构

- `src/cli.ts`：CLI 入口（`demo` / `preflight` / `run` / `report` / `list`）
- `src/executionConfig.ts`：独立的 Role / CLI / Connection / Model / Execution Policy 配置模型与严格校验
- `src/adapter.ts`：最小执行适配器抽象接口（`ExecutionAdapter`、离线预检与统一输入输出模型）
- `src/mockAdapter.ts`：离线确定性测试替身适配器（封装 `src/mockActor.ts`）
- `src/claudeCodeAdapter.ts`：Claude Code CLI 离线预检与隔离执行适配器（不硬编码路径/密钥/模型，不使用跳过权限参数）
- `src/runner.ts`：适配器无关编排器（授权门禁、离线预检、单写入锁、隔离配置目录、基线/候选/干净副本复现验证、报告落盘与重读）
- `src/fixture.ts`：一次性临时目录样例生成器与真实仓库路径拒绝校验
- `src/processExecutor.ts`：受控子进程执行器（`shell: false`、最小环境变量、输出字节上限、进程组超时/取消回收与退出确认）
- `src/writerLock.ts`：单写入者锁与未确认退出重跑阻塞机制
- `src/workspaceDiff.ts`：运行前后快照、差异生成、越界/符号链接检查与干净副本受控补丁复现
- `src/independentAssertions.ts` / `src/verifier.ts`：位于工作区外的独立断言与外部验证器（基线 / 候选 / 干净副本）
- `src/redaction.ts`：日志、文本响应、报告敏感信息脱敏与安全相对证据路径解析/历史报告归一化
- `src/types.ts`：严格类型定义、独立可信任务约束核验、非重叠证据路径校验及 `v01-a.1`/`v01-b.1` 报告校验
- `test/v01a.test.ts`：V01-A 全部 25 项离线自动化测试
- `test/fakeClaudeCli.ts` / `test/v01b1.test.ts`：本地 Fake CLI 替身与 V01-B1 全部离线自动化测试
