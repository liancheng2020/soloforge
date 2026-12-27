import { createHash } from "node:crypto";
import { redactText } from "../redaction.js";
import { isNodeType, type NodeType } from "../stateTypes.js";
import { isAgentRole, isRecord, type AgentRole } from "../types.js";
import type { V02CDecisionRecord } from "../v02cTypes.js";
import {
  isDecisionNotificationType,
  type DecisionNotificationOptionSummary,
  type DecisionNotificationPayloadV1,
  type DecisionNotificationRecord,
  type DecisionNotificationType,
  type NotificationDeliverySource,
} from "./types.js";

const REDACTED = "[REDACTED]";
const REDACTED_CODE = "[REDACTED_CODE]";
const REDACTED_LOG = "[REDACTED_LOG]";
const REDACTED_INTERNAL_ADDRESS = "[REDACTED_INTERNAL_ADDRESS]";
const REDACTED_PATH = "[REDACTED_PATH]";

export const DECISION_NOTIFICATION_ACTION_HINT =
  "当前任务已暂停，请返回本地工作台处理此裁决；外部通知仅作提醒，不提供远程审批。";

const MAX_TITLE_LENGTH = 80;
const MAX_OPTION_LABEL_LENGTH = 120;
const MAX_OPTION_IMPACT_LENGTH = 200;
const MAX_QUESTION_LENGTH = 240;
const MAX_SUMMARY_LENGTH = 320;
const MAX_ERROR_SUMMARY_LENGTH = 240;

// A header can contain quoted commas, multiple parameters and folded lines.
// Discard the entire field before any generic redactor can split its value.
const CREDENTIAL_FIELD_PATTERN =
  /(?:\b(?:proxy-)?authorization|\b(?:x[-_ ])?api[ _-]*key|访问令牌|令牌|密钥|秘钥|口令|密码)["']?[ \t]*[:=：][^\n]*(?:\n[ \t]+[^\n]*)*/gi;

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  // Webhook URLs with secret token path segments (e.g. Feishu/Slack/Discord hooks)
  /https?:\/\/[^\s"'`<>()]+\/(?:open-apis\/bot\/v2\/hook|bot\/v2\/hook|webhooks?|hooks)\/[^\s"'`<>()]+/gi,
  // Credentialed connection strings (scheme://user:pass@host)
  /(?:https?|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|ftp|ssh):\/\/[^/\s:@"'`]+:[^/\s@"'`]+@[^\s"'`<>()]+/gi,
  // Additional provider/webhook secret headers and env assignments
  /((?:x-api-key|app[_-]?secret|signing[_-]?secret|webhook[_-]?secret|feishu[_-]?secret|lark[_-]?secret|bot[_-]?secret|private[_-]?key|session[_-]?secret|access[_-]?key|secret[_-]?access[_-]?key)["']?\s*[:=]\s*["']?)[^\s"'`,;}\]]+/gi,
  // Tenant/app access token prefixes (e.g. Feishu t-xxx, Slack xox*, AWS AKIA*)
  /\bt-[A-Za-z0-9_-]{12,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

// Bounded source code & diff blocks (never swallow subsequent log/secret lines separated by single newline)
const FENCED_CODE_BLOCK_PATTERN = /```[\s\S]*?```/g;
const DIFF_META_LINE =
  "(?:index |old mode |new mode |new file mode |deleted file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files |--- |\\+\\+\\+)[^\\n]*";
const DIFF_HUNK_BODY_LINE =
  "(?:[+-][^\\n]*|\\\\ No newline at end of file| (?!\\s*at\\s+)(?!\\s*File\\s+\")(?!\\s*Traceback\\b)(?!\\s*\\[?\\d{4}[-/]\\d{2}[-/]\\d{2})(?!\\s*(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\\b)(?!\\s*(?:stdout|stderr)\\s*:)(?!\\s*(?:proxy-)?authorization\\s*[:=：])[^\\n]*)";
const DIFF_HUNK_SECTION =
  `@@\\s+-\\d+(?:,\\d+)?\\s+\\+\\d+(?:,\\d+)?\\s+@@[^\\n]*(?:\\n${DIFF_HUNK_BODY_LINE})*`;
const DIFF_HEADER_BLOCK_PATTERN = new RegExp(
  `^\\s*diff --git\\s+\\S+\\s+\\S+[^\\n]*(?:\\n(?:${DIFF_META_LINE}))*(?:\\n${DIFF_HUNK_SECTION})*`,
  "gm",
);
const DIFF_HUNK_LINE_PATTERN =
  /(?:\bdiff --git\s+\S+\s+\S+|^\s*(?:@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@|---\s+a\/|\+\+\+\s+b\/)[^\n]*)/gm;
const SOURCE_CODE_LINE_PATTERN =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|import|from|def|func|fn|public|private|protected|return|raise|throw|try|catch|except|if|for|while|switch|with|module\.exports|require)\b[^\n]*(?:[{};=>():]|from\s+["'][^"']+["']|import\s+[A-Za-z_][\w.]*)[^\n]*$/gm;
const INLINE_FUNCTION_CODE_PATTERN =
  /\b(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{[^}]*\}/g;
const INLINE_ARROW_CODE_PATTERN =
  /\b(?:(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?(?:async\s*)?\([^)\n]*\)\s*=>\s*(?:\{[^}\n]*\}|[^;\n]+);?/g;
const INLINE_VAR_ASSIGN_CODE_PATTERN =
  /\b(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[\w<>\[\]| &]+)?\s*=\s*[^;\n]+;?/g;
