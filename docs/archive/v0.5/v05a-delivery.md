# V05-A：Git 交付器与人工确认

> 版本归档 · 本文记录该阶段的实现和验收边界，复现命令与链接已按新目录整理。当前状态见[路线图](../../../ROADMAP.md)。

本文档记录 SoloForge `V05-A`（Git 交付器与人工确认）的实现边界、状态机、HTTP 接口、异常恢复协议与离线端到端复现方式。

## 1. 目标与安全边界

- **唯一推送权限**：只有独立交付器（`src/delivery/gitDeliverer.ts`）可执行提交生成与远端推送；设计、开发、测试、验收角色与编排器其余部分均无推送权限。
- **确认前零副作用**：打开交付面板（`GET /api/tasks/:taskId/delivery`）与重新核对（`POST /api/tasks/:taskId/delivery/preview`）仅做只读检查，绝不写入 `git_deliveries`、绝不创建提交或推送远端。
- **不改动用户原仓库**：交付器只在 `os.tmpdir()` 的隔离临时克隆中检出任务基线、重放已封存候选补丁、以 `git write-tree` 与 `git commit-tree` 生成提交并持久化 `commit.bundle`，全过程不修改用户原工作区、暂存区和当前分支，且禁用外部 Git hooks（`-c core.hooksPath=/dev/null`）与全局/系统 Git 配置。
- **默认策略与离线演练隔离**：
  - `startWorkbenchServer` 默认交付策略为 `disabled`（仅预览，禁止推送）。
  - `V05-A` 测试与离线验证使用 `local_bare_test_remote`，仅允许推送到受限临时目录内的本地裸仓库（`git rev-parse --is-bare-repository === true`），并严格禁止网络远端、非裸仓库以及 SoloForge 自身仓库。
  - 离线演练任务（`offline_mock_fixture` 与 `isolated_project_practice`）与任何未通过程序授权门禁的候选始终禁止真实交付（`403 offline_drill_delivery_forbidden` / `409 candidate_not_authorized`）。
- **分支保护与防覆盖**：
  - 默认分支名：`soloforge/<任务号>-<短描述>`。
  - 严禁推送到 `main`、`master`、`HEAD`、`develop`、`release`、`production` 等受保护分支。
  - 严禁 `--force` / `-f` / `+refspec`；推送前执行 `git ls-remote --heads` 检查，推送时仅使用条件新建（`git push --atomic --no-follow-tags --force-with-lease=<targetRef>: -- <remote> <commitSha>:<targetRef>`），远端同名分支已存在时（即使可 fast-forward）直接拒绝覆盖。

## 2. 确认时全量重验

点击“提交并推送”时，`POST /api/tasks/:taskId/delivery/execute` 要求：

1. 请求头携带合法 `Idempotency-Key`；
2. 请求体显式包含 `humanConfirmed: true` 与预览阶段返回的完整预期快照字段（`expectedSnapshotDigest`、`expectedRequirementVersion`、`expectedCandidateId`、`expectedCandidateDigest`、`expectedCandidateTreeSha`、`expectedEvidenceFingerprint`、`expectedBaselineSha`、`expectedRemoteName`、`expectedRemoteFingerprint`、`targetBranch`、`commitMessage`）；
3. 服务端重新计算需求版本、候选树、验收证据磁盘 SHA-256 指纹、基线与仓库 HEAD、实际远端指纹、目标分支与中文提交信息；**任何一项变化即返回 `409 delivery_snapshot_changed` 并阻断交付，要求重新核对**。

## 3. 持久化状态、幂等与异常恢复

`git_deliveries` 表（`src/delivery/deliverySchema.ts`）通过部分唯一索引保证单任务并发安全与防重复推送：

