# SoloForge

本地运行的受监督开发工作台。通过独立的设计、测试、开发和审查会话执行任务，程序负责校验候选、运行测试、记录证据并控制交付。工作台提供项目登记、角色配置、人工裁决、恢复和交付预览。

[版本进度与真实验收边界](ROADMAP.md) · [产品设计](DESIGN.md) · [开发规范](CLAUDE.md)

## 首次运行

使用 npm 和仓库内的锁文件。项目声明 Node.js ≥ 22.12.0，建议使用 Node.js 24。Node.js 22.12 的内置 SQLite 需要启用实验标志。前端使用 Vue 3 和 Vite。完整回归还会用到 Git、Python 3 和本机 Chrome 或 Chromium。

```sh
node --version
npm ci
npm run typecheck
npm run build
npm run workbench -- --port 4317
```

浏览器打开 [本地工作台](http://127.0.0.1:4317)。服务只监听本机回环地址。端口已占用时可换端口，并使用服务输出的地址。结束时在终端按 Ctrl+C。

首次安装需要 npm 缓存或网络访问。日常启动可直接执行 `npm run workbench`，代码更新后先重新构建。

## 离线体验

不需要 API Key。以下演示使用临时样例和本地替身，不接触模型、真实飞书或 Git 网络远端。

| 命令 | 观察重点 |
| --- | --- |
| `npm run demo` | 修复空标签样例，核对基线与候选断言 |
| `npm run demo:v02a` | 暂停、重开状态库和幂等续跑 |
| `npm run demo:v02b` | 独立出题、首轮失败、返工和重测 |
| `npm run demo:v02c` | 角色分歧、补测、人工裁决、预算与超时 |

工作台任务与 CLI 演示各自使用运行参数和数据目录。演示成功不代表真实模型身份、外部通知或网络交付已通过验证。

## 日常使用

1. [登记仓库、配置角色并处理任务](docs/guides/workbench.md)。先看只读检查和生效预览，再冻结需求与执行边界。
2. [查看执行、验证与审查证据](docs/guides/workbench.md#review)。核对当前需求、候选、测试计划和最终结论。
3. [核对受控交付](docs/guides/delivery.md)。只有当前候选和目标获得明确确认后才能创建新任务分支。
4. [处理异常与恢复](docs/guides/troubleshooting.md)。优先核实运行状态，避免启动第二个写入者。

## 配置与数据

- 工作台默认使用 `.soloforge/workbench.sqlite`。CLI 默认运行证据在 `.soloforge/runs/`，可用 `--evidence-dir` 指定目录。
- [配置和脱敏报告示例](docs/examples/)只提供结构参考。个人配置放在 Git 忽略的目录，凭据通过受控引用提供，不写入仓库或浏览器。
- 真实 CLI 执行、仓库内容外发、目标仓库脚本、飞书发送和 Git 写入分别授权。预检通过只说明先决条件满足。
- `independent_session` 表示会话分离。严格跨模型要求可核验的实际模型证明。用量、费用或模型身份缺失时保留未知状态。

## 开发与回归

```sh
npm run typecheck
npm test
npm run test:web
```

`npm test` 包含构建、后端与浏览器回归。只验证界面时可单独运行 `npm run test:web`，包含独立浏览器套件和使用浏览器的混合集成套件。若浏览器安装在非常规目录，设置 `SOLOFORGE_BROWSER_PATH` 指向可执行文件。检查结果中的失败、取消和跳过数。

前端开发可在构建后分别启动 `npm run workbench` 和 `npm run dev:web`。开发代理只面向回环服务，保留 Host、Origin 与会话校验。

## 查阅资料

| 需要了解 | 入口 |
| --- | --- |
| 目录职责、执行路径、测试组织 | [工程结构](docs/reference/structure.md) |
| 命令、角色、报告与协议 | [CLI 参考](docs/reference/cli.md) |
| 本地仓库身份、文件读取、HTTP 防护 | [项目识别与服务安全](docs/reference/projects.md) |
| 各版验收范围、反例与未验证项 | [版本归档](docs/archive/README.md) |
| 早期工作台截图 | [项目](docs/screenshots/v03a1/) · [配置](docs/screenshots/v03a2/) · [任务](docs/screenshots/v03b1/) |
