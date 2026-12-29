# V05-B：Git 交付故障演练与异常恢复报告

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

本文档记录 SoloForge `V05-B`（Git 交付故障演练与异常恢复）的 7 类故障演练场景、修复前缺陷复现证据、工程修复方案、独立核验方式与可复现测试命令。

## 1. 演练边界与脱敏原则

- 全部故障演练均在 `os.tmpdir()` 中使用真实 `git` 命令、真实临时裸仓库（`git init --bare`）、真实 SQLite 数据库（WAL 模式 + `BEGIN IMMEDIATE` 事务）、真实操作系统子进程并发/崩溃（`process.exit(137)`）以及真实 Playwright 浏览器执行，未用 Mock 返回值替代关键 Git / 进程故障。
- 严禁访问真实外部 Git 远端、严禁调用付费模型或真实飞书通知、严禁修改用户原工作区、暂存区或当前分支。
- 本文档及测试样例不包含本机密钥、真实仓库地址或个人凭证，全部使用临时目录路径与无秘密测试仓库。

## 2. 发现与修复的缺陷（先复现、后修复）

在首次运行故障演练套件 `test/delivery/v05bDeliveryFaultDrills.test.ts`（修复前）时，6 项核心演练中 **5 项按预期复现缺陷失败**（仅 Drill 3 通过），随后完成针对性修复并全部转绿：

