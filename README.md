# SoloForge（V01-A 离线执行器与可复现样例）

当前仓库处于 **V01-A** 阶段：仅包含离线执行器、固定虚构样例（`removeEmptyTags`）、确定性本地测试替身（`source: "mock"`，非 AI）、外部独立断言、差异与越界检查、单写入者锁及脱敏报告。

> **明确边界：**
> - 不调用任何真实模型或外部 CLI，不访问模型 API、GitHub 或飞书。
> - 不接受真实仓库路径（传入 `--repo` 将直接阻塞拒绝）；仅在一次性临时目录创建只含虚构数据的样例副本。
> - 不包含 Web 页面、SQLite、飞书通知或 Git 推送。
> - 差异扫描、越界路径校验与符号链接逃逸检查用于守住 V01-A 样例边界，**不能替代操作系统级进程/文件系统隔离**。

## 运行环境与工具链

- **Node.js：** `>=22.12.0`（本轮实测环境为 macOS / Node.js `v24.14.1`；其他平台未经实测，不列为已支持）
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

# 3. 编译并运行 A1–A5 全部自动化测试（完全离线）
npm test

# 4. 运行固定样例离线演示（完全离线，在临时目录执行）
npm run demo

# 5. 查看历史运行列表与重新读取某次运行报告
npm run soloforge -- list
npm run soloforge -- report <runId>
npm run soloforge -- report <runId> --json
```

每次运行都会在 `--evidence-dir`（默认 `.soloforge/runs`，已被 `.gitignore` 忽略，不入 Git）下的 `<runId>/` 目录独立落盘 `report.json`、`workspace.diff`、`actor.stdout.log`、`actor.stderr.log`、`baseline-verifier.json` 与 `candidate-verifier.json`，多次运行互不覆盖。报告内仅记录相对 `--evidence-dir` 的安全路径（如 `<runId>/workspace.diff`），避免暴露宿主机目录名中的敏感信息并拒绝路径穿越；`report` 命令重读旧版绝对路径历史报告时会自动安全归一化为相对路径。

## A1–A5 命令行场景速查

除 `npm test` 一次性验证全部正反例外，也可通过 CLI 单独触发各场景（均在一次性临时目录运行，结果退出码 `0` 表示通过，`1` 表示失败或阻塞）：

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
| A5 日志含假密钥 | `npm run soloforge -- run --scenario secret_in_logs` | 内存报告、CLI `--json`、终端摘要与磁盘证据统一脱敏为 `[REDACTED]`，同时保持证据路径可访问 |
| 边界：拒绝真实仓库 | `npm run soloforge -- run --repo .` | 直接阻塞（`real_repo_rejected`），不启动子进程 |

> 生产 CLI 与 `runOfflineTask` 仅允许运行固定本地测试替身，不提供 `--executable` 覆盖入口，也不接受外部 `childPidFile` 路径。A3 的“程序不存在（`executable_not_found`）”以及 A4 的全生命周期取消（`AbortSignal`）、`SIGTERM → SIGKILL` 强制回收与“退出无法确认时优先锁定再落盘（含 IO 异常组合故障）”均由 `test/v01a.test.ts` 中的内部测试钩子与自动化用例覆盖。

## 脱敏报告示例

完整的脱敏报告结构见 [docs/examples/v01a-sanitized-report.example.json](docs/examples/v01a-sanitized-report.example.json)。

## 目录结构

- `src/cli.ts`：最小 CLI 入口（`demo` / `run` / `report` / `list`）
- `src/runner.ts`：离线任务编排、边界检查、证据落盘与报告重读
- `src/fixture.ts`：一次性临时目录样例生成器与真实仓库路径拒绝校验
- `src/processExecutor.ts`：受控子进程执行器（`shell: false`、最小环境变量、输出字节上限、进程组超时/取消回收与退出确认）
- `src/writerLock.ts`：单写入者锁与未确认退出重跑阻塞机制
- `src/workspaceDiff.ts`：运行前后快照、差异生成、越界路径与符号链接逃逸检查
- `src/independentAssertions.ts` / `src/verifier.ts`：位于临时目录外的独立断言与外部验证器
- `src/mockActor.ts`：确定性本地测试替身（仅用于离线测试，非 AI）
- `src/redaction.ts`：日志与报告敏感信息脱敏
- `src/types.ts`：严格类型定义与入口/产物边界校验
- `test/v01a.test.ts`：覆盖 A1 至 A5 及边界约束的离线自动化测试
