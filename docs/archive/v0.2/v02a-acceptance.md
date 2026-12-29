# SoloForge V02-A 离线验收

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

**结论：V02-A 通过离线验收。** 软件版本仍为 `0.1.0`。本轮验收范围是固定样例上的 SQLite 任务持久化、版本与证据绑定、事务化交接、单写入者和恢复，不代表 v0.2 整体完成。

| 验收范围 | 复核证据 |
| --- | --- |
| A1–A7：任务重开、事务回滚、事件去重、迟到事件、多依赖汇合、候选隔离 | [v02a.test.ts](../../../test/orchestration/v02a.test.ts)；在临时 SQLite 文件中检验状态与后继节点，不只检查输出文案 |
| A8–A12：进程竞争、恢复阻断、取消保现场、无效证据和历史报告兼容 | [v02a.test.ts](../../../test/orchestration/v02a.test.ts)、[resumeAndEvidence.test.ts](../../../test/orchestration/resumeAndEvidence.test.ts)；两个独立进程的租约竞争及挂起执行者的取消回收均有离线覆盖 |
| 收尾 P1：取消确认归属 | [cancellationAndLimits.test.ts](../../../test/orchestration/cancellationAndLimits.test.ts)；第二个进程中止恢复后，原租约和执行状态不变；真正持有者可以确认取消，未确认退出仍阻塞后继执行 |
| 收尾 P1：连接身份 | [cancellationAndLimits.test.ts](../../../test/orchestration/cancellationAndLimits.test.ts)；同一变量名下更换地址、地址缺失或更换凭据来源均在启动前拒绝；同来源轮换密钥可通过配置校验 |

在 macOS / Node.js 24.14.1 的临时副本中复核：类型检查和构建通过，150/150 项测试通过，零跳过；两个离线演示通过，5 份仓库内脱敏历史报告可重读。复现命令：

```bash
npm ci
npm run typecheck
npm test
npm run demo
npm run demo:v02a
git diff --check
```

连接校验只用于判断执行意图是否改变，不验证服务端身份或凭据有效性。连接标识不存原始地址和凭据值。历史报告仍可读取；缺少连接标识的旧非 Mock 任务不能续跑，需要用已核对的配置新建任务。没有迁移或覆盖既有报告。

未发起真实模型调用，未验证真实四角色联调或严格跨模型独立性。`fan_in_verify` 汇合逻辑只在离线测试中验证，CLI 不执行该模式。V02-B 尚未启动。