| 编号 | 复现的缺陷 | 根因定位 | 修复方案 | 覆盖位置 |
| --- | --- | --- | --- | --- |
| D1 | 复用已失败或进行中记录的 `Idempotency-Key` 会被误判为 `idempotentReplay: true`；`reconcile()` 在同任务 `execute()` 进行中未被拒绝 | `gitDeliverer.ts` 对任何状态命中幂等键均直接返回回放；`reconcile()` 未检查 `inFlightTasks` | 新增 `handleMatchedIdempotencyRecord()`：仅 `pushed` 状态允许 `idempotentReplay: true`，`intent`/`committed`/`pushing` 返回 `409 delivery_in_progress`，`needs_inspection` 返回 `409 delivery_needs_inspection`，`failed` 返回 `409 delivery_already_failed`；`reconcile()` 在 `inFlightTasks` 存在时返回 `409 delivery_in_progress` | `src/delivery/gitDeliverer.ts` |
| D2 | 多进程并发调用 `retryPush` 存在读-改-写竞态，可能重复向远端发起推送 | `retryPush` 先读再调 `markDeliveryPushing`，缺乏单事务原子占锁 | 在 `deliveryStore.ts` 新增 `claimDeliveryForRetryPushAtomically()`（单 `BEGIN IMMEDIATE` 事务内校验并原子更新 `needs_inspection -> pushing`），失败时自动回退至 `needs_inspection` 且清空 `remoteCheckAt` | `src/delivery/deliveryStore.ts`, `src/delivery/gitDeliverer.ts` |
| D3 | 预览后及交付中途（`intent` 之后、`push` 之前）基线 HEAD、验收证据、候选补丁或远端配置漂移未被中途拦截 | `runExecute` 仅在入口做一次快照对比；`realDeliveryAuthorized` 在补丁/证据被篡改时笼统返回 `403 delivery_not_authorized` | 新增 `verifyMidDeliveryInvariants()`，结合 `verifyCandidateAuthorization(..., { allowDeliveringStatus: true })`，在 `afterIntentPersisted` 与 `beforePush` 两个检查点重验基线/HEAD/远端指纹/授权与磁盘证据哈希；预览后补丁或证据哈希失配明确返回 `409 delivery_snapshot_changed` | `src/delivery/gitDeliverer.ts`, `src/orchestration/v02cAuthorization.ts`, `src/orchestration/fourRole/orchestrator.ts` |
| D4 | 多父提交（merge commit）篡改仅通过 `rev-parse <commit>^` 检查首父，可绕过严格单父校验；临时克隆未隔离 `--template=` 且 `git apply` 未禁用外部 hooks/config | `gitPrimitives.ts` 仅验证第一父提交且未传 `--template=`；`workspaceDiff.ts` 中 `git apply` 继承外部 Git 配置 | 使用 `git rev-list --parents -n 1` 严格要求仅含 2 个 SHA（`[commitSha, baselineSha]`），同时核验提交树 SHA、提交信息与 `git bundle verify`；`git clone` 增加 `--template=`；`applyDeliveredPatchToCleanWorkspace` 为 `git apply` 增加 `-c core.hooksPath=/dev/null` 及 `GIT_CONFIG_GLOBAL=/dev/null` / `GIT_CONFIG_NOSYSTEM=1` | `src/delivery/gitPrimitives.ts`, `src/workspace/workspaceDiff.ts` |
| D5 | 推送被远端 `pre-receive` 拒绝导致结果未知时，写入了非空 `remoteCheckAt`，可能被误判为已核查从而允许盲目重推 | `executePushPhase` 在 `unknown` 分支写入 `remoteReachable ? now : null`；`canRetrySameCommitRecord` 未校验 `failureCode === 'delivery_remote_absent_verified'` | `unknown` 结果一律强制落库 `remoteCheckAt: null`；收紧 `canRetrySameCommitRecord` 必须同时满足 `status === 'needs_inspection'`、`failureCode === 'delivery_remote_absent_verified'`、`remoteHeadSha === null`、`remoteCheckAt !== null` 且 `bundleRelPath !== null` | `src/delivery/gitDeliverer.ts`, `src/delivery/types.ts` |
| D6 | 同一交付记录在 `retryPush` 阶段二次崩溃重启时，触发 `SQLITE_CONSTRAINT_UNIQUE (events.task_id, events.business_dedup_key)` 导致恢复失败 | `markDeliveryFailed` / `markDeliveryNeedsInspection` / `recoverInterruptedGitDeliveriesOnStartup` 写入事件去重键缺少每次状态跃迁的唯一后缀 | 为非终态失败/待核查与重启恢复事件去重键追加时间戳与随机后缀，确保多次中断与恢复幂等且不冲突；为 `deliveryStore.ts` 补齐状态机前置断言 | `src/delivery/deliveryStore.ts` |
| D7 | 工作台交付面板存在三项交互与状态展示缺陷：失败后复用旧 `Idempotency-Key` 导致无法重发；`execute`/`reconcile` 失败后 `TaskDetailPanel` 刷新 `freshReview` 短暂卸载面板或重置 `errorMessage`，导致错误提示丢失；缺少独立的最近失败原因卡片与恢复指引 | `TaskDeliveryPanel.vue` 幂等键未按次轮换、`loadDeliveryPreview` 默认清空错误；`TaskDetailPanel.vue` 将面板与 `freshReview` 绑定在同一 `v-else-if` | 为每次确认尝试与重推尝试轮换 `Idempotency-Key` nonce；新增 `delivery-failed-banner` 与分级 `inspectionGuidance()` 展示失败码、待核查原因与可用恢复操作；保持 `TaskDeliveryPanel` 在交付页签刷新期间不卸载并保留同任务错误提示（同时继续严格以 `v-if="freshReview"` 门控审阅摘要） | `web/src/components/TaskDeliveryPanel.vue`, `web/src/components/TaskDetailPanel.vue` |

## 3. 七类故障演练覆盖矩阵与独立核验

