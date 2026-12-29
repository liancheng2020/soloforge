import type { DeliveryRecordView, DeliveryPreviewView } from "../../../shared/contracts/delivery";

export function statusLabel(status: DeliveryRecordView["status"]): string {
  switch (status) {
    case "intent":
      return "已记录意图";
    case "committed":
      return "已生成提交";
    case "pushing":
      return "推送中";
    case "pushed":
      return "已推送交付";
    case "failed":
      return "已阻断 / 未推送";
    case "needs_inspection":
      return "结果未知 / 待核查";
  }
}

export function inspectionGuidance(record: DeliveryRecordView): string {
  if (record.canRetrySameCommit) {
    return "已核查远端分支不存在且本地提交包完整：可人工勾选下方确认后重推同一持久化提交（不生成第二个提交）。";
  }
  switch (record.failureCode) {
    case "delivery_reconcile_required":
      return "请核对原目标和当前权限，再点击“核查远端分支状态”。";
    case "delivery_remote_conflict":
      return "远端同名分支已存在不同提交，严禁覆盖或强推。请人工排查远端分支与提交内容后决定后续处理。";
    case "delivery_remote_changed_after_push":
      return "推送已发生写入后远端分支出现变更，系统已保留原提交并禁止重新生成提交。请先核查远端分支历史再决定人工处理。";
    case "delivery_record_corrupted":
      return "持久化交付记录完整性校验异常，已禁止继续写入或核销，请人工排查本地状态库。";
    case "delivery_remote_unreachable":
      return "当前无法访问远端核验分支 SHA，状态保持待核查。请恢复远端连通性后再次点击“核查远端分支状态”。";
    case "delivery_remote_mismatch":
      return "远端地址或指纹与交付记录不一致，禁止自动核销或重推。请人工核对仓库远端配置。";
    case "delivery_bundle_missing":
    case "delivery_bundle_invalid":
      return "本地提交包缺失、已变化或校验失败。请先检查提交包，再点击“核查远端分支状态”并重新确认。";
    default:
      return "推送结果未知或进程曾中断。必须先点击“核查远端分支状态（ls-remote）”核对远端 SHA，禁止盲目重推或生成第二个提交。";
  }
}

export function remoteBranchStateLabel(state: DeliveryPreviewView["target"]["remoteBranchState"]): string {
  switch (state) {
    case "absent":
      return "远端不存在同名分支（可新建）";
    case "exists":
      return "远端已存在同名分支（禁止覆盖）";
    case "unknown":
      return "远端查询失败";
    case "not_checked":
      return "未查询远端";
  }
}
