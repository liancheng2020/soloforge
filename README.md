# SoloForge

SoloForge 是一个运行在本机的受监督开发工作台。它把需求冻结、角色执行、程序验证、独立审阅、人工裁决和受控 Git 交付放在同一条可追溯流程中。

工作台默认只监听本机回环地址，真实模型调用、仓库内容外发、飞书通知和远端 Git 写入均默认关闭。SoloForge 适合个人开发者在自己的可信仓库中反复使用，产品不会替你绕过审批、伪造测试结果或自动推送未确认的候选。

- [产品路线与当前边界](ROADMAP.md)
- [工作台使用指南](docs/guides/workbench.md)
- [受控交付指南](docs/guides/delivery.md)
- [异常处理与恢复](docs/guides/troubleshooting.md)
- [CLI 参考](docs/reference/cli.md)
- [工程结构](docs/reference/structure.md)
- [项目识别与服务安全](docs/reference/projects.md)

## 安装与启动

项目要求 Node.js `>=22.12.0`，建议使用 Node.js 24。首次安装需要 npm 缓存或网络访问。

```sh
node --version
npm ci
npm run typecheck
npm run build
npm run workbench -- --port 4317
```

浏览器打开 <http://127.0.0.1:4317>。端口占用时更换端口，并使用终端输出的地址。结束服务按 `Ctrl+C`。

## 日常使用

1. 在工作台登记本地 Git 仓库，核对仓库身份、分支、HEAD、未提交文件和工具链。
2. 配置四个角色和连接，查看生效预览，确认权限、模型身份策略、预算和外发边界。
3. 创建任务并冻结需求、验收标准、候选工作区和测试范围。
4. 在时间线中查看角色执行、程序验证、独立审阅、异常和人工待办。
5. 只有当前候选、证据和批准仍然匹配时，才可预览受控交付并明确确认新任务分支。

CLI 入口为 `npm run soloforge -- --help`。预检使用 `npm run preflight`，工作台使用 `npm run workbench`。

## 数据与安全边界

- 默认工作台数据库为 `.soloforge/workbench.sqlite`，运行证据保存在 `.soloforge/runs/`。
- 凭据只通过受控引用提供，不写入仓库、浏览器或日志。
- 连接预检、真实执行、仓库内容外发、飞书发送和 Git 写入分别需要授权。
- 严格跨模型策略需要可核验的真实模型身份。缺少证据时保持未核验状态，不自动降级。
- 结果不明时保留待核查状态，不自动重复发送、重复交付或覆盖远端分支。

## 当前限制

SoloForge 是受监督个人版工作台，不承诺无人值守生产运行、自动合并、自动部署、远程审批或所有平台的真实模型身份核验。使用前请以 [ROADMAP.md](ROADMAP.md) 中的当前边界和未验证项为准。

## 维护者检查

```sh
npm run typecheck
npm test
npm run test:web
```

完整回归需要 Git、Python 3 和本机 Chrome 或 Chromium。浏览器不可用时，测试会明确报告验证缺口，不应把跳过当作通过。