| 演练项 | 真实故障注入方式 | 独立核验手段 | 对应测试文件 |
| --- | --- | --- | --- |
| 1. 重复交付与并发竞争 | 同进程双击并发、同键不同载荷、非 `pushed` 键复用、双操作系统子进程（`v05bConcurrentDeliveryWorker.ts`）并发 `execute` 与并发 `retryPush`、进行中并发 `reconcile` | 裸仓库 `post-receive` 写入推送计数日志（严格 `= 1`）、`git show-ref --heads` 仅 1 个目标分支、SQLite `git_deliveries` 仅 1 条 `pushed` 记录 | `test/delivery/v05bDeliveryFaultDrills.test.ts` (Drill 1), `test/delivery/v05bDeliveryWorkbenchApi.test.ts` |
| 2. 基线与对象漂移 | 预览后及 `afterIntentPersisted` / `beforePush` 阶段推进 HEAD、篡改磁盘验收报告、篡改 `candidate_diff`、切换远端 URL 至另一裸仓库 | 独立读取原裸仓库与 rogue 裸仓库引用均为空、确认错误码 `409 delivery_snapshot_changed`、任务恢复 `ready_for_delivery` | `test/delivery/v05bDeliveryFaultDrills.test.ts` (Drill 2), `test/delivery/v05bDeliveryWorkbenchApi.test.ts` |
| 3. 分支冲突（含 fast-forward 与抢占） | 远端预建 `baselineSha` 同名分支（可 fast-forward）以及在 `ls-remote` 预检查后通过 `afterPushPreCheck` 钩子抢先创建同名分支 | 独立读取裸仓库目标分支 SHA 保持原值未被覆盖、返回 `409 delivery_branch_conflict`、`--force-with-lease=<ref>:` 条件新建生效 | `test/delivery/v05bDeliveryFaultDrills.test.ts` (Drill 3), `test/delivery/v05bDeliveryWorkbenchApi.test.ts`, `test/browser/v05bDeliveryWorkbenchBrowser.test.ts` |
| 4. 提交树一致性与 Hooks 隔离 | 在用户仓库 `.git/hooks/`、自定义 `core.hooksPath` 与 `GIT_CONFIG_GLOBAL` 中植入哨兵脚本；注入提交树篡改、多父合并提交篡改及损坏 `commit.bundle` | 校验哨兵标记文件均未生成；篡改全部在推送前中止且远端无新分支；正常交付后独立读取裸仓库 `git rev-parse <commit>^{tree}` 与候选树 SHA、`git rev-list --parents -n 1` 与基线 SHA 严格一致 | `test/delivery/v05bDeliveryFaultDrills.test.ts` (Drill 4) |
| 5. 推送结果不明与远端 SHA 核查 | 裸仓库 `post-receive` 接收后休眠触发本机超时并重命名裸仓库断网、`pre-receive` 拒绝、远端不可达、远端冲突提交、远端已一致、远端不存在后人工确认重推 | 未经 `reconcile` 盲目 `retryPush` 被 `409 delivery_reconcile_required` 阻止；核查四分支分别验证：一致→直接 `pushed` 不重推、冲突→阻断不覆盖、不可达→保持 `needs_inspection`、不存在→仅 `humanConfirmed: true` 重推原 `commitSha` | `test/delivery/v05bDeliveryFaultDrills.test.ts` (Drill 5), `test/delivery/v05bDeliveryWorkbenchApi.test.ts`, `test/browser/v05bDeliveryWorkbenchBrowser.test.ts` |
| 6. 持久化节点进程崩溃恢复 | 子进程在 `afterIntentPersisted`、`afterCommitPersisted`、`beforePush`、`afterPushSucceededBeforePersist` 以及 `retryPush` 二次推送前执行真实 `process.exit(137)` | 重启后运行 `recoverInterruptedGitDeliveriesOnStartup()`：核验 `intent` 恢复为 `failed` + `ready_for_delivery`；`committed`/`pushing` 恢复为 `needs_inspection`；二次崩溃无 SQLite 唯一键冲突且不丢记录、不生成第二个提交 | `test/delivery/v05bDeliveryFaultDrills.test.ts` (Drill 6) |
| 7. 工作台 API 与浏览器故障恢复 | 真实 Loopback Workbench 服务 + Playwright Chromium（1440×900 桌面端与 390×844 窄屏），覆盖失败横幅展示、错误恢复、键盘操作（Space/Enter）、远端不可达/冲突/可重推核查及同提交重推 | 断言零水平溢出、零非预期控制台错误、零页面异常、远端分支 SHA 与原工作区脏改动快照前后完全一致 | `test/delivery/v05bDeliveryWorkbenchApi.test.ts`, `test/browser/v05bDeliveryWorkbenchBrowser.test.ts` |

## 4. V05-A / V05-B 联合评审 8 项问题统一修复（先复现、后修复）

在完成联合评审复核后，新增 `test/delivery/v05abJointReviewFixes.test.ts` 对 8 项问题全部先做修复前复现（修复前 **0/8 通过、8/8 按预期暴露缺陷**），随后统一修复并全部转绿（**8/8 通过**）：

