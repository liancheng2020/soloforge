# SoloForge（V01-A / V01-B / V01-C1 / V01-C2 多角色协作、离线预检与独立审查）

当前仓库已完成 **V01-A**、**V01-B1**、**V01-B2**、**V01-C1**，并完成 **V01-C2 第一阶段（真实多角色联调准备、离线预检与自动化验证）**：在保留离线固定样例（`removeEmptyTags`）、`MockAdapter`、`ClaudeCodeAdapter`（Developer）与角色解耦的 `CodexCliAdapter`（Designer / Reviewer）的基础上，新增 **Designer → Developer → 程序化验证 → Reviewer 共同验收依据绑定**、**多角色协作编排器与统一台账报告**（`collabRunner`，报告 Schema `v01-c.2`）以及 **多角色离线预检与调用前披露计划**（`collab --preflight --disclosure`，Schema `v01-c.2-plan`），同时兼容重读 `v01-a.1`、`v01-b.1`、`v01-b.2` 与 `v01-c.1` 历史报告。

> **明确边界：**
> - V01-C2 第一阶段仅执行**离线预检（real CLI `--version`/`--help`）**与**本地 Fake Claude/Codex CLI 自动化验证**，**默认关闭真实 AI CLI 执行**（需所有非 mock 角色配置 `policy.allowRealExecution=true`、`policy.allowSendRepoContent=true` 及 CLI 显式 `--allow-real-execution` 授权）；在人工批准调用计划前零真实付费模型调用。
> - 不接受真实仓库路径（`run`、`design`、`review`、`collab` 传入 `--repo` 均直接阻塞拒绝）；仅在一次性临时目录创建只含虚构数据的样例副本。
> - 不进入 V02，不包含完整任务调度状态机、Web 工作台、SQLite 数据库、飞书通知或 Git 自动推送；不读取个人凭据，不修改用户全局 `~/.claude` 或 `~/.codex` 配置。
> - 差异扫描、只读前后快照校验、越界路径校验、符号链接逃逸检查与按角色独立隔离的 CLI 配置目录（`HOME` / `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `XDG_*`）及 Codex `--no-daemon` 用于守住样例与会话边界，**不能替代操作系统级进程/文件系统/网络沙箱隔离**。

## 运行环境与工具链

- **Node.js：** `>=22.12.0`（本轮实测环境为 macOS / Node.js `v24.14.1`；其他平台未经实测，不列为已支持）
- **本机 Claude Code CLI 离线预检实测版本：** `2.1.351 (Claude Code)`（最低兼容要求 `>=2.0.0`）
- **本机 Codex CLI 离线预检实测版本：** `codex-cli 0.179.0`（Homebrew Cask，最低兼容要求 `>=0.100.0`）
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

# 3. 编译并运行全部自动化测试（V01-A 25 项 + V01-B1 17 项 + V01-B2 12 项 + V01-C1 23 项 + V01-C2 21 项，共 98 项，完全离线）
npm test

# 4. 运行固定样例离线演示（完全离线，在临时目录执行）
npm run demo

# 5. 运行单角色与多角色离线预检与调用前披露（零模型调用、零费用、不打印密钥）
npm run preflight -- --config docs/examples/v01b1-execution-config.example.json
npm run preflight -- --config docs/examples/v01c2-codex-designer-chatgpt-config.example.json
npm run preflight -- --config docs/examples/v01c2-codex-reviewer-deepseek-config.example.json
npm run preflight -- --config docs/examples/v01b2-real-execution-config.example.json --disclosure
npm run soloforge -- collab \
  --designer-config docs/examples/v01c2-codex-designer-chatgpt-config.example.json \
  --developer-config docs/examples/v01b2-real-execution-config.example.json \
  --reviewer-config docs/examples/v01c2-codex-reviewer-deepseek-config.example.json \
  --preflight --disclosure

# 6. 查看历史运行/设计/审查/协作列表与重新读取报告（支持 runId、designId、reviewId、collabId 或报告 JSON 路径）
npm run soloforge -- list
npm run soloforge -- report <runId>
npm run soloforge -- report <runId>/report.json --json
npm run soloforge -- report <reviewId> --check-freshness
npm run soloforge -- report docs/examples/v01c1-sanitized-design-report.example.json
npm run soloforge -- report docs/examples/v01c1-sanitized-review-report.example.json
npm run soloforge -- report docs/examples/v01c2-sanitized-collab-report.example.json

# 7. 运行只读产品设计、绑定冻结设计的开发、独立只读审查或多角色协作（默认关闭真实执行；未双授权时 fail-closed 直接阻塞，零子进程启动）
npm run soloforge -- design --config docs/examples/v01c1-codex-designer-config.example.json
npm run soloforge -- run --config docs/examples/v01b2-real-execution-config.example.json --design-report <designId>
npm run soloforge -- review --developer-report <runId> --config docs/examples/v01c1-codex-reviewer-config.example.json [--design-report <designId>] --independence-policy strict_cross_model
npm run soloforge -- collab \
  --designer-config docs/examples/v01c1-codex-designer-config.example.json \
  --developer-config docs/examples/v01b2-real-execution-config.example.json \
  --reviewer-config docs/examples/v01c1-codex-reviewer-config.example.json \
  --independence-policy strict_cross_model
```

