import type { TaskView } from "../../../shared/contracts/task";

const USAGE_ROLE_LABELS: Readonly<Record<string, string>> = {
  designer: "Designer",
  tester: "Tester",
  developer: "Developer",
  reviewer: "Reviewer",
  verifier: "程序验证器",
};
const VERIFICATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  verified: "已核验",
  simulated_unverified: "模拟未核验",
  legacy_unverified: "历史未核验",
  unverified_gateway_echo: "网关回显未核验",
  unverified_alias: "别名未核验",
  unverified_missing_model: "缺少模型字段",
  alias_mismatch: "模型不匹配",
  not_applicable: "不适用",
};
const SETTLEMENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  reserved: "已预留",
  settled: "已结算",
  released: "已释放",
};

export function usdText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "未知";
  const fixed = value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return `$${fixed} USD`;
}

export function verificationStatusText(status: string | null | undefined): string {
  if (status === null || status === undefined) return "未知";
  return VERIFICATION_STATUS_LABELS[status] ?? status;
}

export function settlementStatusText(status: string | null | undefined): string {
  if (status === null || status === undefined) return "未知";
  return SETTLEMENT_STATUS_LABELS[status] ?? status;
}

export function usageRoleLabel(role: string | null | undefined): string {
  if (role === null || role === undefined) return "未知角色";
  return USAGE_ROLE_LABELS[role] ?? role;
}

export function usageCliText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知";
  if (usage.cliLaunches === undefined) return "0 次";
  return usage.cliLaunches === null ? "未知" : `${String(usage.cliLaunches)} 次`;
}

export function usageApiText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知";
  if (usage.modelApiRequests !== null) return `${String(usage.modelApiRequests)} 次`;
  if (usage.modelApiRequestsCompleteness === "partial" && usage.knownModelApiRequestsSubtotal !== null && usage.knownModelApiRequestsSubtotal !== undefined) {
    return `部分已知小计 ${String(usage.knownModelApiRequestsSubtotal)} 次`;
  }
  return "未知";
}

export function usageTokensText(usage: TaskView["usage"]): string {
  const tokens = usage?.tokens;
  if (tokens === undefined) return "未知（缺失值不记为零）";
  if (tokens.completeness === "complete" && tokens.totalTokens !== null) {
    const breakdown = tokens.inputTokens !== null && tokens.outputTokens !== null
      ? `（输入 ${String(tokens.inputTokens)} / 输出 ${String(tokens.outputTokens)}${tokens.cacheReadTokens !== null ? ` / 缓存读 ${String(tokens.cacheReadTokens)}` : ""}）`
      : "";
    return `${String(tokens.totalTokens)} tokens${breakdown}`;
  }
  if (tokens.completeness === "partial" && tokens.knownTotalTokensSubtotal !== null) {
    return `部分已知小计 ${String(tokens.knownTotalTokensSubtotal)} tokens（含 ${String(tokens.unknownAttemptCount)} 次未知，非完整总计）`;
  }
  return "未知（缺失值不记为零）";
}

export function usageCostSummaryText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知（缺失值不记为零）";
  if (usage.costCompleteness === "complete" && usage.costUsd !== null) {
    const src = usage.costSources && usage.costSources.length > 0 ? usage.costSources.join("、") : usage.costBasis;
    return `${usdText(usage.costUsd)}（来源：${src}）`;
  }
  if (usage.costCompleteness === "partial" && usage.knownCostSubtotalUsd !== null && usage.knownCostSubtotalUsd !== undefined) {
    const unknownCount = usage.costUnknownAttemptCount ?? 1;
    return `部分已知小计 ${usdText(usage.knownCostSubtotalUsd)}（含 ${String(unknownCount)} 次未知费用，不代表完整总费用）`;
  }
  return "未知（缺失值不记为零）";
}

export function usageCostStripText(usage: TaskView["usage"]): string {
  if (usage === null) return "未知";
  if (usage.costCompleteness === "complete" && usage.costUsd !== null) return usdText(usage.costUsd);
  if (usage.costCompleteness === "partial" && usage.knownCostSubtotalUsd !== null && usage.knownCostSubtotalUsd !== undefined) {
    return `小计 ${usdText(usage.knownCostSubtotalUsd)}（部分）`;
  }
  return "未知";
}

export function roleCostText(item: NonNullable<NonNullable<TaskView["usage"]>["byRole"]>[number]): string {
  if (item.costCompleteness === "complete" && item.costUsd !== null) {
    return `${usdText(item.costUsd)}${item.costSources.length > 0 ? `（${item.costSources.join(", ")}）` : ""}`;
  }
  if (item.costCompleteness === "partial" && item.knownCostSubtotalUsd !== null) {
    return `小计 ${usdText(item.knownCostSubtotalUsd)}（仅部分已知）`;
  }
  return "未知";
}

export function roleTokensText(item: NonNullable<NonNullable<TaskView["usage"]>["byRole"]>[number]): string {
  if (item.tokensCompleteness === "complete" && item.totalTokens !== null) return `${String(item.totalTokens)} tokens`;
  if (item.tokensCompleteness === "partial" && item.knownTotalTokensSubtotal !== null) return `小计 ${String(item.knownTotalTokensSubtotal)} tokens（部分）`;
  return "未知";
}