- `idx_git_deliveries_task_idem`：`(task_id, idempotency_key_hash)` 唯一；同键同载荷返回 `idempotentReplay: true`，同键不同载荷返回 `409 idempotency_key_conflict`。
- `idx_git_deliveries_active_task`：每任务最多存在一条进行中或待核查记录（`intent` / `committed` / `pushing` / `needs_inspection`）。
- `idx_git_deliveries_pushed_task`：每任务最多存在一条 `pushed` 记录。

交付三阶段与重启恢复规则：

1. **先记交付意图（`intent`）** → 任务进入 `delivering`；若在此阶段前中断，重启恢复标记为 `failed` 并恢复任务为 `ready_for_delivery`。
2. **再生成并记录提交 SHA 与 `commit.bundle`（`committed`）** → 校验 `commit^{tree} === expectedCandidateTreeSha` 且 `commit^ === baselineSha`。
3. **标记 `pushing` 并条件新建远端分支**：
   - 远端确认收到相同 `commitSha` → `pushed`，任务进入 `completed`。
   - 远端分支已存在且为其他提交 → `failed`（`delivery_branch_conflict`），未修改远端，任务恢复 `ready_for_delivery`。
   - 推送结果未知或在 `committed` / `pushing` 阶段服务崩溃重启 → 启动恢复自动标记 `needs_inspection`（`delivery_push_unknown`），**禁止盲目重推或生成第二个提交**。
4. **异常核查与安全重推**：
   - 调用 `POST /api/tasks/:taskId/delivery/reconcile` 先执行 `git ls-remote` 查询远端 SHA：
     - 远端 SHA 与已记录 `commitSha` 一致 → 直接确认 `pushed` 与 `completed`（无需重推）。
     - 远端存在不同 SHA → 标记 `remote_conflict`，禁止重推。
     - 远端分支不存在且本地 `commit.bundle` 完整 → 标记可安全重推同一提交（`canRetrySameCommit: true`）。
   - 人工再次确认后调用 `POST /api/tasks/:taskId/delivery/retry-push`，仅从 `commit.bundle` 恢复原 `commitSha` 并条件新建远端分支，绝不生成第二个提交。

## 4. 工作台 HTTP 接口

- `GET /api/tasks/:taskId/delivery`：只读获取交付面板快照（零副作用）。
- `POST /api/tasks/:taskId/delivery/preview`：带编辑后的 `remoteName` / `targetBranch` / `commitMessage` 重新核对快照（零副作用）。
- `POST /api/tasks/:taskId/delivery/execute`：人工确认提交并推送（需 `Idempotency-Key`、`humanConfirmed: true` 与完整预期快照）。
- `POST /api/tasks/:taskId/delivery/reconcile`：查询远端分支 SHA 核对未知/中断交付记录。
- `POST /api/tasks/:taskId/delivery/retry-push`：在核查确认远端不存在该分支后，人工确认重推同一已持久化提交。

## 5. 独立复现与测试命令

```bash
npm run typecheck
npm run build
node --test --test-concurrency=3 dist/test/delivery/v05aGitDelivery.test.js dist/test/delivery/v05aDeliveryWorkbenchApi.test.js dist/test/browser/v05aDeliveryWorkbenchBrowser.test.js
npm test
```

全部自动化测试仅在 `os.tmpdir()` 内创建临时普通 Git 仓库与临时裸仓库，不访问任何真实外部 Git 远端，不调用付费模型或真实飞书，不触碰 SoloForge 自身仓库或任何日常业务仓库。

## 6. 已知限制

- 当前工作台“新建任务”入口仍严格限定为 `offline_mock_fixture` 与 `isolated_project_practice`，不会经由前端直接放开真实外部模型执行或网络远端推送。
- `authorized_remote` 网络远端白名单模式仅保留策略接口，V05-A 离线验证仅覆盖临时本地裸仓库（`local_bare_test_remote`），真实外部托管平台推送与高风险演练留待后续阶段单独验收。
- V05-B 故障演练、缺陷复现与异常恢复证据见 [docs/archive/v0.5/v05b-delivery-fault-drills.md](v05b-delivery-fault-drills.md)。
