# SoloForge v0.1.0

SoloForge 是一个本地命令行工具，用一次性虚构项目验证 AI 改码、外部测试和独立审查。**v0.1 已在受监督的独立会话模式下完成 M0 验收。** [验收记录](docs/v0.1-acceptance.md) · [版本路线图](ROADMAP.md)

`collab` 将三次独立的 CLI 执行串在一起：

1. Designer 只读分析任务，冻结需求和带编号的验收标准。
2. Developer 修改样例，外部验证器检查差异、运行断言并在干净副本重放补丁。
3. Reviewer 在新会话中只读审查同一候选，逐条给出结论。编排器复核证据后才决定是否通过。

**边界：** 只支持固定的 `removeEmptyTags` 样例，拒绝真实仓库路径。验证器是程序，不是独立的 Tester Agent。`deliveryEligible=true` 只表示该候选满足本次本地策略，不会提交或推送代码。V02-A 的 SQLite 任务持久化、依赖调度与可靠交接已通过[离线验收](docs/v02a-acceptance.md)，软件版本仍为 `0.1.0`；当前不含 Web 工作台、飞书通知、Git 推送或自动返工。

**模式：** 本次实测为 `independent_session` + `supervised_degraded`，证明会话分离，不证明上游模型不同，也不提供操作系统级沙箱。默认 `strict_cross_model` 不会自动降级。示例配置关闭真实调用；离线演示无需账号或密钥。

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

# 3. 编译并运行全量离线回归测试（179 项，含原有 176 项 + V02-B 最后一轮验收返工 3 项，不调用真实模型）
npm test

# 4. 运行 v0.1 固定样例离线演示（完全离线，在临时目录执行）
npm run demo

# 5. 运行 V02-A 持久化编排、暂停重启恢复与幂等交接离线演示（完全离线，在临时目录执行）
npm run demo:v02a

# 6. 运行 V02-B 离线四角色闭环演示（设计冻结 → 独立出题 → 候选 A 失败 → 受控返工 B → 全量重测 → 新会话独立验收；完全离线、临时目录执行）
npm run demo:v02b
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

## 目录结构

- `src/cli.ts`：CLI 入口（`demo` / `preflight` / `design` / `run` / `review` / `collab` / `task` / `report` / `list`）
- `src/stateTypes.ts`：V02-A 任务/需求版本/节点/依赖/尝试/候选/证据/事件/租约严格类型与四层合法状态转移表
- `src/stateStore.ts`：基于 `node:sqlite` 的本地持久化存储、Schema 版本与迁移管理、WAL + 并发忙重试、`BEGIN IMMEDIATE` 事务及数据库级单写入者工作区租约
- `src/taskOrchestrator.ts`：V02-A 状态机与依赖调度编排器（事务化事件交接、事件 ID 与业务指纹双重幂等、版本/轮次/租约/磁盘证据哈希核验、多依赖汇合、候选授权边界、取消保留证据与重启恢复核查）
- `src/taskCli.ts`：V02-A / V02-B `task` 子命令实现（`demo`/`demo-v02b`/`create`/`run`/`list`/`show`/`events`/`inspect`/`resume`/`cancel`）与离线演示路径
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
