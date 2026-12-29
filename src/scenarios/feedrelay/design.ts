import { applyConstraintsToPathPolicy } from "../../workspace/pathPolicy.js";
import type { RequirementVersionRecord } from "../../storage/stateTypes.js";
import type { NumberedAcceptanceCriterion } from "../../types.js";
import type { V02CDecisionOption, V02CDecisionRecord } from "../../orchestration/fourRole/types.js";
import {
  createIsolatedBaselineWorkspace,
  cleanupIsolatedWorkspace,
  type V03CIsolatedProjectConfig,
} from "../../workspace/isolatedWorkspace.js";
import { resolveIsolatedPersistenceMode, type IsolatedPersistenceMode } from "./intent.js";
import { discoverDeliveryFilterEntry } from "./discovery.js";

function buildIsolatedCriteria(entryFile: string, persistence: IsolatedPersistenceMode): readonly NumberedAcceptanceCriterion[] {
  const ac2Desc = persistence === "url_only"
    ? "刷新页面或将当前 URL 复制到无共享存储的新浏览器上下文，均恢复‘只看结果不确定’选择与正确列表。"
    : "勾选‘只看结果不确定’后不向 URL 写入筛选参数；同上下文刷新页面从浏览器本地存储恢复选择与列表，复制到独立新浏览器上下文不跨上下文继承该筛选。";
  const ac3Desc = persistence === "url_only"
    ? "清除‘只看结果不确定’筛选后，URL 移除该条件，刷新页面显示全部记录且旧筛选不会复活。"
    : "清除‘只看结果不确定’筛选后，URL 仍无该条件且清除浏览器本地存储，刷新页面显示全部记录且旧筛选不会复活。";
  return [
    {
      id: "AC-1",
      description: `在 ${entryFile} 投递/更新记录列表中混有 sent / failed / unknown 三种记录时，开启‘只看结果不确定’筛选后仅保留 unknown 记录，排除 sent 与普通 failed。`,
      verificationMethod: "真实候选页面配合固定模拟数据，断言筛选前后记录 ID，只保留 unknown，排除 sent 与 failed。",
    },
    {
      id: "AC-2",
      description: ac2Desc,
      verificationMethod: persistence === "url_only"
        ? "开启筛选后核对 URL 含 status=unknown，执行页面刷新并复制 URL 到无共享存储的新浏览器上下文，断言勾选态与列表 ID 一致。"
        : "开启筛选后核对 URL 不含 status=unknown，执行同上下文刷新断言恢复 unknown 列表，并打开无共享存储的新浏览器上下文断言不继承该筛选。",
    },
    {
      id: "AC-3",
      description: ac3Desc,
      verificationMethod: "开启筛选 -> 刷新 -> 清除筛选 -> 核对 URL 无筛选条件 -> 刷新，断言筛选未勾选且显示全部记录；留存候选 A 失败与候选 B 通过记录。",
    },
    {
      id: "AC-4",
      description: "筛选、刷新、新窗口与清除全过程不触发任何发送、重发、人工处置、外联、弹窗、Worker 外联或 WebSocket 请求，发送逻辑零改动且真实渠道禁用。",
      verificationMethod: "在 Chrome 沙箱与上下文级拦截下监控 HTTP/WebSocket/Worker/弹窗与控制台错误，干净副本重放核对 server/** 与受保护路径与基线一致。",
    },
  ];
}

