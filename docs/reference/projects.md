# 本地项目识别与服务安全

**项目档案与只读识别**

- [本地服务](../../src/workbench/server.ts)将项目登记交给[项目服务与存储](../../src/workbench/projects.ts)。独立 SQLite 文件（默认 `.soloforge/workbench.sqlite`）用 `workbench_projects` 保存项目档案，用 `workbench_meta` 保存当前选择。任务数据库和历史报告独立保留。
- 登记时服务端 `realpath` 规范化路径并确认 Git 根目录，因此相对路径、符号链接和尾部分隔符最终指向同一 canonical path，唯一约束拒绝重复登记。移除只删除 SoloForge 注册记录和当前选择，不删除仓库文件与历史任务证据。前端把登记草稿绑定到 `repositoryIdentity`，不只看路径输入事件：同一路径被替换为新仓库后，无论直接重新检查还是保存返回 `inspection_stale`，都会使原检查、命令确认、名称、允许/禁止路径与备注失效；同一仓库正常重新检查则保留名称、路径规则和备注，仅要求重新确认命令。旧异步响应不得覆盖新路径或让旧仓库字段残留到新仓库。保存时服务端再次检查路径、Git 根目录与实体身份的一致性；登记保存期间允许关闭表单，但响应返回后会同步服务端权威 `currentProjectId`，并更新页面与列表。
- Node.js/TypeScript 识别只读取根目录 `package.json`（上限 256KB）、锁文件、`tsconfig.json`、`.nvmrc`/`.node-version`（各 4KB）与 Git 状态。读取前验证真实路径位于仓库内、拒绝符号链接和非普通文件，并对打开后的 inode/大小/读取字节再次校验；`engines.node` 只在运行时确认为受约束字符串后采用，未知结构回落为缺失。建议命令要求包管理器证据明确：结合 `packageManager` 声明与锁文件，冲突或未知时不默认推荐 npm。不会执行仓库脚本、安装依赖或运行 Git Hook。
- Git 查询使用固定参数、禁默认/全局 Git 配置、`core.hooksPath=/dev/null`、`core.fsmonitor=false`、无提示、3 秒超时与 48KB 输出上限。状态通过 `--porcelain=v1 -z` 解析并保留原始 XY 列、重命名原路径、中文与空格文件名；查询失败、超时或输出截断返回 `git_inspection_failed`，不会伪装成干净工作区或空仓库。`symbolic-ref` 只有无输出、无错误的正常退出码 1 才视为 detached HEAD，128 等异常明确失败；空仓库与正常分支保持原有识别。
- 档案保存名称、canonical 路径、本地仓库实体身份、Git 分支/HEAD/脏文件摘要、技术栈、运行时/包管理器、已确认命令、允许与禁止路径、禁止外发策略、备注、创建/更新时间及单调递增的 `configVersion`。实体身份持久化工作树根目录、Git 元数据目录和公共 Git 目录的真实路径及文件系统 `device/inode/birthtimeNs`，兼容普通仓库、空仓库与 linked worktree；刷新在分支切换、remote 变化下保持身份，同路径替换整库或替换 `.git` 元数据目录则返回 `repository_identity_mismatch` 并保留旧档案。旧档案缺少身份字段时读取为 `null`，刷新返回 `repository_identity_unverified`，不会自动采信同路径的新仓库；需移除登记后重新只读检查。
- 界面中的 `allowedPaths`/`forbiddenPaths` 按“每行一条”编辑，只按 LF/CRLF/CR 换行分隔，不再按逗号拆分；因此 `src/**/*.{ts,vue}`、`docs/a,b.md` 与 `src/my file.ts` 可完整登记、编辑和持久化。后端先统一 `/` 分隔再校验，拒绝 POSIX/Windows 绝对路径、盘符、UNC、`..` 穿越、首尾/纯空白和非法控制字符，同时保留普通相对路径、文件名内逗号/空格和 glob。`PATCH commands` 按字段更新：省略字段保留，`null` 只清空对应命令。编辑、刷新和移除采用版本检查与 SQLite 事务；延迟刷新合并到最新记录而不覆盖并发保存的名称、命令或权限，刷新时移除返回明确冲突。刷新重新核对路径、Git 根目录和实体身份，路径移动、符号链接改指、根目录或仓库实体漂移均阻断并保留原档案。硬性限制（不外发、不安装、不执行脚本、受保护路径）不可由普通 PATCH 扩大；当前选择持久化于 `workbench_meta`。