每次运行都会在 `--evidence-dir`（默认 `.soloforge/runs`，已被 `.gitignore` 忽略，不入 Git）下的 `<runId>/` 目录独立落盘 `report.json`、`workspace.diff`、`actor.stdout.log`、`actor.stderr.log`、`baseline-verifier.json`、`candidate-verifier.json`（V01-B1 额外落盘 `clean-replay-verifier.json`），多次运行互不覆盖。报告内仅记录相对 `--evidence-dir` 的安全路径（如 `<runId>/workspace.diff`），避免暴露宿主机目录名中的敏感信息并拒绝路径穿越；`report` 命令可直接重读 CLI 输出的 `<runId>/report.json`，同时兼容重读 `v01-a.1` 与历史 `v01-b.1` 报告（历史 `v01-b.1` 缺失来源与隔离元数据时自动标记为 `legacy_unverified`，绝不推断为真实模型调用或真实费用）。

## 执行配置与离线预检（V01-B1 / V01-C1）

执行配置将以下 5 项独立管理（见示例 [docs/examples/v01b1-execution-config.example.json](docs/examples/v01b1-execution-config.example.json) 与 [docs/examples/v01c1-codex-reviewer-config.example.json](docs/examples/v01c1-codex-reviewer-config.example.json)）：

- **Role**：`developer` / `designer` / `tester` / `reviewer`
- **CLI Tool**：`mock`、`claude_code_cli` 或 `codex_cli`；正式配置仅接受受信任命令名（`claude` / `codex`，来自系统/NVM/Homebrew/Caskroom/npm/官方安装器等受信任安装来源，或用户在 `tool.approvedExecutablePath` 显式批准的绝对路径），始终拒绝项目目录、临时目录与全局可写目录内的同名程序；预检与执行阶段通过实际路径与文件 SHA-256/inode 绑定同一可执行程序身份，发生变化立即阻塞（`executable_identity_changed`）；Fake CLI 仅限内部测试钩子注入
- **Connection**：连接名、服务商（`anthropic_direct` / `gemini_via_anthropic_gateway` / `openai_direct` / `openai_via_compatible_gateway` 等）、协议（`anthropic_messages_compatible` / `openai_responses_compatible`）、网关地址（或 `baseUrlEnvVar`）、`authType` 与仅含环境变量名的 `credentialEnvVar`（拒绝明文密钥与长度 `<4` 的过短凭据）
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

## 目录结构

- `src/cli.ts`：CLI 入口（`demo` / `preflight` / `design` / `run` / `review` / `collab` / `report` / `list`）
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
- `test/v01c2.test.ts`：V01-C2 多角色协作、共同验收依据、双认证（ChatGPT 会员隔离 `CODEX_HOME` + DeepSeek 官方 Responses API 及严格登录态/超时/截断/未确认退出日志保护/脱敏校验）、Codex JSONL 轮次绑定与重连恢复白名单、模型核验策略、Codex 单轮/多轮 Token 统计完整性、跨模型独立性区分、会员/API 计费分离、失败阻断、超时取消与 CLI 全部 21 项离线自动化测试
