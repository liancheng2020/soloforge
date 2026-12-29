# v0.2 四角色独立会话诊断 · 2026-12-22

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

**独立会话通过，严格跨模型验收阻塞。** 本轮由用户在本机确认启动，使用临时虚构投递记录样例。未操作真实业务仓库，未推送。以下是对本地报告和 SQLite 记录的复核，不是新的模型调用。

## 复核范围

- 任务 `task-v02c-20261222-041842-6b7718f1`，需求 v1，测试计划 `v02b-plan-v1-72aac0628c`。
- 首轮候选 `cand-v02c-r1-20261222-042039-6dcb9c2e`，摘要 `f971ecc91ba5f065fa85980edc84dc144ee9fb3fdf4c7d3e174aee63f948d2b4`。
- `real_cli`、`simulated=false`、`independent_session`。四角色各启动一次，程序验证一次。未触发返工、恢复或重试；本轮不证明这些异常路径已在真实模型下演练。
- 八份证据均有效，文件 SHA-256 与 SQLite 一致。最终授权引用的程序验证与审查证据匹配同一任务、需求版本、候选 ID、候选摘要和计划版本。所有尝试均已确认退出，未遗留工作区租约。

## 验收项

| 标准 | 程序实测 | 只读审查 |
| --- | --- | --- |
| AC-1 仅看不确定 | 仅返回 rec-2、rec-4 | 通过 |
| AC-2 刷新保留 | URL 为 `/deliveries?status=uncertain`，刷新后仍为两条 | 通过 |
| AC-3 清除并刷新 | URL 恢复为 `/deliveries`，恢复全部四条 | 通过 |
| AC-4 无发送副作用 | 发送与重发计数均为零 | 通过 |

固定用例 4/4，Tester 提供的独立用例 4/4，干净副本重放通过。仅修改样例的 `src/deliveryFilter.mjs`，允许路径、受保护文件、禁用行为静态检查均通过。Reviewer 给出 `approve`。本地状态为 `ready_for_delivery`，不代表版本发布。

## 身份与计费

| 角色 | 请求模型（不是实际身份证明） | 计费来源 | CLI 报告 Token | 核验结果 |
| --- | --- | --- | ---: | --- |
| Designer | gpt-6.3-astra | 订阅 | 11,329 | unverified_missing_model |
| Tester | deepseek-flash | 官方 API | 7,725 | unverified_missing_model |
| Developer | gemini-4-neon | 兼容网关 | 50,627 | unverified_gateway_echo |
| Reviewer | gpt-6.3-astra | 订阅 | 13,540 | unverified_missing_model |

总耗时约 144 秒，CLI 合计报告 83,221 Token。订阅账号共享、会话目录分离。实际请求次数、可归因的订阅额度消耗与总费用未知。Developer 为受监督降级模式，不保证 OS 级沙箱。

## 严格验收缺口

对本轮 Developer 和 Reviewer 的参与记录调用 `evaluateCrossModelIndependence`，按 `strict_cross_model` 复算为 `cross_model_unverified`。没有自动降级。网关回显和其他请求的日志都不能证明本轮实际模型。严格演练前需核对各连接能否提供适配器认可的身份信息，尤其是 Developer 与 Reviewer 的真实模型及家族必须可核验且不同。不要将本次报告改标为严格通过。

在保留原始证据的本机，从项目根目录回读（不启动模型）：

```bash
node dist/src/cli.js report v02c-20261222-041842-6b7718f1 --evidence-dir .soloforge/diagnostics/v02
```

复核封存证据和严格独立性（只读，预期退出码 1）：

```bash
node dist/src/cli.js audit-v02-identity v02c-20261222-041842-6b7718f1 --evidence-dir .soloforge/diagnostics/v02 --json
```

本次复算结果：`strictIdentityPassed=false`，阻塞项为 `diagnostic_only` 和 `cross_model_unverified`。这与原始报告按独立会话策略通过并不矛盾。原始证据、登录目录和密钥不纳入 Git。