export function buildIsolatedPersistenceDecisionOptions(params: {
  readonly entryFile: string;
  readonly baselineRef: string;
}): readonly V02CDecisionOption[] {
  const urlCriteria = buildIsolatedCriteria(params.entryFile, "url_only");
  const localCriteria = buildIsolatedCriteria(params.entryFile, "local_storage");
  return [
    {
      option: "url_only",
      label: "仅保留在 URL（可分享链接，推荐）",
      impact: `升级需求至 R2 并冻结 AC-1 至 AC-4：在 ${params.entryFile} 中仅以 URL 查询参数保存筛选条件，刷新与跨窗口分享均保留，清除后从 URL 移除且绝不从本地存储复活。`,
      recommended: true,
      requirementChange: {
        reason: "本地人工裁决：筛选状态仅保留在 URL，可分享且清除后不从浏览器本地存储恢复。",
        rawRequirementSuffix: "\n\n[人工裁决] 选项 url_only：筛选条件仅保留在 URL（可分享链接），刷新与新窗口打开均保留；清除后从 URL 移除该条件，刷新显示全部记录，不改变消息发送行为。",
        frozenRequirementSummary: `在隔离副本基线 ${params.baselineRef.slice(0, 12)} 的 ${params.entryFile} 中增加‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed）；经人工裁决仅以 URL 查询参数保留选择，支持刷新与新浏览器上下文分享，清除后从 URL 移除并刷新显示全部，不修改后端发送逻辑也不触发发送/重发。`,
        acceptanceCriteria: urlCriteria,
      },
    },
    {
      option: "local_storage",
      label: "仅保留在浏览器本地存储",
      impact: "升级需求至 R2：不向 URL 写入筛选参数，同浏览器上下文刷新恢复，独立新上下文不继承筛选；清除后清空本地存储并刷新显示全部。",
      recommended: false,
      requirementChange: {
        reason: "本地人工裁决：筛选状态仅保留在浏览器本地存储，不写 URL、不跨独立上下文。",
        rawRequirementSuffix: "\n\n[人工裁决] 选项 local_storage：筛选条件仅保留在浏览器本地存储，不写入 URL、不跨独立浏览器上下文；清除时清空本地存储，刷新显示全部记录，不改变消息发送行为。",
        frozenRequirementSummary: `在隔离副本基线 ${params.baselineRef.slice(0, 12)} 的 ${params.entryFile} 中增加‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed）；经人工裁决仅保存在浏览器本地存储、不写入 URL、不跨独立上下文，清除后清空本地存储并刷新显示全部，不修改后端发送逻辑。`,
        acceptanceCriteria: localCriteria,
      },
    },
  ];
}

export function buildIsolatedStageDecisionOptions(params: {
  readonly stage: "test_plan" | "develop" | "review";
  readonly entryFile: string;
  readonly baselineRef: string;
  readonly requirement: RequirementVersionRecord;
  readonly persistence: IsolatedPersistenceMode;
}): readonly V02CDecisionOption[] {
  const stageLabel =
    params.stage === "test_plan"
      ? "测试方案"
      : params.stage === "develop"
        ? "开发实现"
        : "最终审阅";
  const canUpgrade = params.requirement.version === 1 && !params.requirement.rawRequirement.includes("\n\n[人工裁决]");
  const upgradeOption: V02CDecisionOption = canUpgrade
    ? {
        option: params.persistence,
        label:
          params.persistence === "url_only"
            ? "升级需求版本并再次明确仅 URL 持久化边界"
            : "升级需求版本并再次明确仅本地存储持久化边界",
        impact: `升级需求至 R${String(params.requirement.version + 1)} 并失效旧版本设计/测试方案/候选/授权，从设计阶段重新冻结后完整重跑。`,
        recommended: false,
        requirementChange: {
          reason: `本地人工裁决（${stageLabel}阶段）：明确 ${params.persistence} 持久化与清除边界并升级需求版本。`,
          rawRequirementSuffix:
            params.persistence === "url_only"
              ? "\n\n[人工裁决] 选项 url_only：筛选条件仅保留在 URL（可分享链接），刷新与新窗口打开均保留；清除后从 URL 移除该条件，刷新显示全部记录，不改变消息发送行为。"
              : "\n\n[人工裁决] 选项 local_storage：筛选条件仅保留在浏览器本地存储，不写入 URL、不跨独立浏览器上下文；清除时清空本地存储，刷新显示全部记录，不改变消息发送行为。",
          frozenRequirementSummary: `在隔离副本基线 ${params.baselineRef.slice(0, 12)} 的 ${params.entryFile} 中增加‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed）；经 ${stageLabel}阶段人工裁决明确采用 ${params.persistence} 持久化并在清除后恢复全部记录，不修改后端发送逻辑。`,
          acceptanceCriteria: buildIsolatedCriteria(params.entryFile, params.persistence),
        },
      }
    : {
        option: "strict_scope_current_version",
        label: "按当前版本严格收敛改动与断言边界",
        impact: "不升级需求版本；仅在当前版本约束内继续未完成步骤，不重复扣除已结算配额。",
        recommended: false,
      };
  return [
    {
      option: "keep_current_requirement",
      label: `按当前冻结需求继续${stageLabel}（建议）`,
      impact: "不升级需求版本；保留当前版本已冻结设计与证据，仅继续未完成步骤，不重复扣除已结算配额或重复生成候选。",
      recommended: true,
    },
    upgradeOption,
  ];
}