const INLINE_CLASS_CODE_PATTERN =
  /\b(?:export\s+)?class\s+[A-Za-z_$][\w$]*(?:\s+extends\s+[A-Za-z_$][\w$.]*)?\s*\{[^}]*\}/g;
const INLINE_IMPORT_PATTERN =
  /\bimport\s+(?:type\s+)?(?:\{[^}]+\}|\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\s+from\s+["'][^"']+["'];?/g;
const INLINE_REQUIRE_OR_EXPORTS_PATTERN =
  /\b(?:module\.exports\s*=\s*[^;\n]+|require\s*\(\s*["'][^"']+["']\s*\));?/g;
const INLINE_PYTHON_CODE_PATTERN =
  /\b(?:def\s+[A-Za-z_][\w]*\s*\([^)\n]*\)\s*(?:->\s*[\w\[\], |]+)?\s*:\s*[^\n]+|from\s+[A-Za-z_][\w.]*\s+import\s+[^\n;]+|import\s+[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_][\w]*)?(?:\s*,\s*[A-Za-z_][\w.]*)*(?=$|[\n;])|lambda\b[^:\n]*:[^\n]+|raise\s+[A-Za-z_][\w.]*(?:\s*\([^)\n]*\))?|print\s*\([^)\n]*\)|os\.(?:environ(?:\[[^\]\n]+\]|\.[A-Za-z_]\w*\([^)\n]*\))|getenv\([^)\n]*\))|(?:if|for|while|with)\s+[^:\n]+:\s*[^\n]+|return\s+(?:None|True|False|['"`\[{(]|-?\d|[A-Za-z_]\w*(?:\s*[(\[.+*/-]|$))[^\n;]*)/g;
const INLINE_CONTROL_FLOW_CODE_PATTERN =
  /\b(?:if|for|while|switch)\s*\([^)\n]+\)\s*(?:\{[^}\n]*\}|[A-Za-z_$][\w$.]*\s*\([^)\n]*\);?)|\btry\s*\{[^}\n]*\}\s*catch\s*(?:\([^)\n]*\))?\s*\{[^}\n]*\}/g;
const INLINE_EXPORT_CODE_PATTERN =
  /\bexport\s+(?:default\s+)?(?:const|let|var|function|class|type|interface|[A-Za-z_$][\w$]*)\b[^\n;]*;/g;
const INLINE_FUNC_DECL_PATTERN =
  /\b(?:pub\s+)?(?:fn|func)\s+[A-Za-z_][\w]*\s*\([^)\n]*\)[^\n{]*\{[^}\n]*\}/g;
const INLINE_RETURN_OR_THROW_CODE_PATTERN =
  /\b(?:return\s+[^;\n]+;|throw\s+new\s+[A-Za-z_$][\w$]*\s*\([^)\n]*\);?)/g;
const INLINE_RUNTIME_CALL_PATTERN =
  /\b(?:await\s+[A-Za-z_$][\w$.]*\s*\([^)\n]*\)|console\.(?:log|error|warn|debug|info)\s*\([^)\n]*\)|process\.env(?:\.[A-Za-z_][\w]*|\[[^\]]+\])|db\.prepare\s*\([^)\n]*\)(?:\.[A-Za-z_][\w]*\([^)\n]*\))?);?/g;
const SQL_STATEMENT_PATTERN =
  /\b(?:SELECT\s+.+?\s+FROM\s+[A-Za-z_][\w.]*|INSERT\s+INTO\s+[A-Za-z_][\w.]*|UPDATE\s+[A-Za-z_][\w.]*\s+SET\s+|DELETE\s+FROM\s+[A-Za-z_][\w.]*|CREATE\s+TABLE\s+|ALTER\s+TABLE\s+|DROP\s+TABLE\s+)[^;\n]*;?/gi;

// Bounded raw log, stack trace, and error dump patterns
const PYTHON_TRACEBACK_PATTERN =
  /Traceback \(most recent call last\):(?:\n[ \t]+[^\n]*)+(?:\n[A-Za-z_][\w.]*(?:Error|Exception|Warning|Exit|Interrupt)\b[^\n]*)?/g;
const STACK_FRAME_LINE_PATTERN = /^\s*at\s+(?:async\s+)?[\w$.<>\[\]]+\s*\([^\n)]*\)\s*$/gm;
const STACK_FRAME_INLINE_PATTERN = /\bat\s+(?:async\s+)?[\w$.<>\[\]]+\s*\([^\n)]*:\d+(?::\d+)?\)/g;
const PYTHON_FILE_LINE_PATTERN = /\bFile\s+"[^"\n]+",\s*line\s+\d+(?:,\s*in\s+[^\n]+)?/g;
const TIMESTAMPED_LOG_LINE_PATTERN =
  /(?:^|[\s：:])\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s+(?:\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]?|\S)[^\n]*/gim;