**本地服务安全**

- 只允许 `127.0.0.1`/`::1`/`localhost` 回环监听，Host 必须匹配当前端口；写请求强制精确同源 Origin 与同源 Fetch Metadata。未知跨域来源拒绝。Vite 开发代理在转发前校验原始 Host、Origin 与 Fetch Metadata：Origin 必须与本次请求的原始 Host 一一对应（例如 Host 为 `127.0.0.1:5173` 时不能声明 `localhost` Origin），校验通过后才转换为后端端口来源；非法请求返回 403（Host 也可能先被 Vite 自身 allowlist 拦下）。可用 `SOLOFORGE_WORKBENCH_API_TARGET` 指定另一个纯回环 HTTP 后端 origin。
- 服务启动生成随机会话令牌，以 `HttpOnly; SameSite=Strict` Cookie 保护 `/api/*`；`GET /`（或开发代理的 `/api/session/bootstrap`）下发会话，API 不接受前端传入的任意文件路径执行或 Shell 命令。
- 静态资源限制在构建目录，逐个验证真实路径、普通文件和 5MB 上限，拒绝 `..`/编码穿越、符号链接外读与目录；JSON 请求限 256KB，统一 `{error:{code,message}}`，CSP/nosniff/no-referrer，响应与日志脱敏。`/api/health` 不含环境变量、凭据、绝对服务配置或仓库敏感文件。
- `Ctrl-C`/SIGTERM 关闭 HTTP 服务与 SQLite；端口占用给出 `port_in_use` 和 `--port` 提示。

**界面与离线验证**

- Vue 3 + TypeScript + Vite，单页中文工作台：V03-A1 阶段完成项目页的列表、只读检查预览、登记、详情、编辑、切换、刷新与确认移除，任务与角色设置在 A1 范围内仍明确“尚未开放”（角色设置随后由 V03-A2 开放）；首页选当前项目展示真实摘要/基线/接入状态，无项目时提供登记入口。检查请求带序号，编辑草稿和移除确认绑定项目 ID 与 `configVersion`；切换、新增、异步返回和版本冲突时不会把 A 的草稿保存到 B。
- 桌面与 390px 窄屏使用真实 Chrome 完成登记、编辑、重载恢复、错误恢复、两仓库字段与权限隔离、同路径仓库替换后的直接/拒后/正常三类重新检查、逗号与空格路径规则持久化、延迟保存期间关闭表单后的权威当前项目同步、重启一致性、旧检查失效、刷新冲突、移除确认隔离及真实仓库保留检查；截图保存在 [docs/screenshots/v03a1](../screenshots/v03a1)。浏览器测试默认把截图与数据库写入临时目录并在结束后清理，不污染工作区；只有显式设置 `UPDATE_SOLOFORGE_SCREENSHOTS=1` 才更新文档截图。浏览器默认自动探测 Playwright Chromium 与常见 Chrome/Chromium 路径，也可用 `SOLOFORGE_BROWSER_PATH`（或 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`）指定；找不到时测试明确跳过并报告验证缺口。
- V03-A1 离线自检：`test/workbench/workbench.test.ts`（3 项）、`test/workbench/projectBoundaries.test.ts`（18 项）与 `test/browser/workbenchBrowser.test.ts`（3 项）覆盖文件读取边界、Git XY/失败注入、仓库实体替换、空仓库/worktree/分支切换、旧档案缺身份、路径规范化、并发刷新/移除、登记失效与跨仓库草稿清理、同路径替换后的身份绑定草稿、逗号/空格路径规则、延迟保存同步、配置版本冲突、字段级 PATCH、包管理器冲突、Vite Host/Origin 对应校验和真实浏览器流程；`npm test` 为 272 项通过、0 失败、0 跳过。浏览器/网络测试需要本机回环监听权限与可用 Chromium，在受限执行器中运行需允许监听 127.0.0.1。以上是开发自检，不代表独立验收结论。
- V03-A1 接口边界：`ProjectService`（`inspect/create/list/get/update/select/refresh/remove/current`）供后续角色模板、任务创建与执行服务复用；当前不暴露任务运行接口，不解除 V02 固定样例限制，不提供 Git 提交/推送或后台执行。
