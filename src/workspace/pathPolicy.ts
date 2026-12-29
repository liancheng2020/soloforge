import path from "node:path";
import { isRecord, isSafeRelativePosixPath } from "../types.js";
import {
  DELIVERY_FIXTURE_ALLOWED_PATHS, DELIVERY_FIXTURE_PROTECTED_PATHS,
} from "../orchestration/sealedPlan/fixture.js";

export interface ParsedTaskConstraints {
  readonly raw: string | null;
  readonly allowGroups: readonly (readonly string[])[];
  readonly extraForbiddenPaths: readonly string[];
  readonly recognizedBehavioralClauses: readonly string[];
  readonly unparseableClauses: readonly string[];
  readonly ambiguousClauses: readonly string[];
  readonly hasUnresolvedConstraints: boolean;
}

export interface TaskPathPolicy {
  readonly isIsolatedProject: boolean;
  readonly allowedPaths: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly effectiveAllowedPaths: readonly string[];
  readonly effectiveForbiddenPaths: readonly string[];
  readonly hasAllowlistConstraint: boolean;
  readonly constraintError: string | null;
  readonly parsedConstraints: ParsedTaskConstraints;
  readonly constraints: string | null;
}

export function normalizeRepoRelativePath(rawPath: string): string | null {
  if (rawPath.length === 0 || rawPath.includes("\0") || rawPath.includes("\\")) {
    return null;
  }
  const normalized = path.posix.normalize(rawPath);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized) ||
    !isSafeRelativePosixPath(normalized)
  ) {
    return null;
  }
  return normalized;
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function compileGlobPattern(rawPattern: string): RegExp | null {
  const trimmed = rawPattern.trim().replace(/^\.\//, "");
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.includes("\\")) {
    return null;
  }
  if (trimmed.startsWith("/") || trimmed.split("/").includes("..")) {
    return null;
  }
  const normalized = trimmed.endsWith("/") ? `${trimmed}**` : trimmed;
  let regex = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      continue;
    }
    regex += escapeRegExpChar(ch);
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesPathPattern(relPath: string, rawPattern: string): boolean {
  const normalized = normalizeRepoRelativePath(relPath);
  if (normalized === null) return false;
  const trimmed = rawPattern.trim().replace(/^\.\//, "");
  if (trimmed.length === 0) return false;
  if (trimmed === normalized) return true;
  if (trimmed.endsWith("/") && normalized.startsWith(trimmed)) return true;
  const compiled = compileGlobPattern(trimmed);
  if (compiled !== null && compiled.test(normalized)) return true;
  // Basename wildcard like ".env*" or "*.pem" also protects nested occurrences.
  if (!trimmed.includes("/") && (trimmed.includes("*") || trimmed.includes("?"))) {
    const basePattern = compileGlobPattern(`**/${trimmed}`);
    if (basePattern !== null && basePattern.test(normalized)) return true;
  }
  return false;
}

export function isPathAllowedByPolicy(
  relPath: string,
  policy: {
    readonly allowedPaths: readonly string[];
    readonly forbiddenPaths?: readonly string[];
    readonly protectedPaths?: readonly string[];
    readonly requiredAllowedPatterns?: readonly string[];
  },
): { readonly allowed: boolean; readonly reason: string } {
  const normalized = normalizeRepoRelativePath(relPath);
  if (normalized === null) {
    return { allowed: false, reason: `Invalid or unsafe relative path: ${relPath}` };
  }
  for (const pattern of policy.protectedPaths ?? []) {
    if (matchesPathPattern(normalized, pattern)) {
      return { allowed: false, reason: `Path ${normalized} matches protected pattern ${pattern}` };
    }
  }
  for (const pattern of policy.forbiddenPaths ?? []) {
    if (matchesPathPattern(normalized, pattern)) {
      return { allowed: false, reason: `Path ${normalized} matches forbidden pattern ${pattern}` };
    }
  }
  if (policy.allowedPaths.length === 0) {
    return { allowed: false, reason: "Allowed path policy is empty." };
  }
  let matchedBase: string | null = null;
  for (const pattern of policy.allowedPaths) {
    if (matchesPathPattern(normalized, pattern)) {
      matchedBase = pattern;
      break;
    }
  }
  if (matchedBase === null) {
    return {
      allowed: false,
      reason: `Path ${normalized} is outside allowedPaths (${policy.allowedPaths.join(", ")}).`,
    };
  }
  if (policy.requiredAllowedPatterns !== undefined) {
    if (policy.requiredAllowedPatterns.length === 0) {
      return {
        allowed: false,
        reason: `Path ${normalized} violates task constraints allowlist (no allowed paths remain after applying constraints).`,
      };
    }
    const matchedConstraint = policy.requiredAllowedPatterns.some((pattern) => matchesPathPattern(normalized, pattern));
    if (!matchedConstraint) {
      return {
        allowed: false,
        reason: `Path ${normalized} violates task constraints allowlist (${policy.requiredAllowedPatterns.join(", ")}).`,
      };
    }
  }
  return { allowed: true, reason: `Path ${normalized} matches allowed pattern ${matchedBase}` };
}

function sanitizeConstraintPathToken(rawToken: string): string | null {
  const cleaned = rawToken
    .trim()
    .replace(/^[`'"“”‘’（(【\[]+/, "")
    .replace(/[`'"“”‘’）)】\].,;:!?，。；：！？]+$/, "")
    .replace(/^\.\//, "");
  if (
    cleaned.length === 0 ||
    cleaned.includes("\0") ||
    cleaned.includes("\\") ||
    cleaned.includes("://") ||
    cleaned.startsWith("/") ||
    cleaned.split("/").includes("..")
  ) {
    return null;
  }
  if (!/^[A-Za-z0-9._/*?-]+$/.test(cleaned)) return null;
  if (!cleaned.includes("/") && !/\.(?:vue|ts|tsx|js|jsx|mjs|cjs|json|css|html|md|yaml|yml|lock)$/i.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function extractPathTokensFromClause(clause: string): readonly string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const normalized = sanitizeConstraintPathToken(candidate);
    if (normalized !== null && !seen.has(normalized)) {
      seen.add(normalized);
      found.push(normalized);
    }
  };
  for (const match of clause.matchAll(/`([^`]+)`/g)) {
    if (match[1] !== undefined) add(match[1]);
  }
  for (const match of clause.matchAll(/(?:^|[^A-Za-z0-9._/*?-])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._*?-]+)+\/?|\bpackage(?:-lock)?\.json\b|\bpnpm-lock\.yaml\b|\byarn\.lock\b)/g)) {
    if (match[1] !== undefined) add(match[1]);
  }
  return found;
}

const BEHAVIORAL_CONSTRAINT_PATTERN =
  /(?:不修改登记仓库|不改动登记仓库|只操作临时虚构副本|只操作临时副本|只操作隔离副本|执行(?:目标仓库|仓库|项目)?脚本|package\.json\s*脚本|真实(?:或|\/|、)?付费模型|真实模型|付费模型|外部模型|真实发送|真实推送|真实渠道|远端写入|git\s*(?:commit|push)|外联|网络请求|自动提交|自动推送|消息发送行为|发送行为|重发|\bscripts?\b|\bpaid\s+models?\b|\bexternal\s+models?\b|\breal\s+delivery\b|\bregistered\s+repo)/i;

// Supervised tasks may run commands or publish a branch. A path mentioned
// inside a command prohibition must never stand in for the whole restriction.
function isCompletePathProhibition(clause: string, tokens: readonly string[]): boolean {
  const match = /^(?:(?:禁止|不得|不要|不可|不能|不准|不允许|不|勿)\s*(?:修改|改动|改|新增|增加|改变|触碰|动|编辑|更改|删除)|(?:do not|don't|must not|never|forbid|no)\s+(?:modify|edit|change|touch|add|delete|edits? to|changes? to)\b)\s*(.+)$/i.exec(clause)
    ?? /^(.+?)\s*(?:保持不变|保持原样|不得改动|不可修改|不变|勿动|不动|\bunchanged)$/i.exec(clause);
  if (!match?.[1]) return false;
  const items = match[1].split(/(?:、|以及|与|和|及|或|\band\b|\bor\b|\s)+/i).filter(Boolean);
  return items.length > 0 && items.every(item => {
    const path = sanitizeConstraintPathToken(item);
    if (path !== null) return tokens.includes(path);
    return /^(?:测试文件|测试目录|测试代码|依赖|外部依赖|新依赖|第三方依赖|依赖包|后端代码|服务端代码|后端逻辑|发送逻辑|消息发送逻辑|后端|服务端|目标仓库配置|tsconfig|构建配置)$/.test(item);
  });
}

export function parseIsolatedTaskConstraints(
  constraints: string | null | undefined,
  options: { readonly strictPathClauses?: boolean } = {},
): ParsedTaskConstraints {
  const raw = typeof constraints === "string" && constraints.trim().length > 0 ? constraints.trim() : null;
  if (raw === null) {
    return {
      raw: null,
      allowGroups: [],
      extraForbiddenPaths: [],
      recognizedBehavioralClauses: [],
      unparseableClauses: [],
      ambiguousClauses: [],
      hasUnresolvedConstraints: false,
    };
  }
  const clauseLeadLookahead =
    "(?:禁止|不得|不要|不可|不能|不准|不改|不修改|不改动|不新增|不触碰|不增加|不改变|不执行|不调用|不允许|勿改|勿动|只操作|只改|只修改|只改动|只准|仅改|仅修改|仅改动|仅准|限定|仅限|只允许|仅允许|no\\b|do\\s+not\\b|don't\\b|forbid|must\\s+not\\b|never\\b|only\\b|restrict\\b)";
  const commaSplitRegex = new RegExp(`(?:[、]|\\s+)(?=\\s*${clauseLeadLookahead})`, "i");
  const conjSplitRegex = new RegExp(`\\s*(?:且|并且|并|同时|以及)\\s*(?=${clauseLeadLookahead})`, "i");

  const rawClauses = raw
    .split(/[;；。！？\r\n]+/)
    // A comma may either separate list items or begin a new restriction.
    .flatMap((part) => part.split(/[,，]/).reduce<string[]>((items, item) => {
      if (items.length && sanitizeConstraintPathToken(item) !== null) {
        items[items.length - 1] += "、" + item;
      } else {
        items.push(item);
      }
      return items;
    }, []))
    .flatMap((part) => part.split(commaSplitRegex))
    .flatMap((part) => part.split(conjSplitRegex))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const allowGroups: (readonly string[])[] = [];
  const extraForbidden: string[] = [];
  const recognizedBehavioral: string[] = [];
  const unparseable: string[] = [];
  const ambiguous: string[] = [];
  const addUnique = (target: string[], item: string): void => {
    if (!target.includes(item)) target.push(item);
  };

  const forbidPattern =
    /(?:禁止|不得|不要|不可|不能|不准|不改|不修改|不改动|不新增|不触碰|不增加|不改变|不执行|不调用|不允许|勿改|勿动|\bdo\s+not\b|\bdon't\b|\bforbid(?:den)?\b|\bmust\s+not\b|\bnever\b|\bno\s+(?:new|added|edits?|changes?|test|external|script))/i;
  const allowOnlyPattern =
    /(?:限定只(?:允许|准)?(?:修改|改动|改|触碰)?|限定仅(?:允许|准)?(?:修改|改动|改|触碰)?|限定(?:修改|改动|改|触碰)|仅(?:允许|准)(?:修改|改动|改|触碰)?|只(?:允许|准)(?:修改|改动|改|触碰)?|仅(?:修改|改动|改|触碰)|只(?:修改|改动|改|触碰)|仅限(?:于)?|仅在|\bonly\s+(?:modify|edit|change|touch|allow|update)\b|\brestrict(?:ed)?\s+to\b)/i;

  for (const clause of rawClauses) {
    const tokens = extractPathTokensFromClause(clause);
    const isForbid = forbidPattern.test(clause) ||
      /(?:保持不变|保持原样|不得改动|不可修改|不变|勿动|不动|排除|除外|\bunchanged\b)/i.test(clause);
    const isAllowOnly = allowOnlyPattern.test(clause);
    const isBehavioral = BEHAVIORAL_CONSTRAINT_PATTERN.test(clause);

    if (isAllowOnly && isForbid) {
      addUnique(ambiguous, clause);
      continue;
    }
    if (isAllowOnly) {
      if (options.strictPathClauses && clause.search(allowOnlyPattern) !== 0) {
        addUnique(ambiguous, clause);
        continue;
      }
      // A single list is a union. Separate restrictions must ALL hold.
      // Reject unconsumed prose instead of treating every mentioned file as writable.
      const targets = clause.replace(allowOnlyPattern, "").trim()
        .replace(/^(?:修改范围|修改|改动|改|触碰|编辑|更改|操作|更新|:|：)\s*/, "")
        .split(/(?:、|以及|与|和|及|或|\band\b|\bor\b|\s)+/i)
        .filter(Boolean)
        .map(sanitizeConstraintPathToken);
      if (targets.length > 0 && targets.every((item): item is string => item !== null)) {
        allowGroups.push(targets);
      } else {
        addUnique(ambiguous, clause);
      }
      continue;
    }
    if (isForbid) {
      if (options.strictPathClauses && !isBehavioral && clause !== "不修改禁止路径" &&
          !isCompletePathProhibition(clause, tokens)) {
        addUnique(ambiguous, clause);
        continue;
      }
      let matchedRule = false;
      for (const token of tokens) {
        addUnique(extraForbidden, token);
        matchedRule = true;
      }
      if (/(?:测试文件|新增测试|测试目录|测试代码|\btest\s+files?\b|(?:^|\s)tests?(?:$|\s))/i.test(clause)) {
        addUnique(extraForbidden, "test/**");
        matchedRule = true;
      }
      if (/(?:外部依赖|新依赖|新增依赖|第三方依赖|依赖包|依赖|\bdependenc(?:y|ies)\b|\bpackages?\b)/i.test(clause)) {
        for (const depFile of ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
          addUnique(extraForbidden, depFile);
        }
        matchedRule = true;
      }
      if (/(?:后端代码|服务端代码|后端逻辑|发送逻辑|消息发送(?:逻辑|行为)?|后端|服务端|\bserver\b|\bbackend\b)/i.test(clause)) {
        addUnique(extraForbidden, "server/**");
        matchedRule = true;
      }
      if (/(?:目标仓库配置|tsconfig|构建配置)/i.test(clause)) {
        addUnique(extraForbidden, "tsconfig*.json");
        addUnique(extraForbidden, "vite.config.*");
        matchedRule = true;
      }
      if (isBehavioral || /不修改禁止路径/.test(clause)) {
        addUnique(recognizedBehavioral, clause);
        matchedRule = true;
      }
      if (!matchedRule) {
        addUnique(ambiguous, clause);
      }
      continue;
    }
    if (isBehavioral && tokens.length === 0) {
      addUnique(recognizedBehavioral, clause);
      continue;
    }
    addUnique(unparseable, clause);
  }

  return {
    raw,
    allowGroups,
    extraForbiddenPaths: extraForbidden,
    recognizedBehavioralClauses: recognizedBehavioral,
    unparseableClauses: unparseable,
    ambiguousClauses: ambiguous,
    hasUnresolvedConstraints: unparseable.length > 0 || ambiguous.length > 0,
  };
}

// A sample path cannot prove containment of two globs. Only retain a
// pattern when the whole pattern is covered. Unsupported overlaps fail closed.
function coversPattern(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  if (!/[*?]/.test(inner) && !inner.endsWith("/")) return matchesPathPattern(inner, outer);
  if (outer === "**") return true;
  const prefix = outer.endsWith("/**") ? outer.slice(0, -2) : outer;
  return prefix.endsWith("/") && !/[*?]/.test(prefix) && inner.startsWith(prefix);
}

function intersectAllowLists(left: readonly string[], right: readonly string[]): string[] {
  const result = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      if (coversPattern(a, b)) result.add(b);
      else if (coversPattern(b, a)) result.add(a);
    }
  }
  return [...result];
}

export function applyConstraintsToPathPolicy(
  base: {
    readonly allowedPaths: readonly string[];
    readonly forbiddenPaths: readonly string[];
    readonly protectedPaths: readonly string[];
  },
  constraints: string | null | undefined,
): {
  readonly effectiveAllowedPaths: readonly string[];
  readonly effectiveForbiddenPaths: readonly string[];
  readonly hasAllowlistConstraint: boolean;
  readonly constraintError: string | null;
  readonly parsedConstraints: ParsedTaskConstraints;
} {
  const parsed = parseIsolatedTaskConstraints(constraints);
  const effectiveForbiddenPaths = [...new Set([...base.forbiddenPaths, ...parsed.extraForbiddenPaths])];
  const hasAllowlistConstraint = parsed.allowGroups.length > 0;

  const unresolvedParts: string[] = [];
  if (parsed.ambiguousClauses.length > 0) {
    unresolvedParts.push(`存在歧义或缺少明确路径目标的约束：${parsed.ambiguousClauses.join("；")}`);
  }
  if (parsed.unparseableClauses.length > 0) {
    unresolvedParts.push(`存在无法确定解析为路径或行为规则的约束：${parsed.unparseableClauses.join("；")}`);
  }

  const narrowed = parsed.allowGroups.reduce(intersectAllowLists, base.allowedPaths);
  const blocked = [...effectiveForbiddenPaths, ...base.protectedPaths];
  const writableNarrowed = narrowed.filter((pattern) => !blocked.some((item) => coversPattern(item, pattern)));

  if (writableNarrowed.length === 0) {
    unresolvedParts.push(
      `任务约束限定的路径（${parsed.allowGroups.map((group) => group.join(", ")).join(" ∩ ") || "项目范围"}）与项目允许路径（${base.allowedPaths.join(", ")}）扣除禁止/受保护路径后无有效交集`,
    );
  }

  return {
    effectiveAllowedPaths: unresolvedParts.length ? [] : writableNarrowed,
    effectiveForbiddenPaths,
    hasAllowlistConstraint,
    constraintError: unresolvedParts.length > 0
      ? `任务约束检查未通过，已阻断：${unresolvedParts.join("；")}`
      : null,
    parsedConstraints: parsed,
  };
}

function asStringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim().length > 0)) {
    return null;
  }
  return value as readonly string[];
}