const LEVEL_PREFIXED_LOG_PATTERN =
  /(?:^|[\s:：，。！？、；（【《「『“‘])(?:\[(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]|(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\s*[:|])\s*[^\n]+/gim;
const PLAIN_LEVEL_LOG_PATTERN =
  /(?:^|[\s:：，。！？、；（【《「『“‘])(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\s+[^\n]+/gim;
const STRUCTURED_LOG_KV_PATTERN =
  /\b(?:level\s*=\s*(?:trace|debug|info|warn|warning|error|fatal)\b|(?:ts|time|timestamp|pid|exitCode|exit_code|signal)\s*=\s*[^\s\n]+(?:\s+[a-z_]+\s*=\s*[^\s\n]+)+)[^\n]*/gi;
const JSON_LOG_LINE_PATTERN =
  /\{[^{}\n]*"(?:level|severity|stack|trace|stderr|stdout|errno|syscall)"\s*:\s*[^{}\n]*\}/gi;
const STDIO_LOG_LINE_PATTERN = /\b(?:stdout|stderr)\s*:\s*[^\n]+/gi;
const RUNTIME_ERROR_LOG_PATTERN =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AssertionError|AggregateError|SqliteError|Error)\s*:\s*[^\n]+/g;
const SYSCALL_ERROR_LOG_PATTERN =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|EPERM|EADDRINUSE|EPIPE|SIGKILL|SIGTERM)\b[^\n]*/g;
const TOOL_LOG_LINE_PATTERN =
  /(?:\bnpm\s+ERR![^\n]*|\bnode:internal\/[^\s\n]+)/g;
const HTTP_ACCESS_LOG_PATTERN =
  /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/[^\s\n]*\s+HTTP\/[0-9.]+\s+\d{3}\b[^\n]*/g;

// Internal network address patterns (IPv4, IPv6 loopback/ULA/link-local/site-local/IPv4-mapped/unspecified, internal hostnames)
const INTERNAL_IPV4_SUB =
  "(?:127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[0-1])\\.\\d{1,3}\\.\\d{1,3}|169\\.254\\.\\d{1,3}\\.\\d{1,3}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}|0\\.0\\.0\\.0)";
const INTERNAL_IPV6_HOST_SUB =
  `(?:(?:0{1,4}:){7}0{0,3}[01]|(?:0{1,4}:){0,6}:0{0,3}1|(?:(?:0{1,4}:){0,5}:)?ffff:(?:${INTERNAL_IPV4_SUB}|[0-9a-f]{1,4}:[0-9a-f]{1,4})|f[cd][0-9a-f]{2}:[0-9a-f:]+|fe[89a-f][0-9a-f]:[0-9a-f:]+(?:%(?:25)?[A-Za-z0-9._-]+)?|::)`;
const URL_TAIL_SUB = "(?::\\d{1,5})?(?:\\/[^\\s\"'`,;)\\]}\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]*)?";

const INTERNAL_IPV6_URL_PATTERN = new RegExp(
  `\\b(?:https?|wss?|ssh|ftp|postgres(?:ql)?|mysql|redis|mongodb(?:\\+srv)?|amqp):\\/\\/\\[${INTERNAL_IPV6_HOST_SUB}\\]${URL_TAIL_SUB}`,
  "gi",
);
const INTERNAL_URL_PATTERN = new RegExp(
  `\\b(?:https?|wss?|ssh|ftp|postgres(?:ql)?|mysql|redis|mongodb(?:\\+srv)?|amqp):\\/\\/(?:localhost|${INTERNAL_IPV4_SUB}|host\\.docker\\.internal|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9-]+)*\\.(?:local|internal|lan|home|corp|intranet|localhost)|[a-z0-9-]+:\\d{1,5})${URL_TAIL_SUB}`,
  "gi",
);
const BRACKETED_INTERNAL_IPV6_PATTERN = new RegExp(
  `\\[${INTERNAL_IPV6_HOST_SUB}\\]${URL_TAIL_SUB}`,
  "gi",
);
const BARE_INTERNAL_IPV6_PATTERN = new RegExp(
  `(?<![0-9a-fA-F])(?:(?:0{1,4}:){7}0{0,3}[01]|(?:0{1,4}:){1,6}:0{0,3}1|::0{0,3}1|(?:(?:0{1,4}:){0,5}:)?ffff:(?:${INTERNAL_IPV4_SUB}|[0-9a-f]{1,4}:[0-9a-f]{1,4})|f[cd][0-9a-f]{2}:[0-9a-f:]+|fe[89a-f][0-9a-f]:[0-9a-f:]+(?:%(?:25)?[A-Za-z0-9._-]+)?)(?![0-9a-fA-F:])`,
  "gi",
);
const BARE_LOCALHOST_PATTERN =
  /\blocalhost(?::\d{1,5})?(?:\/[^\s"'`,;)\]}\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]*)?/gi;
const BARE_PRIVATE_IP_PATTERN = new RegExp(
  `\\b${INTERNAL_IPV4_SUB}${URL_TAIL_SUB}`,
  "g",
);
const BARE_INTERNAL_HOST_PATTERN =
  /\b(?:host\.docker\.internal|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:local|internal|lan|home|corp|intranet))(?::\d{1,5})?(?:\/[^\s"'`,;)\]}\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]*)?/gi;

// Local absolute path patterns (colon/Chinese-punctuation preceded, Chinese/space paths, root-level files, Unix/Windows/UNC/home/file://)
const PATH_SEG_CHAR = "[^\\s\\\\/:~\"'`,;()\\[\\]{}\\r\\n<>|，。！？、；：（）【】《》「」『』“”‘’]";
const PATH_SEG_WITH_SPACES = `${PATH_SEG_CHAR}+(?:[ ]${PATH_SEG_CHAR}+){0,5}`;
const PATH_FINAL_SEGMENT =
  `(?:[A-Za-z0-9._-]+(?:[ ][A-Za-z0-9._-]+){0,5}\\.[A-Za-z0-9]{1,10}|${PATH_SEG_WITH_SPACES}\\.[A-Za-z0-9]{1,10}|${PATH_SEG_WITH_SPACES}(?=$|[\\r\\n\"'\`,;()\\[\\]{}，。！？、；：（）【】《》「」『』“”‘’])|[A-Za-z0-9._-]+|${PATH_SEG_CHAR}+)`;

const QUOTED_FILE_URL_PATTERN = /(["'`])file:\/\/[^"'`\r\n]+\1/gi;
const FILE_URL_PATTERN = new RegExp(
  `\\bfile:\\/\\/\\/?(?:(?:[A-Za-z]:|${PATH_SEG_CHAR}+)(?:\\/${PATH_SEG_WITH_SPACES})*\\/${PATH_FINAL_SEGMENT}|[^\\s\"'\`,;)\\]}\\r\\n<>|，。！？、；：（）【】《》「」『』“”‘’]+)`,
  "gi",
);
const QUOTED_ABS_PATH_PATTERN =
  /(["'`])(?:\/(?:Users|home|var|tmp|private|etc|opt|root|Volumes|Library|Applications|System|usr|srv|mnt|proc|dev|run)\/[^"'`\r\n]+|~\/[^"'`\r\n]+|[A-Za-z]:[\\/][^"'`\r\n]+|\\\\[A-Za-z0-9._-]+\\[^"'`\r\n]+)\1/g;
const UNC_PATH_PATTERN = new RegExp(
  `\\\\\\\\[A-Za-z0-9._-]+(?:\\\\${PATH_SEG_WITH_SPACES})*\\\\${PATH_FINAL_SEGMENT}`,
  "g",
);
const WINDOWS_BACKSLASH_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\${PATH_SEG_WITH_SPACES})*\\\\${PATH_FINAL_SEGMENT}`,
  "g",
);
const WINDOWS_SLASH_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])[A-Za-z]:(?:\\/${PATH_SEG_WITH_SPACES})*\\/${PATH_FINAL_SEGMENT}`,
  "g",
);
const HOME_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9._/-])~(?:\\/${PATH_SEG_WITH_SPACES})*\\/${PATH_FINAL_SEGMENT}`,
  "g",
);
const UNIX_KNOWN_ROOT_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9._/-])\\/(?:Users|home|var|tmp|private|etc|opt|root|Volumes|Library|Applications|System|usr|srv|mnt|proc|dev|run)(?:\\/${PATH_SEG_WITH_SPACES})*\\/${PATH_FINAL_SEGMENT}`,
  "g",
);
const UNIX_MULTI_SEGMENT_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9._/-])\\/${PATH_SEG_WITH_SPACES}(?:\\/${PATH_SEG_WITH_SPACES})*\\/${PATH_FINAL_SEGMENT}`,
  "g",
);
const UNIX_ROOT_FILE_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9._/-])\\/(?:\\.[A-Za-z0-9._-]+|${PATH_SEG_WITH_SPACES}\\.[A-Za-z0-9]{1,10}|(?:etc|var|tmp|proc|dev|sys|root|home|Users|opt|bin|sbin|usr|lib|boot|mnt|srv|run|private|Volumes|Library|Applications|System|hosts|passwd|shadow|fstab|profile|bashrc|zshrc)\\b)`,
  "g",
);
const UNIX_PUNCT_ROOT_PATH_PATTERN =
  /(?<=^|[\s:=(：，。！？、；（）【】《》「」『』“”‘’])\/[A-Za-z0-9._\u4e00-\u9fff-]+/g;

// Strict positive allowlists for persisted notification payloads.
// Unconfirmed free text is kept local-only in the workbench and replaced with controlled templates.
// Only fixed decision vocabulary and bounded ordinal aliases may leave the workbench.
// A syntactically valid identifier can still contain an embedded credential.
const PUBLIC_OPTION_IDS = new Set([
  "url_only", "local_cache_cleared", "keep_current_requirement",
  "keep_url_and_memory_scope", "tighten_legacy_cache_rule",
  "reuse_existing_filter_module", "upgrade_contract_for_cache_clearing",
  "local_storage", "strict_scope_current_version",
]);
// Only task prose with known UI terms can be copied to a notification.
// Unknown identifiers, numbers and machine output stay in the local workbench.
const SAFE_PROSE_PATTERN =
  /^(?:[\u4e00-\u9fff ，。！？、；：（）【】《》“”‘’「」『』·—…]|\b(?:URL|Reviewer|uncertain|R[1-9]\d?|AC-[1-9]\d?)\b)+$/u;
const SENSITIVE_PROSE_PATTERN = /令牌|密钥|秘钥|密码|口令|凭据|凭证|验证码|私钥|日志/;

const ALLOWED_PAYLOAD_KEYS = new Set<string>([
  "schemaVersion",
  "notificationType",
  "taskId",
  "decisionId",
  "issueKey",
  "requirementVersion",
  "sourceRole",
  "stageType",
  "round",
  "title",
  "question",
  "summary",
  "recommendedOption",
  "options",
  "evidenceCount",
  "createdAt",
  "expiresAt",
  "actionHint",
]);

const ALLOWED_OPTION_KEYS = new Set<string>([
  "option",
  "label",
  "impact",
  "recommended",
  "changesRequirement",
]);

export interface NotificationSanitizeOptions {
  readonly maxLength?: number;
  readonly extraSecrets?: readonly string[];
  readonly extraRedactor?: (text: string) => string;
}

function applyRedactors(
  value: string,
  options?: NotificationSanitizeOptions,
): string {
  let out = redactText(value, options?.extraSecrets);
  if (options?.extraRedactor !== undefined) {
    out = options.extraRedactor(out);
  }
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    out = out.replace(pattern, (...args: unknown[]) => {
      const fullMatch = typeof args[0] === "string" ? args[0] : "";
      const group1 = typeof args[1] === "string" ? args[1] : undefined;
      if (group1 !== undefined && fullMatch.startsWith(group1)) {
        // A previous pass may have already replaced the value (the match ends before "]").
        if (fullMatch.slice(group1.length) === "[REDACTED") return fullMatch;
        return `${group1}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength <= 1) {
    return text.slice(0, Math.max(0, maxLength));
  }
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

export function sanitizeNotificationText(
  raw: string,
  options?: NotificationSanitizeOptions,
): string {
  let text = raw.replace(/\r\n?/g, "\n");
  text = text.replace(ANSI_ESCAPE_PATTERN, "").replace(CONTROL_CHAR_PATTERN, " ");
  text = text.replace(CREDENTIAL_FIELD_PATTERN, REDACTED);
  text = applyRedactors(text, options);
  text = text
    .replace(FENCED_CODE_BLOCK_PATTERN, ` ${REDACTED_CODE} `)
    .replace(DIFF_HEADER_BLOCK_PATTERN, REDACTED_CODE)
    .replace(DIFF_HUNK_LINE_PATTERN, REDACTED_CODE)
    .replace(PYTHON_TRACEBACK_PATTERN, REDACTED_LOG)
    .replace(STACK_FRAME_LINE_PATTERN, REDACTED_LOG)
    .replace(STACK_FRAME_INLINE_PATTERN, REDACTED_LOG)
    .replace(PYTHON_FILE_LINE_PATTERN, REDACTED_LOG)
    .replace(TIMESTAMPED_LOG_LINE_PATTERN, ` ${REDACTED_LOG}`)
    .replace(LEVEL_PREFIXED_LOG_PATTERN, ` ${REDACTED_LOG}`)
    .replace(PLAIN_LEVEL_LOG_PATTERN, ` ${REDACTED_LOG}`)
    .replace(STRUCTURED_LOG_KV_PATTERN, REDACTED_LOG)
    .replace(JSON_LOG_LINE_PATTERN, REDACTED_LOG)
    .replace(STDIO_LOG_LINE_PATTERN, REDACTED_LOG)
    .replace(RUNTIME_ERROR_LOG_PATTERN, REDACTED_LOG)
    .replace(SYSCALL_ERROR_LOG_PATTERN, REDACTED_LOG)
    .replace(TOOL_LOG_LINE_PATTERN, REDACTED_LOG)
    .replace(HTTP_ACCESS_LOG_PATTERN, REDACTED_LOG)
    .replace(SOURCE_CODE_LINE_PATTERN, REDACTED_CODE)
    .replace(INLINE_FUNCTION_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_ARROW_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_VAR_ASSIGN_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_CLASS_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_IMPORT_PATTERN, REDACTED_CODE)
    .replace(INLINE_REQUIRE_OR_EXPORTS_PATTERN, REDACTED_CODE)
    .replace(INLINE_PYTHON_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_CONTROL_FLOW_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_EXPORT_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_FUNC_DECL_PATTERN, REDACTED_CODE)
    .replace(INLINE_RETURN_OR_THROW_CODE_PATTERN, REDACTED_CODE)
    .replace(INLINE_RUNTIME_CALL_PATTERN, REDACTED_CODE)
    .replace(SQL_STATEMENT_PATTERN, REDACTED_CODE)
    .replace(QUOTED_FILE_URL_PATTERN, `$1${REDACTED_PATH}$1`)
    .replace(FILE_URL_PATTERN, REDACTED_PATH)
    .replace(INTERNAL_IPV6_URL_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(INTERNAL_URL_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(BRACKETED_INTERNAL_IPV6_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(BARE_INTERNAL_IPV6_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(BARE_LOCALHOST_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(BARE_PRIVATE_IP_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(BARE_INTERNAL_HOST_PATTERN, REDACTED_INTERNAL_ADDRESS)
    .replace(QUOTED_ABS_PATH_PATTERN, `$1${REDACTED_PATH}$1`)
    .replace(UNC_PATH_PATTERN, REDACTED_PATH)
    .replace(WINDOWS_BACKSLASH_PATH_PATTERN, REDACTED_PATH)
    .replace(WINDOWS_SLASH_PATH_PATTERN, REDACTED_PATH)
    .replace(HOME_PATH_PATTERN, REDACTED_PATH)
    .replace(UNIX_KNOWN_ROOT_PATH_PATTERN, REDACTED_PATH)
    .replace(UNIX_MULTI_SEGMENT_PATH_PATTERN, REDACTED_PATH)
    .replace(UNIX_ROOT_FILE_PATH_PATTERN, REDACTED_PATH)
    .replace(UNIX_PUNCT_ROOT_PATH_PATTERN, REDACTED_PATH);
  text = applyRedactors(text, options);
  text = text.replace(/\s+/g, " ").trim();
  if (options?.maxLength !== undefined) {
    return truncateText(text, options.maxLength);
  }
  return text;
}

export function isConfirmedSafeNotificationText(sanitized: string, raw?: string): boolean {
  if (raw !== undefined) {
    const normalizedLines = raw.replace(/\r\n?/g, "\n").trim();
    if (normalizedLines.includes("\n")) {
      return false;
    }
    const normalizedSingle = normalizedLines.replace(/\s+/g, " ").trim();
    if (sanitized !== normalizedSingle) {
      return false;
    }
  }
  const trimmed = sanitized.trim();
  return /[\u4e00-\u9fff]/u.test(trimmed) &&
    SAFE_PROSE_PATTERN.test(trimmed) && !SENSITIVE_PROSE_PATTERN.test(trimmed);
}

function sanitizeControlledFreeText(
  raw: string,
  maxLength: number,
  fallbackTemplate: string,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): string {
  const unsliced = sanitizeNotificationText(raw, options);
  if (!isConfirmedSafeNotificationText(unsliced, raw)) {
    return truncateText(fallbackTemplate, maxLength);
  }
  return truncateText(unsliced, maxLength);
}

function isConfirmedSafeOptionId(
  rawOptionId: string,
  decision: V02CDecisionRecord,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): boolean {
  const ordinal = /^option_([1-9]\d*)$/.exec(rawOptionId);
  const known = PUBLIC_OPTION_IDS.has(rawOptionId) ||
    rawOptionId === `safe_upgrade_v${String(decision.requirementVersion + 1)}` ||
    (ordinal !== null && Number(ordinal[1]) <= decision.options.length);
  return known && sanitizeNotificationText(rawOptionId, options) === rawOptionId;
}

// Only an explicitly generated ID in a known format may appear in clear text.
// Older tasks without an origin marker and user-supplied lookalikes use aliases.
const SYSTEM_TASK_ID = /^(?:task-v02c-(?:\d{8}-\d{6}-[a-f0-9]{8}|[a-f0-9]{8}-[a-f0-9]{3})|task-v03b1-[a-f0-9]{24})$/;

export function notificationTaskReference(taskId: string, customTaskId = true): string {
  if (!customTaskId && SYSTEM_TASK_ID.test(taskId)) return taskId;
  return `task:${createHash("sha256").update(taskId, "utf8").digest("hex").slice(0, 32)}`;
}

function sanitizeControlledIssueKey(
  decision: V02CDecisionRecord,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): string {
  const { issueKey, stageType, requirementVersion } = decision;
  if (stageType !== null && issueKey === `ambiguity:req-v${String(requirementVersion)}:${stageType}` &&
      sanitizeNotificationText(issueKey, options) === issueKey) {
    return issueKey;
  }
  const digest = createHash("sha256").update(issueKey, "utf8").digest("hex").slice(0, 12);
  return `issue:${digest}`;
}

export const SAFE_NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
export const SAFE_WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAFE_LEASE_OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
export const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
export const SAFE_EXTERNAL_MESSAGE_ID_PATTERN = /^[A-Za-z0-9:._-]{4,128}$/;
export const SAFE_DEDUP_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}:[a-z][a-z0-9_]{1,63}$/;
export const SAFE_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}:[a-z][a-z0-9_]{1,63}:[a-f0-9]{16}$/;

export function isSafeNotificationMetadataToken(
  value: string,
  pattern: RegExp,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): boolean {
  if (!pattern.test(value)) {
    return false;
  }
  return sanitizeNotificationText(value, options) === value;
}

export function sanitizeNotificationMetadataIdForAudit(
  value: string | null | undefined,
  pattern: RegExp,
  fallbackPrefix: string,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (isSafeNotificationMetadataToken(value, pattern, options)) {
    return value;
  }
  const digest = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
  return `${fallbackPrefix}:${digest}`;
}

export function sanitizeNotificationErrorCode(
  raw: string | null | undefined,
  fallback: string,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length > 0 && isSafeNotificationMetadataToken(trimmed, SAFE_ERROR_CODE_PATTERN, options)) {
    return trimmed;
  }
  return fallback;
}

export function isValidNotificationExternalMessageId(
  raw: string,
  deliverySource: NotificationDeliverySource,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): boolean {
  if (!isSafeNotificationMetadataToken(raw, SAFE_EXTERNAL_MESSAGE_ID_PATTERN, options)) {
    return false;
  }
  if (deliverySource === "mock" && !raw.startsWith("mock:")) {
    return false;
  }
  return true;
}

export function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

export const isCanonicalLeaseExpiry = isCanonicalTimestamp;

export function notificationIdempotencyKey(
  record: Pick<DecisionNotificationRecord, "dedupKey" | "payloadSha256">,
): string {
  return record.dedupKey + ":" + record.payloadSha256.slice(0, 16);
}

// Rejections can be arbitrary values, including objects with throwing getters.
export function notificationExceptionSummary(
  error: unknown,
  options: Omit<NotificationSanitizeOptions, "maxLength">,
): string {
  try {
    const message: unknown = error instanceof Error ? error.message : error;
    if (typeof message === "string") {
      return sanitizeNotificationErrorSummary(message, options) ?? REDACTED;
    }
  } catch {
    // Never coerce or serialize an untrusted exception as a fallback.
  }
  return REDACTED;
}

export function sanitizeNotificationErrorSummary(
  raw: string | null | undefined,
  options?: Omit<NotificationSanitizeOptions, "maxLength">,
): string | null {
  if (!raw?.trim()) return null;
  // The separate error code remains available even if the provider text is unsafe.
  return sanitizeControlledFreeText(raw, MAX_ERROR_SUMMARY_LENGTH, REDACTED, options);
}

function buildStageTitle(stageType: NodeType | null, sourceRole: AgentRole | null): string {
  if (stageType === "design" || sourceRole === "designer") {
    return "设计待裁决";
  }
  if (stageType === "test_plan" || sourceRole === "tester") {
    return "测试待裁决";
  }
  if (stageType === "develop" || sourceRole === "developer") {
    return "开发待裁决";
  }
  if (stageType === "review" || sourceRole === "reviewer") {
    return "验收待裁决";
  }
  return "本地待裁决";
}

export function computeNotificationPayloadSha256(payloadJson: string): string {
  return createHash("sha256").update(payloadJson, "utf8").digest("hex");
}

/**
 * Builds a strictly whitelisted, controlled-template notification payload from an authoritative decision.
 * Unverified or contaminated free text is omitted and replaced with safe controlled templates.
 * Guarantees unique sanitized option IDs and a single valid recommendedOption.
 * Never clones the full decision object, evidence file paths, requirementChange text,
 * workspace paths, candidate diffs, or raw model outputs.
 */
export function buildDecisionNotificationPayload(
  decision: V02CDecisionRecord,
  notificationType: DecisionNotificationType = "decision_requested",
  options?: Omit<NotificationSanitizeOptions, "maxLength"> & { readonly customTaskId?: boolean },
): {
  readonly payload: DecisionNotificationPayloadV1;
  readonly payloadJson: string;
  readonly payloadSha256: string;
} {
  if (decision.options.length === 0) {
    throw new Error(
      `Cannot build notification payload for decision ${decision.decisionId}: options must not be empty.`,
    );
  }
  const originalOptionIds = new Set<string>();
  for (const item of decision.options) {
    if (item.option.trim().length === 0 || originalOptionIds.has(item.option)) {
      throw new Error(
        `Cannot build notification payload for decision ${decision.decisionId}: duplicate or empty option id "${item.option}".`,
      );
    }
    originalOptionIds.add(item.option);
  }
  if (!originalOptionIds.has(decision.recommendedOption)) {
    throw new Error(
      `Cannot build notification payload for decision ${decision.decisionId}: recommendedOption "${decision.recommendedOption}" does not match any offered option.`,
    );
  }

  const title = truncateText(buildStageTitle(decision.stageType, decision.sourceRole), MAX_TITLE_LENGTH);

  // Two-pass collision-free allocation so sanitized option IDs are always unique.
  const usedOptionIds = new Set<string>();
  const assignedIds: (string | undefined)[] = new Array<string | undefined>(decision.options.length);
  for (let i = 0; i < decision.options.length; i += 1) {
    const item = decision.options[i]!;
    if (isConfirmedSafeOptionId(item.option, decision, options) && !usedOptionIds.has(item.option)) {
      usedOptionIds.add(item.option);
      assignedIds[i] = item.option;
    }
  }
  for (let i = 0; i < decision.options.length; i += 1) {
    if (assignedIds[i] !== undefined) {
      continue;
    }
    let suffix = i + 1;
    while (usedOptionIds.has(`option_${String(suffix)}`)) {
      suffix += 1;
    }
    const fallbackId = `option_${String(suffix)}`;
    usedOptionIds.add(fallbackId);
    assignedIds[i] = fallbackId;
  }

  const optionIdMap = new Map<string, string>();
  for (let i = 0; i < decision.options.length; i += 1) {
    optionIdMap.set(decision.options[i]!.option, assignedIds[i]!);
  }
  const recommendedOption = optionIdMap.get(decision.recommendedOption);
  if (recommendedOption === undefined) {
    throw new Error(
      `Cannot build notification payload for decision ${decision.decisionId}: failed to resolve recommended option.`,
    );
  }

  const sanitizedOptions: DecisionNotificationOptionSummary[] = decision.options.map((item, idx) => {
    const safeOptionId = assignedIds[idx]!;
    return {
      option: safeOptionId,
      label: sanitizeControlledFreeText(
        item.label,
        MAX_OPTION_LABEL_LENGTH,
        `选项 ${String(idx + 1)}（请返回本地工作台查看完整说明）`,
        options,
      ),
      impact: sanitizeControlledFreeText(
        item.impact,
        MAX_OPTION_IMPACT_LENGTH,
        "请返回本地工作台查看该选项影响说明。",
        options,
      ),
      recommended: safeOptionId === recommendedOption,
      changesRequirement: item.requirementChange !== undefined,
    };
  });

  const payload: DecisionNotificationPayloadV1 = {
    schemaVersion: 1,
    notificationType,
    taskId: notificationTaskReference(decision.taskId, options?.customTaskId),
    decisionId: decision.decisionId,
    issueKey: sanitizeControlledIssueKey(decision, options),
    requirementVersion: decision.requirementVersion,
    sourceRole: decision.sourceRole,
    stageType: decision.stageType,
    round: decision.round,
    title,
    question: sanitizeControlledFreeText(
      decision.question,
      MAX_QUESTION_LENGTH,
      `${title}（需求 v${String(decision.requirementVersion)}）：存在待人工确认事项，请返回本地工作台查看详情。`,
      options,
    ),
    summary: sanitizeControlledFreeText(
      decision.description,
      MAX_SUMMARY_LENGTH,
      `需求 v${String(decision.requirementVersion)} · ${title}，共 ${String(decision.options.length)} 个可选方案，请返回本地工作台核对完整上下文后裁决。`,
      options,
    ),
    recommendedOption,
    options: sanitizedOptions,
    evidenceCount: decision.evidenceRefs.length,
    createdAt: decision.createdAt,
    expiresAt: decision.expiresAt,
    actionHint: DECISION_NOTIFICATION_ACTION_HINT,
  };
  const payloadJson = JSON.stringify(payload);
  const parsed = parseDecisionNotificationPayload(payloadJson);
  const payloadSha256 = computeNotificationPayloadSha256(payloadJson);
  return {
    payload: parsed,
    payloadJson,
    payloadSha256,
  };
}

function assertExactKeys(obj: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>, label: string): void {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected non-whitelisted key "${key}" in ${label}.`);
    }
  }
  for (const key of allowed) {
    if (!(key in obj)) {
      throw new Error(`Missing required key "${key}" in ${label}.`);
    }
  }
}

export function parseDecisionNotificationPayload(rawJson: string): DecisionNotificationPayloadV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Corrupted JSON in decision notification payload.");
  }
  if (!isRecord(parsed)) {
    throw new Error("Decision notification payload must be a JSON object.");
  }
  assertExactKeys(parsed, ALLOWED_PAYLOAD_KEYS, "DecisionNotificationPayloadV1");
  if (parsed["schemaVersion"] !== 1) {
    throw new Error("Unsupported decision notification payload schemaVersion.");
  }
  const notificationType = parsed["notificationType"];
  if (typeof notificationType !== "string" || !isDecisionNotificationType(notificationType)) {
    throw new Error("Invalid decision notification payload notificationType.");
  }
  const sourceRole = parsed["sourceRole"];
  if (sourceRole !== null && (typeof sourceRole !== "string" || !isAgentRole(sourceRole))) {
    throw new Error("Invalid decision notification payload sourceRole.");
  }
  const stageType = parsed["stageType"];
  if (stageType !== null && (typeof stageType !== "string" || !isNodeType(stageType))) {
    throw new Error("Invalid decision notification payload stageType.");
  }
  const round = parsed["round"];
  if (round !== null && (typeof round !== "number" || !Number.isSafeInteger(round))) {
    throw new Error("Invalid decision notification payload round.");
  }
  const requirementVersion = parsed["requirementVersion"];
  if (
    typeof requirementVersion !== "number" ||
    !Number.isSafeInteger(requirementVersion) ||
    requirementVersion < 1
  ) {
    throw new Error("Invalid decision notification payload requirementVersion.");
  }
  const evidenceCount = parsed["evidenceCount"];
  if (
    typeof evidenceCount !== "number" ||
    !Number.isSafeInteger(evidenceCount) ||
    evidenceCount < 0
  ) {
    throw new Error("Invalid decision notification payload evidenceCount.");
  }
  const stringFields = [
    "taskId",
    "decisionId",
    "issueKey",
    "title",
    "question",
    "summary",
    "recommendedOption",
    "createdAt",
    "expiresAt",
    "actionHint",
  ] as const;
  for (const field of stringFields) {
    if (typeof parsed[field] !== "string") {
      throw new Error(`Invalid decision notification payload field "${field}".`);
    }
  }
  const actionHint = parsed["actionHint"] as string;
  if (actionHint !== DECISION_NOTIFICATION_ACTION_HINT) {
    throw new Error("Invalid decision notification payload actionHint.");
  }
  const rawOptions = parsed["options"];
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    throw new Error("Invalid decision notification payload options.");
  }
  const seenOptionIds = new Set<string>();
  const options: DecisionNotificationOptionSummary[] = rawOptions.map((item, idx) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid decision notification option at index ${String(idx)}.`);
    }
    assertExactKeys(item, ALLOWED_OPTION_KEYS, `DecisionNotificationOptionSummary[${String(idx)}]`);
    if (
      typeof item["option"] !== "string" ||
      typeof item["label"] !== "string" ||
      typeof item["impact"] !== "string" ||
      typeof item["recommended"] !== "boolean" ||
      typeof item["changesRequirement"] !== "boolean"
    ) {
      throw new Error(`Invalid decision notification option field at index ${String(idx)}.`);
    }
    const optionId = item["option"];
    if (optionId.trim().length === 0 || seenOptionIds.has(optionId)) {
      throw new Error(`Duplicate or empty decision notification option id "${optionId}".`);
    }
    seenOptionIds.add(optionId);
    return {
      option: optionId,
      label: item["label"],
      impact: item["impact"],
      recommended: item["recommended"],
      changesRequirement: item["changesRequirement"],
    };
  });
  const recommendedOption = parsed["recommendedOption"] as string;
  if (!seenOptionIds.has(recommendedOption)) {
    throw new Error(
      `Decision notification recommendedOption "${recommendedOption}" does not match any valid option.`,
    );
  }
  const recommendedFlags = options.filter((item) => item.recommended);
  if (recommendedFlags.length !== 1 || recommendedFlags[0]!.option !== recommendedOption) {
    throw new Error(
      `Decision notification recommended flags must uniquely match recommendedOption "${recommendedOption}".`,
    );
  }
  return {
    schemaVersion: 1,
    notificationType,
    taskId: parsed["taskId"] as string,
    decisionId: parsed["decisionId"] as string,
    issueKey: parsed["issueKey"] as string,
    requirementVersion,
    sourceRole,
    stageType,
    round,
    title: parsed["title"] as string,
    question: parsed["question"] as string,
    summary: parsed["summary"] as string,
    recommendedOption,
    options,
    evidenceCount,
    createdAt: parsed["createdAt"] as string,
    expiresAt: parsed["expiresAt"] as string,
    actionHint,
  };
}
