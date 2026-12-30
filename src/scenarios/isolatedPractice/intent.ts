import type { RequirementVersionRecord } from "../../storage/stateTypes.js";
import type { V02CDecisionRecord } from "../../orchestration/fourRole/types.js";

export type IsolatedPersistenceMode = "url_only" | "local_storage";
export type PersistenceResolution =
  | { readonly kind: "resolved"; readonly mode: IsolatedPersistenceMode }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unsupported"; readonly reason: string };

function unsupported(reason: string): PersistenceResolution {
  return { kind: "unsupported", reason };
}

// Only accept the finite offline scenario. Match the entire instruction, including
// trailing qualifications, so an excluded status cannot become the requested one.
const listPrefix = /^(?:请)?(?:在|为|给)?(?:feedrelay的?)?(?:投递|推送|更新)(?:记录列表|记录|列表)(?:里|中|上)?/i;
const actionPrefix = /^(?:请)?(?:增加|添加|新增|实现|支持|提供)?(?:一个)?/;
const filterNoun = /^(?:只看|仅看|只显示|仅显示|只保留|仅保留)?(?:结果|状态)?不确定的?(?:投递)?(?:记录)?的?筛选(?:条件|功能|项|开关)?$/;
const filterVerb = /^(?:只|仅)?筛选(?:条件)?(?:只看|仅看|只显示|仅显示)?(?:结果|状态)?不确定的?(?:投递)?(?:记录)?$/;
const englishFilter = /^(?:please)?(?:filterdeliveryrecords(?:toshow)?only(?:unknown|uncertain)(?:results|records)?|(?:add)?(?:an?)?(?:unknown|uncertain)onlyfilter(?:to|for)deliveryrecords)$/i;
const sameBehavior = /^(?:不要|不得|不)(?:改动|修改|改变|影响)(?:消息)?(?:发送|推送)(?:行为|逻辑|策略)$/;
const remember = /^(?:刷新(?:页面)?后|页面刷新后)(?:仍|继续)?(?:保留|保持|记住|恢复)(?:筛选)?(?:选择|条件|状态)?$/;

export function parseOriginal(raw: string): PersistenceResolution {
  const clauses = raw.trim().replace(/[“”‘’"'` \t]/g, "").split(/[，,。.；;！!\n]+/).filter(Boolean);
  let hasList = false;
  let hasFilter = false;
  const modes = new Set<IsolatedPersistenceMode>();
  for (const clause of clauses) {
    if (englishFilter.test(clause)) {
      hasList = hasFilter = true;
      continue;
    }
    const action = clause.replace(listPrefix, "");
    if (action !== clause) {
      hasList = true;
      if (!action) continue;
    }
    const target = action.replace(actionPrefix, "");
    if (filterNoun.test(target) || filterVerb.test(target)) {
      hasFilter = true;
      continue;
    }
    if (sameBehavior.test(clause) || remember.test(clause)) continue;
    if (/^(?:刷新后)?(?:仅保留在URL|选项url_only)$/i.test(clause)) { modes.add("url_only"); continue; }
    if (/^(?:刷新后)?(?:仅保留在浏览器本地存储|选项local_storage)$/i.test(clause)) { modes.add("local_storage"); continue; }
    return unsupported("当前离线演练仅支持投递记录中只看结果不确定的筛选，无法确认其他目标或附加条件。");
  }
  if (!hasList || !hasFilter) return unsupported("缺少明确的投递记录与结果不确定筛选目标。");
  if (modes.size > 1) return unsupported("筛选持久化选项冲突。");
  for (const mode of modes) return { kind: "resolved", mode };
  return { kind: "ambiguous" };
}

export function resolveIsolatedPersistenceMode(
  requirement: RequirementVersionRecord,
  decisions?: readonly V02CDecisionRecord[],
): PersistenceResolution {
  const [original, suffix, extra] = requirement.rawRequirement.split("\n\n[人工裁决]");
  if (extra !== undefined || (suffix !== undefined && requirement.version === 1)) {
    return unsupported("初始需求不能代替工作台裁决。");
  }
  const intent = parseOriginal(original ?? "");
  if (intent.kind === "unsupported") return intent;
  const matches = decisions?.filter((d) => d.taskId === requirement.taskId &&
    d.status === "resolved" && d.requirementVersion < requirement.version && d.resultingRequirementVersion === requirement.version);
  if (matches && matches.length > 1) return unsupported("同一版需求存在多条裁决。");
  const decision = matches?.[0];
  if (suffix === undefined) return decision ? unsupported("冻结需求缺少裁决内容。") : intent;
  const recorded = decision?.chosenOption;
  const appended = suffix.match(/^\s*选项\s+(url_only|local_storage)(?:：|$)/)?.[1];
  if (appended !== "url_only" && appended !== "local_storage") return unsupported("Unsupported persistence option in frozen requirement.");
  if (decisions !== undefined && !decision) return unsupported("缺少对应的持久化裁决记录。");
  if (decision && (recorded !== appended || !decision.options.some((option) =>
    option.option === recorded && option.requirementChange?.rawRequirementSuffix === "\n\n[人工裁决]" + suffix))) {
    return unsupported("任务裁决与冻结需求不一致。");
  }
  if (intent.kind === "resolved" && intent.mode !== appended) return unsupported("任务裁决与初始需求冲突。");
  return { kind: "resolved", mode: appended };
}
