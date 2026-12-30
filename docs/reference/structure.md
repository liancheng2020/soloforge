# 工程结构

目录按产品职责组织。命令、报告、数据库和接口中的历史 schema 标识属于兼容协议，迁移时必须保留读取兼容。

| 职责 | 目录或入口 |
| --- | --- |
| CLI | `src/cli.ts`、`src/taskCli.ts` |
| 工作台 | `src/workbench/`、`web/src/` |
| 角色与连接 | `src/config/`、`src/roles/`、`src/adapters/` |
| 编排 | `src/orchestration/` |
| 隔离与验证 | `src/workspace/`、`src/verification/`、`src/scenarios/` |
| 数据 | `src/storage/`、`shared/contracts/` |
| 通知与交付 | `src/notifications/`、`src/delivery/` |
| 构建与测试 | `scripts/`、`test/` |

四角色编排由阶段模块、事务提交模块和最终报告校验共同完成。授权决定留在后端，前端只展示服务端返回的事实。

## 测试组织

- `test/execution/` 覆盖 CLI、身份、权限、协议和进程边界。
- `test/orchestration/` 覆盖状态机、租约、取消、恢复、预算和证据交接。
- `test/workbench/` 覆盖项目、配置、任务、审阅和隔离工作区。
- `test/browser/` 覆盖真实浏览器、桌面和窄屏交互。
- `test/notifications/` 覆盖待办、派发、恢复和飞书替身。
- `test/delivery/` 覆盖受控交付、故障恢复和第二仓库复用。
- `test/helpers/`、`test/fixtures/` 保存共享准备工具和固定快照。

`scripts/test.mjs` 从 `test/` 递归发现 `*.test.ts`，排除 `fixtures/`，并要求每个套件先通过构建生成对应的 JavaScript 文件。新增混合浏览器套件时同步维护脚本中的白名单。