export function resolveTaskPathPolicy(
  task: { readonly configSnapshot: Readonly<Record<string, unknown>> } | null | undefined,
): TaskPathPolicy {
  const rawPractice = task?.configSnapshot["v03cPractice"];
  const rawProfile = task?.configSnapshot["projectProfile"];
  const rawBinding = task?.configSnapshot["v03b1"];
  const rawConstraints =
    isRecord(rawPractice) && typeof rawPractice["constraints"] === "string"
      ? rawPractice["constraints"]
      : isRecord(rawProfile) && typeof rawProfile["constraints"] === "string"
        ? rawProfile["constraints"]
        : isRecord(rawBinding) && typeof rawBinding["constraints"] === "string"
          ? rawBinding["constraints"]
          : null;
  if (isRecord(rawProfile) && rawProfile["schemaVersion"] === "v05c-project-profile-binding.1") {
    const allowed = asStringArray(rawProfile["allowedPaths"]);
    const protectedPaths = asStringArray(rawProfile["protectedPaths"]);
    const forbidden = Array.isArray(rawProfile["forbiddenPaths"])
      && rawProfile["forbiddenPaths"].every((item) => typeof item === "string")
      ? (rawProfile["forbiddenPaths"] as readonly string[])
      : [];
    if (allowed !== null && allowed.length > 0 && protectedPaths !== null) {
      const applied = applyConstraintsToPathPolicy(
        { allowedPaths: allowed, forbiddenPaths: forbidden, protectedPaths },
        rawConstraints,
      );
      return {
        isIsolatedProject: true,
        allowedPaths: allowed,
        forbiddenPaths: forbidden,
        protectedPaths,
        effectiveAllowedPaths: applied.effectiveAllowedPaths,
        effectiveForbiddenPaths: applied.effectiveForbiddenPaths,
        hasAllowlistConstraint: applied.hasAllowlistConstraint,
        constraintError: applied.constraintError,
        parsedConstraints: applied.parsedConstraints,
        constraints: applied.parsedConstraints.raw,
      };
    }
  }
  if (isRecord(rawPractice) && rawPractice["executionMode"] === "isolated_project_practice") {
    const allowed = asStringArray(rawPractice["allowedPaths"]);
    const protectedPaths = asStringArray(rawPractice["protectedPaths"]);
    const forbidden = Array.isArray(rawPractice["forbiddenPaths"])
      && rawPractice["forbiddenPaths"].every((item) => typeof item === "string")
      ? (rawPractice["forbiddenPaths"] as readonly string[])
      : [];
    if (allowed !== null && allowed.length > 0 && protectedPaths !== null) {
      const applied = applyConstraintsToPathPolicy(
        { allowedPaths: allowed, forbiddenPaths: forbidden, protectedPaths },
        rawConstraints,
      );
      return {
        isIsolatedProject: true,
        allowedPaths: allowed,
        forbiddenPaths: forbidden,
        protectedPaths,
        effectiveAllowedPaths: applied.effectiveAllowedPaths,
        effectiveForbiddenPaths: applied.effectiveForbiddenPaths,
        hasAllowlistConstraint: applied.hasAllowlistConstraint,
        constraintError: applied.constraintError,
        parsedConstraints: applied.parsedConstraints,
        constraints: applied.parsedConstraints.raw,
      };
    }
  }
  if (isRecord(rawBinding) && rawBinding["executionMode"] === "supervised_delivery" && isRecord(rawBinding["project"])) {
    const project = rawBinding["project"];
    const allowed = asStringArray(project["allowedPaths"]);
    const hardLimits = isRecord(project["hardLimits"]) ? project["hardLimits"] : null;
    const protectedPaths = hardLimits !== null ? asStringArray(hardLimits["protectedPaths"]) : null;
    const forbidden = Array.isArray(project["forbiddenPaths"])
      && project["forbiddenPaths"].every((item) => typeof item === "string")
      ? (project["forbiddenPaths"] as readonly string[])
      : [];
    if (allowed !== null && allowed.length > 0 && protectedPaths !== null) {
      const applied = applyConstraintsToPathPolicy(
        { allowedPaths: allowed, forbiddenPaths: forbidden, protectedPaths },
        rawConstraints,
      );
      return {
        isIsolatedProject: true,
        allowedPaths: allowed,
        forbiddenPaths: forbidden,
        protectedPaths,
        effectiveAllowedPaths: applied.effectiveAllowedPaths,
        effectiveForbiddenPaths: applied.effectiveForbiddenPaths,
        hasAllowlistConstraint: applied.hasAllowlistConstraint,
        constraintError: applied.constraintError,
        parsedConstraints: applied.parsedConstraints,
        constraints: applied.parsedConstraints.raw,
      };
    }
  }
  const emptyParsed = parseIsolatedTaskConstraints(null);
  return {
    isIsolatedProject: false,
    allowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
    forbiddenPaths: [],
    protectedPaths: DELIVERY_FIXTURE_PROTECTED_PATHS,
    effectiveAllowedPaths: DELIVERY_FIXTURE_ALLOWED_PATHS,
    effectiveForbiddenPaths: [],
    hasAllowlistConstraint: false,
    constraintError: null,
    parsedConstraints: emptyParsed,
    constraints: rawConstraints,
  };
}