export type IsolatedDesignOutcome =
  | {
      readonly kind: "needs_decision";
      readonly entryFile: string;
      readonly question: string;
      readonly description: string;
      readonly options: readonly V02CDecisionOption[];
      readonly recommendedOption: string;
      readonly evidenceRefs: readonly string[];
    }
  | {
      readonly kind: "ready";
      readonly entryFile: string;
      readonly persistence: IsolatedPersistenceMode;
      readonly summary: string;
      readonly criteria: readonly NumberedAcceptanceCriterion[];
    }
  | {
      readonly kind: "unsupported";
      readonly reason: string;
    };

export async function runIsolatedPracticeDesign(params: {
  readonly config: V03CIsolatedProjectConfig;
  readonly requirement: RequirementVersionRecord;
  readonly decisions?: readonly V02CDecisionRecord[];
  readonly tempWorkspaceParent: string;
  readonly signal?: AbortSignal;
}): Promise<IsolatedDesignOutcome> {
  const appliedPolicy = applyConstraintsToPathPolicy(
    {
      allowedPaths: params.config.allowedPaths,
      forbiddenPaths: params.config.forbiddenPaths,
      protectedPaths: params.config.protectedPaths,
    },
    params.config.constraints,
  );
  if (appliedPolicy.constraintError !== null) {
    return {
      kind: "unsupported",
      reason: appliedPolicy.constraintError,
    };
  }
  const workspaceDir = await createIsolatedBaselineWorkspace(params.config, params.tempWorkspaceParent, params.signal);
  try {
    const discovered = await discoverDeliveryFilterEntry(workspaceDir, params.config);
    if (discovered === null) {
      return {
        kind: "unsupported",
        reason: `Isolated baseline ${params.config.headSha.slice(0, 12)} has no matching delivery-list Vue entry within effective allowedPaths (${params.config.allowedPaths.join(", ")}${params.config.constraints ? `; constraints=${params.config.constraints}` : ""}); refusing to reuse canned artifacts.`,
      };
    }
    const resolved = resolveIsolatedPersistenceMode(params.requirement, params.decisions);
    if (resolved.kind === "unsupported") {
      return { kind: "unsupported", reason: resolved.reason };
    }
    if (resolved.kind === "ambiguous") {
      if (params.requirement.version > 1) {
        return {
          kind: "unsupported",
          reason: `Requirement v${String(params.requirement.version)} lacks a valid frozen persistence decision (url_only or local_storage); refusing to guess.`,
        };
      }
      return {
        kind: "needs_decision",
        entryFile: discovered.entryFile,
        question: "‘刷新后保留选择’应仅保存在可分享 URL，还是保存在浏览器本地存储？",
        description: `设计角色已从基线 ${params.config.headSha.slice(0, 12)} 定位入口 ${discovered.entryFile}（现有推送状态下拉框中的 attention 同时包含 failed 与 unknown）。需求要求“刷新后保留选择”，但未决定采用可分享 URL 还是浏览器本地存储；等待期间不派发开发、不轮询模型，请本地裁决后冻结有效需求版本。`,
        options: buildIsolatedPersistenceDecisionOptions({
          entryFile: discovered.entryFile,
          baselineRef: params.config.headSha,
        }),
        recommendedOption: "url_only",
        evidenceRefs: [`requirement:v${String(params.requirement.version)}`, discovered.entryFile],
      };
    }
    const persistence = resolved.mode;
    const criteria =
      params.requirement.acceptanceCriteria.length > 0
        ? params.requirement.acceptanceCriteria
        : buildIsolatedCriteria(discovered.entryFile, persistence);
    const summary =
      params.requirement.frozenRequirementSummary ??
      `在隔离基线 ${params.config.headSha.slice(0, 12)} 的 ${discovered.entryFile} 中实现‘只看结果不确定’筛选（仅保留 status=unknown，排除 sent 与 failed），${persistence === "url_only" ? "状态仅保留在 URL 查询参数中" : "状态仅保存在浏览器本地存储中、不写 URL"}，不修改后端发送逻辑。`;
    return {
      kind: "ready",
      entryFile: discovered.entryFile,
      persistence,
      summary,
      criteria,
    };
  } finally {
    await cleanupIsolatedWorkspace(workspaceDir, params.tempWorkspaceParent).catch(() => undefined);
  }
}