| 编号 | 级别 | 联合评审问题 | 核心修复方案 | 覆盖测试 |
| --- | --- | --- | --- | --- |
| 1 | P1 | `git add -A` 遗漏 `.gitignore` 命中的候选文件，缺乏独立提交树逐文件核对 | 从补丁提取规范路径并显式执行 `git add --all --force -- <paths>`；新增 `verifyMaterializedTreeMatchesPatch()` 与 `restoreTempRepoWithPersistedCommit()` 树核对：基于 `git diff-tree -r --name-only -z` 与 `git ls-tree -r -z` 独立核对文件清单、路径策略及 Git blob SHA-1 逐字节内容，不一致禁止交付 | `test/delivery/v05abJointReviewFixes.test.ts` (P1-1) |
| 2 | P1 | 符号基线引用（如 `main` / `HEAD`）可漂移；`retryPush` 推送前未重验 `HEAD`/基线/审批快照 | 新增 `isFrozenBaselineSha()` 强制完整 40 位提交 SHA，拒绝符号基线（`delivery_baseline_not_frozen`）；在 `execute` 与 `retryPush` 最终推送前统一执行 `verifyMidDeliveryInvariants()`，重验基线、`HEAD`、远端身份、磁盘证据哈希及实时重算的 `approvalKey`/`snapshotDigest`，漂移强制中止并要求重新验收 | `test/delivery/v05abJointReviewFixes.test.ts` (P1-2) |
| 3 | P1 | `reconcile` 与 `retryPush` 未重验持久化记录的 `approvalKey`/`targetBranch`/`targetRef` 一致性 | 新增 `validatePersistedDeliveryRecord()` 校验 `targetRef === refs/heads/${targetBranch}`、分支合法性、40 位基线/提交/树 SHA 及 `approvalKey` 重算一致性；在 `reconcile`、`retryPush` 及 `claimDeliveryForRetryPushAtomically` 事务内强制门控，发现异常返回 `409 delivery_record_corrupted` 并禁止任何远端或状态库写入 | `test/delivery/v05abJointReviewFixes.test.ts` (P1-3) |
| 4 | P1 | 缺乏跨实例交付执行权租约与围栏，重启恢复或 `reconcile` 可能误抢活跃交付，失权执行者可能继续推送/回写 | `git_deliveries` 新增租约与围栏列（`owner_instance_id`、`owner_pid`、`owner_hostname`、`lease_token`、`lease_epoch`、`lease_expires_at`、`heartbeat_at`）；运行期自动心跳续租，`recoverOnStartup()` 与 `reconcile()` 跳过/拒绝活跃租约（`409 delivery_in_progress`）；所有状态更新及最终推送前强校验 `assertDeliveryLeaseHeld()`，失权后立即抛出 `409 delivery_lease_lost` 禁止推送与回写 | `test/delivery/v05abJointReviewFixes.test.ts` (P1-4) |
| 5 | P1 | `retryPush` 幂等键未持久化且人工确认未绑定单次核查结果，存在跨核查重放风险 | 新增 SQLite 持久化表 `git_delivery_retry_requests`（唯一键 `(task_id, idempotency_key_hash)` + 请求摘要）与单次核查 `retry_token`；`reconcile` 仅在核实远端不存在时签发新 `retryToken`，`POST /delivery/retry-push` 必传 `expectedRetryToken`，`claimDeliveryForRetryPushAtomically` 原子校验并一次性消费（置空 `retry_token`），严禁跨核查重放旧请求 | `test/delivery/v05abJointReviewFixes.test.ts` (P1-5), `test/delivery/v05bDeliveryWorkbenchApi.test.ts` |
| 6 | P1 | 推送写入后远端变更被误归为推送前分支冲突并置为 `failed`，允许后续重新生成第二个提交 | 区分推送前条件拒绝（`branch_conflict`）与推送写入/状态不明后的远端变化（`post_push_remote_changed`）：后者保留原 `commitSha` 并转入 `needs_inspection`（`delivery_remote_changed_after_push`），同时在 `runExecute()` 中先拦截已有活跃/待核查记录（`409 delivery_needs_inspection`），严禁生成第二个提交 | `test/delivery/v05abJointReviewFixes.test.ts` (P1-6) |
| 7 | P2 | `local_bare_test_remote` 在未配置或无法解析 `allowedBareRemoteRoot` 时放行任意本地裸仓库 | 强制 `local_bare_test_remote` 必须配置存在、可 `realpathSync` 解析、为目录且位于系统 `os.tmpdir()` 下的 `allowedBareRemoteRoot`，缺省、不存在、非目录或越出临时目录均拒绝推送 | `test/delivery/v05abJointReviewFixes.test.ts` (P2-7) |
| 8 | P2 | 远端身份指纹与脱敏展示地址耦合，丢失 SSH 用户名区分或存在凭证泄露风险 | 分离 `computeNetworkRemoteIdentity()`/`computeNetworkRemoteFingerprint()` 与 `redactRemoteUrl()`：SSH（含 SCP 形式）保留安全用户名区分仓库身份并剥离密码；HTTP(S)/Git 剥离 userinfo 与敏感查询参数，展示地址与指纹均零凭证泄露 | `test/delivery/v05abJointReviewFixes.test.ts` (P2-8) |

