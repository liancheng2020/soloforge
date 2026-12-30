# CLI 参考

[快速开始](../../README.md) · [产品路线](../../ROADMAP.md)

构建后入口为 `dist/src/cli.js`，日常优先使用 npm 脚本。运行 `npm run soloforge -- --help` 查看完整参数。

## 常用命令

```sh
npm run typecheck
npm run build
npm run workbench -- --port 4317
npm run preflight
npm run soloforge -- --help
```

工作台只监听本机回环地址。默认数据库和运行证据位于 `.soloforge/`，可通过 CLI 参数指定其他位置。

## 工作流

- `workbench` 启动本地网页工作台。
- `preflight` 检查本机工具、连接、权限和模型身份前提，不启动真实角色。
- `design`、`run`、`review` 和 `collab` 提供分步或完整的受监督执行入口。
- `task` 管理持久化任务、查看状态、恢复、取消和本地裁决。
- `report` 读取已封存的脱敏报告，不会重新启动角色或修改任务。
- `audit-v02-identity` 只做历史报告身份审计，不能把未核验模型标记为通过。

## 真实执行边界

真实执行和仓库内容外发需要配置与本次调用双重授权。一次 CLI 启动可能产生多次 API 请求，次数和时间限制不能自动等同于金额硬上限。严格跨模型要求可核验的实际模型身份，缺少证明时保持未核验。

Developer 只能修改受控候选工作区，Designer、Tester 和 Reviewer 的权限由配置和编排器共同校验。交付器只在人工确认后创建新任务分支，不覆盖主分支、不自动合并、不自动部署。

## 报告和证据

报告按 ID 保存到 `.soloforge/runs/`。重读报告时核对候选摘要、证据完整性、当前需求版本和批准版本是否仍匹配。结果不明、退出未确认、证据损坏或测试范围无法确定时，命令会保留阻断状态。