## 5. 第二轮复查补充

- 首推和重推完成远端预检后重新核对基线、HEAD、证据和批准快照。启动 Git 写进程前同步校验推送状态、租约归属、世代与有效期。回归直接读取裸仓库引用，验证已失权实例没有创建分支。
- 创建提交时在原有 `delivery_commit_created` 事件中记录提交与批准对象的绑定摘要。旧事件仍须匹配原始 SHA、候选树、父提交和分支。核查、重推和推送成功回写均核对原始提交，写入后发现不一致则保留远端观测并转待核查。
- 远端分支不存在时先恢复提交包并校验提交、树、唯一父提交和提交信息。缺失或损坏时返回 `bundle_invalid`，按失败码区分原因，不签发重推令牌。工作台刷新或确认对象改变后需重新勾选。
- SSH 指纹区分 SCP 相对路径和绝对路径。旧版 SSH 指纹不再匹配，须核对实际用户名、主机和路径后重新授权。HTTP(S) 指纹不变。
- 超时演练由 `post-receive` 核对并记录已接收 SHA。测试确认推送实际超时，再独立读取目标引用，与记录和预期提交逐一比对后模拟断联。

## 6. 独立终验反例与回归

- 本地裸仓库指纹包含 Git 目录和公共目录的实际路径、设备号、inode 与创建时间。替换同名目录会使旧快照失效。旧版仅绑定路径的本地授权不能自动迁移，待核查的旧记录须人工比对原库和提交，不得直接换算新指纹。
- 对本地目标还要查询未解引用的分支。预览、核查、重推及最后写入前均拒绝符号引用。接收端在临时克隆中建立一次性钩子目录，保留原接收钩子，并在 Git 锁定引用后的 prepared 阶段只允许从全零 SHA 创建指定直接引用，提交必须等于批准的 SHA。目标库不安装持久钩子。只在受信任的本地测试裸库上使用，依赖支持 reference-transaction 的 Git、POSIX shell 和符号链接。网络远端需要另行验证服务端约束。
- 任务详情、审阅摘要与交付预览共用已完成记录的校验，核对批准摘要、提交创建事件及确认 SHA。损坏时撤销授权展示，保留历史任务状态，禁止重复执行。分支后来前移不改变已经核实的历史提交。
- 核查时将一次性重推令牌绑定到已实际恢复验证的提交包。只读刷新和实际重推均复核内容摘要、文件身份和变更时间。缺失、损坏、替换或移走后放回的提交包均须重新核查并人工确认。未绑定提交包的旧令牌也需重新核查。无须迁移 SQLite。
- 当前观测与已签发令牌的目标不符、分支已存在或不可查时，预览及历史都不暴露可用令牌。只读刷新不改库。重新核查通过后重新勾选。
- 回归在 test/delivery/v05abJointReviewFixes.test.ts、test/delivery/v05aDeliveryWorkbenchApi.test.ts、test/delivery/v05bDeliveryWorkbenchApi.test.ts 和 test/browser/v05bDeliveryWorkbenchBrowser.test.ts，覆盖创建和重推、预检后换库、接收期间重定向、冲突刷新、完成记录损坏和历史读回。

## 7. 可复现验证命令

```bash
npm run typecheck
npm run build
node --test --test-concurrency=3 dist/test/delivery/v05*.test.js dist/test/browser/v05*.test.js
npm test
```

> 注：本轮仅完成 `V05-B` 本地临时裸仓库故障演练与异常恢复验证；未提前进入 `V05-C`，真实测试远端推送需另行授权。
