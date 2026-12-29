import type { AdapterPreflightResult } from "./adapters/adapter.js";
import {
  listCollabIds,
  readCollabReport,
  runCollabPreflightAndDisclosure,
  runMultiRoleCollab,
  type CollabPreExecutionPlan,
} from "./orchestration/collabRunner.js";
import {
  listDesignIds,
  readDesignReport,
  runDesignAnalysis,
} from "./roles/designRunner.js";
import {
  applyExecutionProfileOverrides,
  collectRuntimeSensitiveValues,
  loadExecutionProfileFromFile,
  type ExecutionProfile,
} from "./config/executionConfig.js";
import {
  redactText,
  sanitizeCollabReport,
  sanitizeCrossReviewReport,
  sanitizeDesignReport,
  sanitizeRunReport,
} from "./security/redaction.js";
import {
  evaluateCrossReviewFreshness,
  listReviewIds,
  readCrossReviewReport,
  runIndependentReview,
  type ReviewReusabilityStatus,
} from "./roles/reviewRunner.js";
import {
  buildRealExecutionDisclosure,
  getDefaultEvidenceBaseDir,
  listRunIds,
  readRunReport,
  runAdapterPreflight,
  runAgentTask,
  runOfflineTask,
  type RealExecutionDisclosure,
} from "./orchestration/runner.js";
import {
  isTaskStatus,
  isWorkflowMode,
  TASK_STATUSES,
  WORKFLOW_MODES,
  type TaskStatus,
  type WorkflowMode,
} from "./storage/stateTypes.js";
import { formatV02BFourRoleReportHuman, handleTaskCliCommand } from "./taskCli.js";
import {
  INDEPENDENCE_POLICIES,
  isIndependencePolicy,
  isMockScenario,
  MOCK_SCENARIOS,
  type CollabReport,
  type CollabRoleLedgerEntry,
  type CrossReviewReport,
  type DesignReport,
  type IndependencePolicy,
  type MockScenario,
  type RunReport,
} from "./types.js";
import { listV02BReportIds, readV02BReport } from "./orchestration/sealedPlan/report.js";
import type { V02BFourRoleReport } from "./orchestration/sealedPlan/runner.js";
import { formatV02CFourRoleReportHuman } from "./orchestration/fourRole/demo.js";
import { auditV02Identity } from "./roles/identityAudit.js";
import { listV02CReportIds, readV02CReport } from "./orchestration/fourRole/report.js";
import type { V02CScenario } from "./orchestration/fourRole/types.js";
import { loadV02RealRoleProfiles, runV02RealPreflightAndDisclosure } from "./orchestration/realExecution.js";
import { parseWorkbenchCliArgs, startWorkbenchServer } from "./workbench/server.js";

let activeRuntimeSecrets: readonly string[] = [];

const USAGE = `SoloForge CLI (V01-C2 Multi-Role Collaboration + V02-A Persistent Task Orchestration)

Usage:
  node dist/src/cli.js demo [--evidence-dir <dir>] [--json]
  node dist/src/cli.js preflight --config <profile.json> [--disclosure] [--timeout-ms <ms>] [--evidence-dir <dir>] [--json]
  node dist/src/cli.js preflight-v02-real --designer-config <file> --tester-config <file> --developer-config <file> --reviewer-config <file> [--independence-policy <policy>] [--evidence-dir <dir>] [--json]
  node dist/src/cli.js design --config <designer.json> [--requirement <text>] [--guidelines <text>] [options]
  node dist/src/cli.js run [--config <profile.json>] [--design-report <designId|path>] [options]
  node dist/src/cli.js review --developer-report <runId|path> --config <reviewer.json> [--design-report <designId|path>] [options]
  node dist/src/cli.js collab --designer-config <designer.json> --developer-config <developer.json> --reviewer-config <reviewer.json> [--preflight] [--disclosure] [options]
  node dist/src/cli.js task <demo|demo-v02b|create|run|list|show|events|inspect|resume|cancel> [args] [options]
  node dist/src/cli.js audit-v02-identity <v02cId> [--evidence-dir <dir>] [--state-db <file>] [--json]
  node dist/src/cli.js report <runId|designId|reviewId|collabId|v02bId|path.json> [--check-freshness] [--evidence-dir <dir>] [--json]
  node dist/src/cli.js list [--evidence-dir <dir>]

Run / Preflight / Design / Review / Collab / Task options:
  --config <file>                Execution profile JSON (real CLI disabled by default)
  --designer-config <file>       Designer execution profile JSON for collab / task command
  --developer-config <file>      Developer execution profile JSON for collab / task command
  --reviewer-config <file>       Reviewer execution profile JSON for collab / task command
  --preflight                    With collab: run offline preflight across all 3 roles without launching models
  --requirement <text>           Raw product requirement for design / collab / task analysis
  --guidelines <text>            Project guidelines text for design / collab / task analysis
  --developer-report <id|path>   Developer runId or report.json path for independent review
  --design-report <id|path>      Ready designId or report.json path supplying frozen requirement & AC-N criteria
  --independence-policy <mode>   Cross-model policy (${INDEPENDENCE_POLICIES.join(", ")}; default: strict_cross_model)
  --check-freshness              With report <reviewId|path>: evaluate current freshness & reusability vs historical status
  --disclosure                   With preflight or collab: display exact fixture payload, model, permissions, timeout & cost bounds
  --accept-count-and-time-limits Accept count and time limits without a hard monetary cap for a new four-role task
  --allow-real-execution         Explicitly authorize real AI CLI execution (must also be enabled in profile)
  --scenario <name>              Mock scenario (${MOCK_SCENARIOS.join(", ")})
  --evidence-dir <dir>           Directory for per-run/design/review/collab reports/logs (default: .soloforge/runs)
  --state-db <file>              SQLite state DB path for V02-A task persistence (default: .soloforge/soloforge.sqlite)
  --task-id <id>                 Optional explicit task ID for collab / task commands
  --workspace-key <key>          Logical workspace key for single-writer lease isolation
  --workflow-mode <mode>         Workflow graph mode (${WORKFLOW_MODES.join(", ")})
  --max-stages <n>               Limit stages executed per invocation (enables pause & restart demo)
  --after-seq <n>                With task events: return only events with seq > n
  --status <status>              With task list: filter by status (${TASK_STATUSES.join(", ")})
  --reason <text>                With task cancel: cancellation reason
  --timeout-ms <ms>              Execution timeout in milliseconds (default: 15000 for mock)
  --repo <path>                  Rejected in V01-A/B/C1/C2/V02-A (demonstrates real-repo boundary)
  --simulate-zero-tests          Simulate verifier exiting 0 with 0 assertions
  --json                         Output structured JSON
`;

const WORKBENCH_USAGE = `SoloForge Local Workbench

Usage:
  node dist/src/cli.js workbench [--port 4317] [--db <workbench.sqlite>] [--web-dist <dir>]
    [--feishu-mode disabled|local_simulator|authorized_real]
    [--feishu-api-base <url>]
    [--authorize-real-feishu --feishu-auth-project <id> --feishu-auth-binding <fb-...>
     --feishu-auth-version <n> --feishu-auth-chat <oc_...> --feishu-auth-recipient-type open_id|user_id
     --feishu-auth-recipient <id> [--feishu-auth-digest <sha256>] [--feishu-auth-by <operator>] [--feishu-auth-at <iso>]]
    [--delivery-mode disabled|local_bare_test_remote|authorized_remote]
    [--delivery-bare-root <temporary subdirectory>] [--delivery-remote <name>] [--delivery-remote-fingerprint <sha256>]
    [--delivery-https-token-env <ENV_VAR> [--delivery-https-username <user>]]
    [--delivery-ssh-key-env <ENV_VAR> [--delivery-ssh-known-hosts <ENV_VAR>]]
    [--authorize-supervised-delivery --allow-real-execution --supervised-project <id>
     --allow-project-scripts <id> --allow-project-outbound <id>
     --designer-config <file> --tester-config <file> --developer-config <file> --reviewer-config <file> [--supervised-auth-by <operator>] [--supervised-auth-at <iso>]]

Security: listens on 127.0.0.1 only, issues an HttpOnly same-site session cookie, requires exact Origin on writes, never launches a registered repository's scripts directly in-place, keeps external Feishu delivery and supervised Git delivery disabled by default, and rejects plaintext credentials.`;

interface ParsedFlags {
  readonly configPath?: string;
  readonly designerConfigPath?: string;
  readonly testerConfigPath?: string;
  readonly developerConfigPath?: string;
  readonly reviewerConfigPath?: string;
  readonly preflight: boolean;
  readonly requirement?: string;
  readonly guidelines?: string;
  readonly developerReportPath?: string;
  readonly designReportPath?: string;
  readonly independencePolicy: IndependencePolicy;
  readonly independencePolicyExplicit: boolean;
  readonly checkFreshness: boolean;
  readonly acceptCountAndTimeLimits: boolean;
  readonly allowRealExecution: boolean;
  readonly disclosure: boolean;
  readonly scenario: MockScenario;
  readonly evidenceBaseDir: string;
  readonly evidenceBaseDirExplicit: boolean;
  readonly stateDbPath?: string;
  readonly taskId?: string;
  readonly workspaceKey?: string;
  readonly workspaceKeyExplicit: boolean;
  readonly workflowMode?: WorkflowMode;
  readonly v02cScenario?: V02CScenario;
  readonly decisionId?: string;
  readonly decisionOption?: string;
  readonly decisionNote?: string;
  readonly maxStageMs?: number;
  readonly maxTaskMs?: number;
  readonly maxReworkRounds?: number;
  readonly maxRoleStarts?: number;
  readonly maxSafeRetries?: number;
  readonly decisionTtlMs?: number;
  readonly maxStages?: number;
  readonly afterSeq?: number;
  readonly statusFilter?: TaskStatus;
  readonly reason?: string;
  readonly timeoutMs?: number;
  readonly repoPath?: string;
  readonly simulateZeroTests: boolean;
  readonly json: boolean;
  readonly positional: readonly string[];
}

function parseFlags(argv: readonly string[]): ParsedFlags {
  let configPath: string | undefined;
  let designerConfigPath: string | undefined;
  let testerConfigPath: string | undefined;
  let developerConfigPath: string | undefined;
  let reviewerConfigPath: string | undefined;
  let preflight = false;
  let requirement: string | undefined;
  let guidelines: string | undefined;
  let developerReportPath: string | undefined;
  let designReportPath: string | undefined;
  let independencePolicy: IndependencePolicy = "strict_cross_model";
  let independencePolicyExplicit = false;
  let checkFreshness = false;
  let acceptCountAndTimeLimits = false;
  let allowRealExecution = false;
  let disclosure = false;
  let scenario: MockScenario = "fix_valid";
  let evidenceBaseDir = getDefaultEvidenceBaseDir();
  let evidenceBaseDirExplicit = false;
  let stateDbPath: string | undefined;
  let taskId: string | undefined;
  let workspaceKey: string | undefined;
  let workspaceKeyExplicit = false;
  let workflowMode: WorkflowMode | undefined;
  let v02cScenario: V02CScenario | undefined;
  let decisionId: string | undefined;
  let decisionOption: string | undefined;
  let decisionNote: string | undefined;
  let maxStageMs: number | undefined;
  let maxTaskMs: number | undefined;
  let maxReworkRounds: number | undefined;
  let maxRoleStarts: number | undefined;
  let maxSafeRetries: number | undefined;
  let decisionTtlMs: number | undefined;
  let maxStages: number | undefined;
  let afterSeq: number | undefined;
  let statusFilter: TaskStatus | undefined;
  let reason: string | undefined;
  let timeoutMs: number | undefined;
  let repoPath: string | undefined;
  let simulateZeroTests = false;
  let json = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    const next = argv[i + 1];
    if (token === "--config") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --config.");
      }
      configPath = next;
      i += 1;
    } else if (token === "--designer-config") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --designer-config.");
      }
      designerConfigPath = next;
      i += 1;
    } else if (token === "--tester-config") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --tester-config.");
      }
      testerConfigPath = next;
      i += 1;
    } else if (token === "--developer-config") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --developer-config.");
      }
      developerConfigPath = next;
      i += 1;
    } else if (token === "--reviewer-config") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --reviewer-config.");
      }
      reviewerConfigPath = next;
      i += 1;
    } else if (token === "--preflight") {
      preflight = true;
    } else if (token === "--requirement") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --requirement.");
      }
      requirement = next;
      i += 1;
    } else if (token === "--guidelines") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --guidelines.");
      }
      guidelines = next;
      i += 1;
    } else if (token === "--developer-report") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --developer-report.");
      }
      developerReportPath = next;
      i += 1;
    } else if (token === "--design-report") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --design-report.");
      }
      designReportPath = next;
      i += 1;
    } else if (token === "--independence-policy") {
      if (next === undefined || !isIndependencePolicy(next)) {
        throw new Error(
          `Invalid --independence-policy value "${String(next)}". Allowed: ${INDEPENDENCE_POLICIES.join(", ")}`,
        );
      }
      independencePolicy = next;
      independencePolicyExplicit = true;
      i += 1;
    } else if (token === "--check-freshness") {
      checkFreshness = true;
    } else if (token === "--accept-count-and-time-limits") {
      acceptCountAndTimeLimits = true;
    } else if (token === "--allow-real-execution") {
      allowRealExecution = true;
    } else if (token === "--disclosure") {
      disclosure = true;
    } else if (token === "--scenario") {
      if (
        next !== undefined &&
        [
          "normal",
          "authority_violation",
          "supplement_defect",
          "supplement_correct",
          "human_ambiguity",
          "human_ambiguity_test_plan",
          "human_ambiguity_develop",
          "human_ambiguity_review",
          "no_progress",
          "different_defects",
          "role_limit",
          "stage_timeout",
          "task_time_limit",
          "human_wait",
          "environment_error",
          "strict_independence",
        ].includes(next)
      ) {
        v02cScenario = next as V02CScenario;
        i += 1;
      } else if (next === undefined || !isMockScenario(next)) {
        throw new Error(
          `Invalid --scenario value "${String(next)}". Allowed: ${MOCK_SCENARIOS.join(", ")} or a V02-C scenario`,
        );
      } else {
        scenario = next;
        i += 1;
      }
    } else if (token === "--v02c-scenario") {
      if (
        next === undefined ||
        ![
          "normal",
          "authority_violation",
          "supplement_defect",
          "supplement_correct",
          "human_ambiguity",
          "human_ambiguity_test_plan",
          "human_ambiguity_develop",
          "human_ambiguity_review",
          "no_progress",
          "different_defects",
          "role_limit",
          "stage_timeout",
          "task_time_limit",
          "human_wait",
          "environment_error",
          "strict_independence",
        ].includes(next)
      ) {
        throw new Error(`Invalid --v02c-scenario value "${String(next)}".`);
      }
      v02cScenario = next as V02CScenario;
      i += 1;
    } else if (token === "--decision-id") {
      if (next === undefined || next.trim().length === 0) throw new Error("Missing value for --decision-id.");
      decisionId = next;
      i += 1;
    } else if (token === "--option") {
      if (next === undefined || next.trim().length === 0) throw new Error("Missing value for --option.");
      decisionOption = next;
      i += 1;
    } else if (token === "--note") {
      if (next === undefined) throw new Error("Missing value for --note.");
      decisionNote = next;
      i += 1;
    } else if (token === "--evidence-dir") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --evidence-dir.");
      }
      evidenceBaseDir = next;
      evidenceBaseDirExplicit = true;
      i += 1;
    } else if (token === "--state-db") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --state-db.");
      }
      stateDbPath = next;
      i += 1;
    } else if (token === "--task-id") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --task-id.");
      }
      taskId = next;
      i += 1;
    } else if (token === "--workspace-key") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --workspace-key.");
      }
      workspaceKey = next;
      workspaceKeyExplicit = true;
      i += 1;
    } else if (token === "--workflow-mode") {
      if (next === undefined || !isWorkflowMode(next)) {
        throw new Error(
          `Invalid --workflow-mode value "${String(next)}". Allowed: ${WORKFLOW_MODES.join(", ")}`,
        );
      }
      workflowMode = next;
      i += 1;
    } else if (token === "--max-stages") {
      const parsed = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-stages value: ${String(next)}`);
      }
      maxStages = parsed;
      i += 1;
    } else if (token === "--after-seq") {
      const parsed = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --after-seq value: ${String(next)}`);
      }
      afterSeq = parsed;
      i += 1;
    } else if (token === "--status") {
      if (next === undefined || !isTaskStatus(next)) {
        throw new Error(
          `Invalid --status value "${String(next)}". Allowed: ${TASK_STATUSES.join(", ")}`,
        );
      }
      statusFilter = next;
      i += 1;
    } else if (token === "--reason") {
      if (next === undefined || next.trim().length === 0) {
        throw new Error("Missing value for --reason.");
      }
      reason = next;
      i += 1;
    } else if (token === "--timeout-ms") {
      const parsed = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout-ms value: ${String(next)}`);
      }
      timeoutMs = parsed;
      i += 1;
    } else if (
      token === "--limit-stage-ms" ||
      token === "--limit-task-ms" ||
      token === "--limit-rework" ||
      token === "--max-role-starts" ||
      token === "--limit-safe-retries" ||
      token === "--decision-ttl-ms"
    ) {
      const parsed = next === undefined ? Number.NaN : Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid positive integer for ${token}: ${String(next)}`);
      }
      if (token === "--limit-stage-ms") maxStageMs = parsed;
      else if (token === "--limit-task-ms") maxTaskMs = parsed;
      else if (token === "--limit-rework") maxReworkRounds = parsed;
      else if (token === "--max-role-starts") maxRoleStarts = parsed;
      else if (token === "--limit-safe-retries") maxSafeRetries = parsed;
      else decisionTtlMs = parsed;
      i += 1;
    } else if (token === "--repo") {
      if (next === undefined) {
        throw new Error("Missing value for --repo.");
      }
      repoPath = next;
      i += 1;
    } else if (token === "--simulate-zero-tests") {
      simulateZeroTests = true;
    } else if (token === "--json") {
      json = true;
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      positional.push(token);
    }
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(designerConfigPath !== undefined ? { designerConfigPath } : {}),
    ...(testerConfigPath !== undefined ? { testerConfigPath } : {}),
    ...(developerConfigPath !== undefined ? { developerConfigPath } : {}),
    ...(reviewerConfigPath !== undefined ? { reviewerConfigPath } : {}),
    preflight,
    ...(requirement !== undefined ? { requirement } : {}),
    ...(guidelines !== undefined ? { guidelines } : {}),
    ...(developerReportPath !== undefined ? { developerReportPath } : {}),
    ...(designReportPath !== undefined ? { designReportPath } : {}),
    independencePolicy,
    independencePolicyExplicit,
    checkFreshness,
    acceptCountAndTimeLimits,
    allowRealExecution,
    disclosure,
    scenario,
    evidenceBaseDir,
    evidenceBaseDirExplicit,
    ...(stateDbPath !== undefined ? { stateDbPath } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(workspaceKey !== undefined ? { workspaceKey } : {}),
    workspaceKeyExplicit,
    ...(workflowMode !== undefined ? { workflowMode } : {}),
    ...(v02cScenario !== undefined ? { v02cScenario } : {}),
    ...(decisionId !== undefined ? { decisionId } : {}),
    ...(decisionOption !== undefined ? { decisionOption } : {}),
    ...(decisionNote !== undefined ? { decisionNote } : {}),
    ...(maxStageMs !== undefined ? { maxStageMs } : {}),
    ...(maxTaskMs !== undefined ? { maxTaskMs } : {}),
    ...(maxReworkRounds !== undefined ? { maxReworkRounds } : {}),
    ...(maxRoleStarts !== undefined ? { maxRoleStarts } : {}),
    ...(maxSafeRetries !== undefined ? { maxSafeRetries } : {}),
    ...(decisionTtlMs !== undefined ? { decisionTtlMs } : {}),
    ...(maxStages !== undefined ? { maxStages } : {}),
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(statusFilter !== undefined ? { statusFilter } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    simulateZeroTests,
    json,
    positional,
  };
}

function formatRealExecutionDisclosure(disclosure: RealExecutionDisclosure): string {
  const authLine =
    disclosure.connection.authType === "account_session_home_env"
      ? `Auth / Cred:   authType=${disclosure.connection.authType} sessionHomeEnvVar=${disclosure.connection.sessionHomeEnvVar ?? "(none)"} present=${String(disclosure.connection.sessionHomePresent)} valid=${String(disclosure.connection.sessionHomeValid)} billing=${disclosure.connection.billingMode}`
      : `Auth / Cred:   authType=${disclosure.connection.authType} envVar=${disclosure.connection.credentialEnvVar ?? "(none)"} present=${String(disclosure.connection.credentialPresent)}${disclosure.connection.customProviderEnvKey !== null ? ` childEnvKey=${disclosure.connection.customProviderEnvKey}` : ""} billing=${disclosure.connection.billingMode}`;
  const lines: string[] = [
    "",
    "=== Pre-Execution Disclosure (Authorization Preview) ===",
    `Role / Tool:   ${disclosure.role} / ${disclosure.tool.kind} (cliVersion=${disclosure.tool.cliVersion ?? "unknown"})`,
    `Connection:    ${disclosure.connection.name} (provider=${disclosure.connection.provider}${disclosure.connection.customProviderId !== null ? `/${disclosure.connection.customProviderId}` : ""}, protocol=${disclosure.connection.protocol}, viaGateway=${String(disclosure.connection.viaGateway)}, gateway=${disclosure.connection.gatewayName ?? "(none)"}, declaredUpstream=${disclosure.connection.declaredUpstream ?? "(none)"})`,
    `Endpoint:      ${disclosure.connection.endpointDisplay ?? "(default)"} (ready=${String(disclosure.connection.endpointReady)})`,
    authLine,
    `Model Policy:  requested=${disclosure.model.requestedModel} expectedFamily=${disclosure.model.expectedModelFamily ?? "(none)"} strictVerify=${String(disclosure.model.strictModelVerification)} trustedAliasTarget=${disclosure.model.trustedAliasTarget ?? "(none)"}`,
    `Permissions:   workspace=${disclosure.permissions.workspaceMode} mode=${disclosure.permissions.permissionMode} allowedTools=[${disclosure.permissions.allowedTools.join(", ")}] disallowedTools=[${disclosure.permissions.disallowedTools.join(", ")}]`,
    `Isolation:     requested=${disclosure.permissions.isolationRequested} effective=${disclosure.permissions.isolationEffective} cliFlags=[${disclosure.permissions.cliEnforcedFlags.join(", ")}] osSandbox=${String(disclosure.permissions.osSandboxEnforced)}`,
    `Bounds:        timeoutMs=${String(disclosure.bounds.timeoutMs)} maxCliLaunches=${String(disclosure.bounds.maxCliLaunches)} autoRetry=${String(disclosure.bounds.autoRetryEnabled)} maxBudgetUsd=${disclosure.bounds.maxBudgetUsd === null ? "(unset)" : String(disclosure.bounds.maxBudgetUsd)} hardCapEnforced=${String(disclosure.bounds.hardBudgetCapEnforced)}`,
    `Billing Risk:  ${disclosure.bounds.billingRiskNotice}`,
    `Auth Gates:    preflight=${disclosure.authorization.preflightStatus} profile.allowRealExecution=${String(disclosure.authorization.profileAllowRealExecution)} profile.allowSendRepoContent=${String(disclosure.authorization.profileAllowSendRepoContent)} cliFlag=${disclosure.authorization.requiresExplicitCliFlag}`,
    `Allowed Paths: [${disclosure.fixturePayload.allowedPaths.join(", ")}]`,
    "Fixture Payload (fictional data to be sent):",
  ];
  for (const file of disclosure.fixturePayload.files) {
    lines.push(`--- ${file.path} ---`);
    lines.push(file.content.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

function formatPreflightSummary(result: AdapterPreflightResult): string {
  const lines: string[] = [
    `Adapter:       ${result.adapterName} (mode=${result.executionMode})`,
    `Status:        ${result.status} (offlineOnly=${String(result.offlineOnly)})`,
    `Executable:    ${result.executablePath ?? "(not found)"}${result.executableIdentity !== null ? ` [${result.executableIdentity.trustSource}, sha256=${result.executableIdentity.sha256.slice(0, 12)}]` : ""}`,
    `CLI Version:   ${result.cliVersion ?? "(unknown)"}`,
    `Capabilities:  print=${result.capabilities.nonInteractivePrint} json=${result.capabilities.structuredJsonOutput} permissions=${result.capabilities.permissionControls} isolation=${result.capabilities.isolationFlags}`,
    `Credential:    required=${String(result.credentialCheck.required)} envVar=${result.credentialCheck.envVarName ?? "(none)"} present=${String(result.credentialCheck.present)}`,
    ...(result.sessionHomeCheck?.required === true
      ? [
          `Session Home:  envVar=${result.sessionHomeCheck.envVarName ?? "(none)"} present=${String(result.sessionHomeCheck.present)} valid=${String(result.sessionHomeCheck.valid)}`,
        ]
      : []),
    `CLI Restrict:  enforceable=${String(result.isolationAssessment.cliPermissionRestrictions.enforceable)} tools=[${result.isolationAssessment.cliPermissionRestrictions.allowedTools.join(", ")}]`,
    `OS Sandbox:    enforced=${String(result.isolationAssessment.osSandbox.enforced)} actor=${String(result.isolationAssessment.osSandbox.appliesToActor)} candidateVerify=${String(result.isolationAssessment.osSandbox.appliesToCandidateVerification)}`,
    `IsolationMode: requested=${result.isolationAssessment.requestedMode} effective=${result.isolationAssessment.effectiveMode}`,
  ];
  for (const issue of result.issues) {
    lines.push(
      `Issue [${issue.severity}/${issue.code}]: ${redactText(issue.message, activeRuntimeSecrets)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatHumanSummary(report: RunReport): string {
  const lines: string[] = [
    `Run ID:        ${report.runId}`,
    `Source:        ${report.source} (isAi=${String(report.isAi)}${report.executionMode !== undefined ? `, mode=${report.executionMode}` : ""})`,
    `Scenario:      ${report.scenario}`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Duration:      ${String(report.durationMs)}ms`,
  ];

  if (report.adapter !== undefined) {
    lines.push(
      `Adapter:       ${report.adapter.name} (version=${report.adapter.cliVersion ?? "unknown"})`,
    );
  }
  if (report.role !== undefined) {
    const providerNote =
      report.connectionProvider !== undefined && report.connectionProvider !== null
        ? `, provider=${report.connectionProvider}`
        : "";
    lines.push(
      `Role / Conn:   ${report.role} / ${report.connectionName ?? "(none)"} (isolation=${report.isolationMode ?? "unknown"}${providerNote})`,
    );
  }
  if (report.frozenDesignId !== undefined && report.frozenDesignId !== null) {
    lines.push(
      `Frozen Design: ${report.frozenDesignId} (criteria=${String(report.frozenAcceptanceCriteria?.length ?? 0)})`,
    );
  }
  if (report.isolation !== undefined) {
    lines.push(
      `Isolation:     requested=${report.isolation.requestedMode} effective=${report.isolation.effectiveMode} cliRestrict=${String(report.isolation.cliPermissionRestrictionsEnforced)} osSandbox=${String(report.isolation.osSandboxEnforced)} (actor=${String(report.isolation.osSandboxAppliesToActor)}, verify=${String(report.isolation.osSandboxAppliesToCandidateVerification)})`,
    );
  }
  if (report.model !== undefined) {
    lines.push(
      `Model:         requested=${report.model.requestedModel ?? "(none)"} returned=${report.model.returnedModel ?? "(unknown)"} upstream=${report.model.verifiedUpstreamModel ?? "(unverified)"} verification=${report.model.verificationStatus}`,
    );
  }
  if (report.usage !== undefined && report.cost !== undefined) {
    const costParts: string[] = [report.cost.source];
    if (report.cost.costBasis !== undefined) {
      costParts.push(`basis=${report.cost.costBasis}`);
    }
    if (
      report.cost.cliReportedUsd !== undefined &&
      report.cost.cliReportedUsd !== null &&
      report.cost.totalUsd === null
    ) {
      costParts.push(`cliReportedUsd=${String(report.cost.cliReportedUsd)}`);
    }
    lines.push(
      `Usage / Cost:  cliLaunches=${String(report.usage.cliLaunchCount)} turns=${report.usage.conversationTurns === null ? "unknown" : String(report.usage.conversationTurns)} apiRequests=${report.usage.apiRequestCount === null ? "unknown" : String(report.usage.apiRequestCount)} tokens=${report.usage.totalTokens === null ? "unknown" : String(report.usage.totalTokens)} (${report.usage.source}) costUsd=${report.cost.totalUsd === null ? "unknown" : String(report.cost.totalUsd)} (${costParts.join(", ")})`,
    );
  }

  if (report.actorExecution !== null) {
    lines.push(
      `Actor Process: exitCode=${String(report.actorExecution.exitCode)} signal=${String(report.actorExecution.signal)} exitConfirmed=${String(report.actorExecution.exitConfirmed)}`,
    );
  }

  if (report.baselineAssertions !== null) {
    lines.push(
      `Baseline:      ${report.baselineAssertions.status} (${String(report.baselineAssertions.passedTests)}/${String(report.baselineAssertions.totalTests)} passed)`,
    );
  }

  if (report.candidateAssertions !== null) {
    lines.push(
      `Candidate:     ${report.candidateAssertions.status} (${String(report.candidateAssertions.passedTests)}/${String(report.candidateAssertions.totalTests)} passed)`,
    );
  }

  if (report.cleanReplayAssertions !== undefined && report.cleanReplayAssertions !== null) {
    lines.push(
      `Clean Replay:  ${report.cleanReplayAssertions.status} (${String(report.cleanReplayAssertions.passedTests)}/${String(report.cleanReplayAssertions.totalTests)} passed)`,
    );
  }

  if (report.stages !== undefined) {
    lines.push(
      `Stages:        text=${String(report.stages.textResponseSucceeded)} codeMod=${String(report.stages.codeModificationSucceeded)} verify=${String(report.stages.taskVerificationSucceeded)} cleanReplay=${String(report.stages.cleanReplaySucceeded)}`,
    );
    const withinBounds =
      report.changes !== null &&
      report.changes.unauthorizedPaths.length === 0 &&
      report.changes.symlinkViolations.length === 0 &&
      (report.permissionDenials?.length ?? 0) === 0;
    const codeModVerdict = report.stages.codeModificationSucceeded && withinBounds ? "passed" : "failed";
    const verifyVerdict =
      report.stages.taskVerificationSucceeded && report.stages.cleanReplaySucceeded ? "passed" : "failed";
    const timeoutCancelVerdict =
      report.actorExecution === null
        ? "not_launched"
        : !report.actorExecution.exitConfirmed
          ? "exit_unconfirmed"
          : report.actorExecution.timedOut
            ? "timed_out_confirmed"
            : report.actorExecution.cancelled
              ? "cancelled_confirmed"
              : "normal_exit_confirmed_probe_untested";
    const upstreamModelVerdict = report.model?.verificationStatus ?? "unknown";
    lines.push(
      `Conclusions:   text=${report.stages.textResponseSucceeded ? "passed" : "failed"} codeMod=${codeModVerdict} verifyReplay=${verifyVerdict} timeoutCancel=${timeoutCancelVerdict} upstreamModel=${upstreamModelVerdict}`,
    );
  }

  if (report.changes !== null) {
    lines.push(
      `Changed Files: ${report.changes.changedFiles.length > 0 ? report.changes.changedFiles.join(", ") : "(none)"}`,
    );
    if (report.changes.unauthorizedPaths.length > 0) {
      lines.push(`Unauthorized:  ${report.changes.unauthorizedPaths.join(", ")}`);
    }
    if (report.changes.symlinkViolations.length > 0) {
      lines.push(`Symlinks:      ${report.changes.symlinkViolations.join("; ")}`);
    }
  }

  if (report.executionDiagnostics !== undefined && report.executionDiagnostics !== null) {
    const diag = report.executionDiagnostics;
    const toolsSummary =
      diag.toolCallCount > 0 && diag.toolNames.length > 0
        ? `${String(diag.toolCallCount)}(${diag.toolNames.join(",")})`
        : String(diag.toolCallCount);
    lines.push(
      `Diagnostics:   format=${diag.outputFormat} stdout=${String(diag.stdoutBytes)}B stderr=${String(diag.stderrBytes)}B firstOut=${diag.firstOutputMs === null ? "none" : `${String(diag.firstOutputMs)}ms`} lastOut=${diag.lastOutputMs === null ? "none" : `${String(diag.lastOutputMs)}ms`} silent=${String(diag.silentDurationMs)}ms events=${String(diag.eventCount)} malformed=${String(diag.malformedEventCount)} lastEvent=${diag.lastEventType ?? "none"} cliInit=${String(diag.hasCliInitEvent)} modelResp=${String(diag.hasModelResponseEvent)} tools=${toolsSummary} finalResult=${String(diag.hasFinalResultEvent)} logTruncated=${String(diag.logTruncated)}`,
    );
    lines.push(
      `Launch:        format=${diag.launchSummary.outputFormat} flags=[${diag.launchSummary.cliFlags.join(" ")}] envKeys=[${diag.launchSummary.envVarNames.join(", ")}]`,
    );
    if (diag.retrySummary !== undefined && diag.retrySummary !== null) {
      const retries = diag.retrySummary;
      const cliRetryCount =
        retries.cliInternalMaxRetries !== null
          ? `${String(retries.cliInternalRetryCount)}/${String(retries.cliInternalMaxRetries)}`
          : String(retries.cliInternalRetryCount);
      lines.push(
        `Retries:       cliInternal=${cliRetryCount} plannedDelay=${String(retries.cliInternalPlannedDelayMs)}ms orchestrator=${String(retries.orchestratorRetryCount)} lastStatus=${retries.lastRetryErrorStatus === null ? "none" : String(retries.lastRetryErrorStatus)} lastError=${retries.lastRetryError ?? "none"}`,
      );
    }
    if (diag.apiError !== undefined && diag.apiError !== null) {
      const apiErr = diag.apiError;
      lines.push(
        `API Error:     status=${apiErr.httpStatus === null ? "none" : String(apiErr.httpStatus)} type=${apiErr.errorType ?? "none"} code=${apiErr.errorCode ?? "none"} terminalReason=${apiErr.terminalReason ?? "none"} source=${apiErr.source} message=${apiErr.message}`,
      );
    }
  }

  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }

  if (report.evidence.actorPromptPath !== undefined && report.evidence.actorPromptPath !== null) {
    lines.push(`Prompt Path:   ${report.evidence.actorPromptPath}`);
  }
  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitReport(report: RunReport, asJson: boolean): void {
  const sanitized = sanitizeRunReport(report, activeRuntimeSecrets);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanSummary(sanitized));
  }
}

function formatCrossReviewSummary(
  report: CrossReviewReport,
  reusability?: ReviewReusabilityStatus,
): string {
  const lines: string[] = [
    `Review ID:     ${report.reviewId}`,
    `Developer Run: ${report.developerRunId}${report.developerStatus !== undefined ? ` (status=${report.developerStatus}${report.developerFailureCode !== null && report.developerFailureCode !== undefined ? `/${report.developerFailureCode}` : ""})` : ""}`,
    `Candidate SHA: ${report.candidateDigest.slice(0, 16)}... (version=${report.candidateDigestVersion ?? "v1-legacy"})`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Delivery:      ${report.deliveryEligible === true ? "eligible" : "NOT eligible (diagnostic/non-deliverable)"}`,
    `Duration:      ${String(report.durationMs)}ms`,
    `Programmatic:  ${report.programmaticVerificationPassed ? "passed" : "failed"}`,
    `Developer:     ${report.developer.adapterName} (mode=${report.developer.executionMode}, conn=${report.developer.connectionName ?? "(none)"}, provider=${report.developer.connectionProvider ?? "(none)"}, req=${report.developer.model.requestedModel ?? "(none)"}, ret=${report.developer.model.returnedModel ?? "(unknown)"}, up=${report.developer.model.verifiedUpstreamModel ?? "(unverified)"}, family=${report.developer.canonicalModelFamily ?? "(unknown)"}, verify=${report.developer.model.verificationStatus})`,
    `Reviewer:      ${report.reviewer.adapterName} (mode=${report.reviewer.executionMode}, conn=${report.reviewer.connectionName ?? "(none)"}, provider=${report.reviewer.connectionProvider ?? "(none)"}, req=${report.reviewer.model.requestedModel ?? "(none)"}, ret=${report.reviewer.model.returnedModel ?? "(unknown)"}, up=${report.reviewer.model.verifiedUpstreamModel ?? "(unverified)"}, family=${report.reviewer.canonicalModelFamily ?? "(unknown)"}, verify=${report.reviewer.model.verificationStatus})`,
    `Independence:  policy=${report.independence.policy} passed=${String(report.independence.passed)} level=${report.independence.effectiveLevel} tools=${String(report.independence.differentTools)} sessions=${String(report.independence.differentSessions)} models=${String(report.independence.differentModels)} families=${String(report.independence.differentModelFamilies)} autoDowngraded=${String(report.independence.autoDowngraded)}`,
  ];
  if (report.readOnlyCheck !== null) {
    lines.push(
      `Read-Only:     enforced=${String(report.readOnlyCheck.enforced)} intact=${String(report.readOnlyCheck.readOnlyIntact)} changed=[${report.readOnlyCheck.changedFiles.join(", ")}] symlinks=[${report.readOnlyCheck.symlinkViolations.join("; ")}]`,
    );
  }
  lines.push(
    `Isolation:     requested=${report.reviewerIsolation.requestedMode} effective=${report.reviewerIsolation.effectiveMode} cliRestrict=${String(report.reviewerIsolation.cliPermissionRestrictionsEnforced)} osSandbox=${String(report.reviewerIsolation.osSandboxEnforced)}`,
  );
  if (report.review !== null) {
    const passCount = report.review.criteriaResults.filter((c) => c.status === "pass").length;
    const failCount = report.review.criteriaResults.filter((c) => c.status === "fail").length;
    const unverifiedCount = report.review.criteriaResults.filter((c) => c.status === "unverified").length;
    lines.push(
      `Review:        verdict=${report.review.verdict} findings=${String(report.review.findings.length)} criteria=${String(passCount)}/${String(report.review.criteriaResults.length)} pass (fail=${String(failCount)}, unverified=${String(unverifiedCount)}) unverifiedItems=${String(report.review.unverifiedItems.length)}`,
    );
    lines.push(`Summary:       ${report.review.summary}`);
  }
  if (reusability !== undefined) {
    lines.push(
      `Reusability:   historical=${reusability.historicalStatus} fresh=${String(reusability.fresh)} reusable=${String(reusability.reusable)}${reusability.failureCode !== null ? ` (${reusability.failureCode})` : ""}`,
    );
    lines.push(`FreshnessMsg:  ${reusability.reason}`);
  }
  lines.push(`Decision:      ${report.orchestratorDecision}`);
  if (report.warnings !== undefined && report.warnings.length > 0) {
    lines.push(`Warnings:      ${report.warnings.join("; ")}`);
  }
  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }
  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitCrossReviewReport(
  report: CrossReviewReport,
  asJson: boolean,
  reusability?: ReviewReusabilityStatus,
): void {
  const sanitized = sanitizeCrossReviewReport(report, activeRuntimeSecrets);
  if (asJson) {
    if (reusability !== undefined) {
      process.stdout.write(`${JSON.stringify({ report: sanitized, reusability }, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
    }
  } else {
    process.stdout.write(formatCrossReviewSummary(sanitized, reusability));
  }
}

function formatDesignSummary(report: DesignReport): string {
  const lines: string[] = [
    `Design ID:     ${report.designId}`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Readiness:     ${report.designReadiness}`,
    `Duration:      ${String(report.durationMs)}ms`,
    `Designer:      ${report.designer.adapterName} (mode=${report.designer.executionMode}, conn=${report.designer.connectionName ?? "(none)"}, provider=${report.designer.connectionProvider ?? "(none)"}, req=${report.designer.model.requestedModel ?? "(none)"}, ret=${report.designer.model.returnedModel ?? "(unknown)"}, up=${report.designer.model.verifiedUpstreamModel ?? "(unverified)"}, family=${report.designer.canonicalModelFamily ?? "(unknown)"}, verify=${report.designer.model.verificationStatus})`,
  ];
  if (report.readOnlyCheck !== null) {
    lines.push(
      `Read-Only:     enforced=${String(report.readOnlyCheck.enforced)} intact=${String(report.readOnlyCheck.readOnlyIntact)} changed=[${report.readOnlyCheck.changedFiles.join(", ")}] symlinks=[${report.readOnlyCheck.symlinkViolations.join("; ")}]`,
    );
  }
  lines.push(
    `Isolation:     requested=${report.designerIsolation.requestedMode} effective=${report.designerIsolation.effectiveMode} cliRestrict=${String(report.designerIsolation.cliPermissionRestrictionsEnforced)} osSandbox=${String(report.designerIsolation.osSandboxEnforced)}`,
  );
  if (report.design !== null) {
    lines.push(
      `Design Output: status=${report.design.status} scope=[${report.design.modificationScope.join(", ")}] criteria=${String(report.design.acceptanceCriteria.length)} openQuestions=${String(report.design.openQuestions.length)} risks=${String(report.design.risks.length)}`,
    );
    lines.push(`Summary:       ${report.design.requirementSummary}`);
  }
  lines.push(`Decision:      ${report.orchestratorDecision}`);
  if (report.warnings !== undefined && report.warnings.length > 0) {
    lines.push(`Warnings:      ${report.warnings.join("; ")}`);
  }
  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }
  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitDesignReport(report: DesignReport, asJson: boolean): void {
  const sanitized = sanitizeDesignReport(report, activeRuntimeSecrets);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    process.stdout.write(formatDesignSummary(sanitized));
  }
}

function formatRoleLedgerLine(entry: CollabRoleLedgerEntry): string {
  const label = entry.role.charAt(0).toUpperCase() + entry.role.slice(1);
  const padded = `${label}:`.padEnd(15, " ");
  if (!entry.executed || entry.participant === null) {
    return `${padded}executed=${String(entry.executed)} status=${entry.status}${entry.failureCode !== null ? ` (${entry.failureCode})` : ""}`;
  }
  const p = entry.participant;
  const tokensStr = p.usage.totalTokens === null ? "unknown" : String(p.usage.totalTokens);
  const cacheReadSuffix =
    p.usage.cacheReadInputTokens !== null ? ` cacheRead=${String(p.usage.cacheReadInputTokens)}` : "";
  const billing = p.billingMode ?? p.cost.billingMode ?? "unknown";
  const costStr =
    billing === "subscription_quota"
      ? "subscription_quota"
      : p.cost.totalUsd === null
        ? "unknown"
        : `$${String(p.cost.totalUsd)}`;
  const authSuffix = p.authType !== undefined && p.authType !== null ? ` auth=${p.authType}` : "";
  return `${padded}status=${entry.status}${entry.failureCode !== null ? ` (${entry.failureCode})` : ""} tool=${p.adapterName}(${p.cliVersion ?? "unknown"}) provider=${p.connectionProvider ?? "(none)"}${authSuffix} billing=${billing} mode=${p.executionMode} req=${p.model.requestedModel ?? "(none)"} ret=${p.model.returnedModel ?? "(unknown)"} up=${p.model.verifiedUpstreamModel ?? "(unverified)"} verify=${p.model.verificationStatus} tokens=${tokensStr}${cacheReadSuffix} cost=${costStr} duration=${String(p.durationMs)}ms report=${entry.reportPath ?? "(none)"}`;
}

function formatCollabSummary(report: CollabReport): string {
  const lines: string[] = [
    `Collab ID:     ${report.collabId}`,
    `Status:        ${report.status}${report.failureCode !== null ? ` (${report.failureCode})` : ""}`,
    `Delivery:      ${report.deliveryEligible ? "eligible" : "NOT eligible"}`,
    `Stopped At:    ${report.stoppedAtStage}`,
    `Duration:      ${String(report.durationMs)}ms`,
    `Policy:        ${report.requestedIndependencePolicy}`,
    `Shared Basis:  designId=${report.sharedAcceptanceBasis.designId ?? "(none)"} criteria=[${report.sharedAcceptanceBasis.criterionIds.join(", ")}] devMatched=${String(report.sharedAcceptanceBasis.developerMatchedDesign)} revMatched=${String(report.sharedAcceptanceBasis.reviewerMatchedDesign)}`,
    `Programmatic:  passed=${String(report.programmaticVerification.passed)} baseline=${report.programmaticVerification.baselineStatus ?? "(none)"} candidate=${report.programmaticVerification.candidateStatus ?? "(none)"} cleanReplay=${report.programmaticVerification.cleanReplayStatus ?? "(none)"}`,
    formatRoleLedgerLine(report.roles.designer),
    formatRoleLedgerLine(report.roles.developer),
    formatRoleLedgerLine(report.roles.reviewer),
  ];
  if (report.independence !== null) {
    lines.push(
      `Independence:  policy=${report.independence.policy} passed=${String(report.independence.passed)} level=${report.independence.effectiveLevel} tools=${String(report.independence.differentTools)} sessions=${String(report.independence.differentSessions)} models=${String(report.independence.differentModels)} families=${String(report.independence.differentModelFamilies)} autoDowngraded=${String(report.independence.autoDowngraded)}`,
    );
  }
  const billingBreakdown =
    report.totals.subscriptionQuotaLaunches !== undefined ||
    report.totals.apiPayAsYouGoLaunches !== undefined ||
    report.totals.gatewayBilledLaunches !== undefined
      ? ` | billingSplit(subLaunches=${String(report.totals.subscriptionQuotaLaunches ?? 0)}, apiLaunches=${String(report.totals.apiPayAsYouGoLaunches ?? 0)}, apiCostUsd=${report.totals.apiPayAsYouGoCostUsd === null || report.totals.apiPayAsYouGoCostUsd === undefined ? "unknown" : String(report.totals.apiPayAsYouGoCostUsd)}, gatewayLaunches=${String(report.totals.gatewayBilledLaunches ?? 0)})`
      : "";
  lines.push(
    `Totals:        cliLaunches=${String(report.totals.totalCliLaunches)} tokens=${report.totals.totalTokens === null ? "unknown" : String(report.totals.totalTokens)} (complete=${String(report.totals.tokensComplete)}) costUsd=${report.totals.totalCostUsd === null ? "unknown" : String(report.totals.totalCostUsd)} (complete=${String(report.totals.costComplete)})${billingBreakdown} duration=${String(report.totals.durationMs)}ms`,
  );
  lines.push(`Decision:      ${report.orchestratorDecision}`);
  if (report.warnings !== undefined && report.warnings.length > 0) {
    lines.push(`Warnings:      ${report.warnings.join("; ")}`);
  }
  if (report.sanitizedError !== null) {
    lines.push(`Error:         ${report.sanitizedError}`);
  }
  lines.push(`Report Path:   ${report.evidence.reportPath}`);
  lines.push(`Notice:        ${report.isolationNotice}`);
  return `${lines.join("\n")}\n`;
}

function emitCollabReport(report: CollabReport, asJson: boolean): void {
  const sanitized = sanitizeCollabReport(report, activeRuntimeSecrets);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    process.stdout.write(formatCollabSummary(sanitized));
  }
}

function emitV02BReport(report: V02BFourRoleReport, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatV02BFourRoleReportHuman(report));
  }
}

function emitV02CReport(report: Parameters<typeof formatV02CFourRoleReportHuman>[0], asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatV02CFourRoleReportHuman(report));
  }
}

function formatCollabPlan(plan: CollabPreExecutionPlan, includeDisclosure: boolean): string {
  const lines: string[] = [
    "=== SoloForge V01-C2 Multi-Role Offline Preflight & Call Plan ===",
    `Offline Only:  ${String(plan.offlineOnly)}`,
    `Ready To Ask:  ${String(plan.readyForUserApproval)}`,
    `Indep Policy:  ${plan.requestedIndependencePolicy} (strictOutcome=${plan.independenceProjection.strictCrossModelOutcome}, willBlockUnderCurrentConfig=${String(plan.independenceProjection.willBlockUnderCurrentConfig)})`,
    `Indep Reason:  ${plan.independenceProjection.reason}`,
    `Isolation:     allRolePermissionsValid=${String(plan.isolationChecks.allRolePermissionsValid)} separateConfigDirs=${String(plan.isolationChecks.separateRoleConfigDirsGuaranteed)} globalCliUntouched=${String(plan.isolationChecks.globalUserCliConfigUntouched)}`,
    `Call Bounds:   maxCliLaunches=${String(plan.callPlan.maxTotalCliLaunches)} (designer=${String(plan.callPlan.maxCliLaunchesPerRole.designer)}, developer=${String(plan.callPlan.maxCliLaunchesPerRole.developer)}, reviewer=${String(plan.callPlan.maxCliLaunchesPerRole.reviewer)}) autoRetry=${String(plan.callPlan.autoRetryEnabled)} apiMaxBudgetUsdSum=${plan.callPlan.configuredMaxBudgetUsdSum === null ? "(unset)" : String(plan.callPlan.configuredMaxBudgetUsdSum)} hardCapEnforced=${String(plan.callPlan.hardBudgetCapEnforced)}`,
    `Billing Risk:  ${plan.callPlan.billingRiskNotice}`,
    "",
    "--- Role Preflight Summary ---",
  ];
  for (const roleSummary of [plan.roles.designer, plan.roles.developer, plan.roles.reviewer]) {
    const p = roleSummary.preflight;
    const d = roleSummary.disclosure;
    const authSummary =
      d.connection.authType === "account_session_home_env"
        ? `${d.connection.authType}/${d.connection.sessionHomeEnvVar ?? "(none)"}(present=${String(d.connection.sessionHomePresent)}, valid=${String(d.connection.sessionHomeValid)})`
        : `${d.connection.authType}/${d.connection.credentialEnvVar ?? "(none)"}(present=${String(d.connection.credentialPresent)})`;
    lines.push(
      `[${roleSummary.role.toUpperCase()}] status=${p.status} tool=${d.tool.kind} cliVersion=${p.cliVersion ?? "unknown"} executable=${p.executablePath ?? "(not found)"} conn=${d.connection.name}(${d.connection.provider}) endpoint=${d.connection.endpointDisplay ?? "(default)"} auth=${authSummary} billing=${d.connection.billingMode} model=${d.model.requestedModel}(strict=${String(d.model.strictModelVerification)}) isolation=${p.isolationAssessment.effectiveMode} cliFlags=[${p.isolationAssessment.cliPermissionRestrictions.enforcedFlags.join(", ")}]`,
    );
    for (const issue of p.issues) {
      lines.push(
        `  Issue [${issue.severity}/${issue.code}]: ${redactText(issue.message, activeRuntimeSecrets)}`,
      );
    }
  }
  lines.push("");
  lines.push("--- Stop Conditions ---");
  for (const cond of plan.callPlan.stopConditions) {
    lines.push(`- ${cond}`);
  }
  if (plan.blockers.length > 0) {
    lines.push("");
    lines.push("--- Blockers ---");
    for (const blocker of plan.blockers) {
      lines.push(`- ${redactText(blocker, activeRuntimeSecrets)}`);
    }
  }
  if (includeDisclosure) {
    lines.push("");
    lines.push("--- Fixture Payload (Fictional Data To Be Sent) ---");
    lines.push(`Allowed Paths: [${plan.fixturePayload.allowedPaths.join(", ")}]`);
    for (const file of plan.fixturePayload.files) {
      lines.push(`--- ${file.path} ---`);
      lines.push(file.content.trimEnd());
    }
  }
  return `${lines.join("\n")}\n`;
}

async function resolveEffectiveCliProfile(
  configPath: string,
  flags: ParsedFlags,
): Promise<ExecutionProfile> {
  const loaded = await loadExecutionProfileFromFile(configPath);
  const effective = applyExecutionProfileOverrides(loaded, {
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  });
  activeRuntimeSecrets = collectRuntimeSensitiveValues(effective.connection, process.env);
  return effective;
}

async function resolveEffectiveCollabProfiles(
  designerConfigPath: string,
  developerConfigPath: string,
  reviewerConfigPath: string,
  flags: ParsedFlags,
): Promise<{
  readonly designerProfile: ExecutionProfile;
  readonly developerProfile: ExecutionProfile;
  readonly reviewerProfile: ExecutionProfile;
}> {
  const overrides = {
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  };
  const designerProfile = applyExecutionProfileOverrides(
    await loadExecutionProfileFromFile(designerConfigPath),
    overrides,
  );
  const developerProfile = applyExecutionProfileOverrides(
    await loadExecutionProfileFromFile(developerConfigPath),
    overrides,
  );
  const reviewerProfile = applyExecutionProfileOverrides(
    await loadExecutionProfileFromFile(reviewerConfigPath),
    overrides,
  );
  activeRuntimeSecrets = [
    ...collectRuntimeSensitiveValues(designerProfile.connection, process.env),
    ...collectRuntimeSensitiveValues(developerProfile.connection, process.env),
    ...collectRuntimeSensitiveValues(reviewerProfile.connection, process.env),
  ];
  return { designerProfile, developerProfile, reviewerProfile };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return;
  }

  if (command === "workbench") {
    const parsed = parseWorkbenchCliArgs(argv.slice(1));
    if (parsed.help) {
      process.stdout.write(`${WORKBENCH_USAGE}\n`);
      return;
    }
    const handle = await startWorkbenchServer(parsed.serverOptions);
    let closing = false;
    const shutdown = (): void => { if (closing) return; closing = true; void handle.close().then(() => { process.exitCode = 0; }); };
    process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
    return;
  }

  if (command === "task") {
    const rawSub = argv[1];
    if (rawSub === undefined || rawSub === "--help" || rawSub === "-h") {
      process.exitCode = await handleTaskCliCommand({
        subcommand: "--help",
        positional: [],
        evidenceBaseDir: getDefaultEvidenceBaseDir(),
        independencePolicy: "strict_cross_model",
        allowRealExecution: false,
        scenario: "fix_valid",
        json: false,
      });
      return;
    }
    const hasExplicitSub = !rawSub.startsWith("-");
    const taskFlags = parseFlags(hasExplicitSub ? argv.slice(2) : argv.slice(1));
    const subcommand = hasExplicitSub ? rawSub : undefined;
    if (taskFlags.testerConfigPath && (taskFlags.configPath || taskFlags.preflight || taskFlags.disclosure ||
        taskFlags.simulateZeroTests || argv.includes("--scenario") ||
        (subcommand !== "run" && subcommand !== "resume")))
      throw new Error("Use preflight-v02-real for disclosure, or task run/resume with four separate profiles.");
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      process.exitCode = await handleTaskCliCommand({
        ...(subcommand !== undefined ? { subcommand } : {}),
        positional: taskFlags.positional,
        ...(taskFlags.stateDbPath !== undefined ? { stateDbPath: taskFlags.stateDbPath } : {}),
        evidenceBaseDir: taskFlags.evidenceBaseDir,
        evidenceBaseDirExplicit: taskFlags.evidenceBaseDirExplicit,
        ...(taskFlags.taskId !== undefined ? { taskId: taskFlags.taskId } : {}),
        ...(taskFlags.workspaceKey !== undefined ? { workspaceKey: taskFlags.workspaceKey } : {}),
        workspaceKeyExplicit: taskFlags.workspaceKeyExplicit,
        ...(taskFlags.workflowMode !== undefined ? { workflowMode: taskFlags.workflowMode } : {}),
        ...(taskFlags.v02cScenario !== undefined ? { v02cScenario: taskFlags.v02cScenario } : {}),
        ...(taskFlags.decisionId !== undefined ? { decisionId: taskFlags.decisionId } : {}),
        ...(taskFlags.decisionOption !== undefined ? { decisionOption: taskFlags.decisionOption } : {}),
        ...(taskFlags.decisionNote !== undefined ? { decisionNote: taskFlags.decisionNote } : {}),
        ...(taskFlags.maxStageMs !== undefined ? { maxStageMs: taskFlags.maxStageMs } : {}),
        ...(taskFlags.maxTaskMs !== undefined ? { maxTaskMs: taskFlags.maxTaskMs } : {}),
        ...(taskFlags.maxReworkRounds !== undefined ? { maxReworkRounds: taskFlags.maxReworkRounds } : {}),
        ...(taskFlags.maxRoleStarts !== undefined ? { maxRoleStarts: taskFlags.maxRoleStarts } : {}),
        ...(taskFlags.maxSafeRetries !== undefined ? { maxSafeRetries: taskFlags.maxSafeRetries } : {}),
        ...(taskFlags.decisionTtlMs !== undefined ? { decisionTtlMs: taskFlags.decisionTtlMs } : {}),
        ...(taskFlags.requirement !== undefined ? { requirement: taskFlags.requirement } : {}),
        ...(taskFlags.guidelines !== undefined ? { guidelines: taskFlags.guidelines } : {}),
        ...(taskFlags.testerConfigPath !== undefined ? { testerConfigPath: taskFlags.testerConfigPath } : {}),
        ...(taskFlags.designerConfigPath !== undefined
          ? { designerConfigPath: taskFlags.designerConfigPath }
          : {}),
        ...(taskFlags.developerConfigPath !== undefined
          ? { developerConfigPath: taskFlags.developerConfigPath }
          : {}),
        ...(taskFlags.reviewerConfigPath !== undefined
          ? { reviewerConfigPath: taskFlags.reviewerConfigPath }
          : {}),
        independencePolicy: taskFlags.independencePolicy,
        independencePolicyExplicit: taskFlags.independencePolicyExplicit,
        acceptCountAndTimeLimits: taskFlags.acceptCountAndTimeLimits,
        allowRealExecution: taskFlags.allowRealExecution,
        scenario: taskFlags.scenario,
        ...(taskFlags.timeoutMs !== undefined ? { timeoutMs: taskFlags.timeoutMs } : {}),
        ...(taskFlags.maxStages !== undefined ? { maxStages: taskFlags.maxStages } : {}),
        ...(taskFlags.afterSeq !== undefined ? { afterSeq: taskFlags.afterSeq } : {}),
        ...(taskFlags.statusFilter !== undefined ? { statusFilter: taskFlags.statusFilter } : {}),
        ...(taskFlags.reason !== undefined ? { reason: taskFlags.reason } : {}),
        ...(taskFlags.repoPath !== undefined ? { repoPath: taskFlags.repoPath } : {}),
        json: taskFlags.json,
        signal: controller.signal,
      });
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  const flags = parseFlags(argv.slice(1));
  if (flags.testerConfigPath && command !== "preflight-v02-real")
    throw new Error("--tester-config is only supported by preflight-v02-real and four-role task run/resume.");

  if (command === "audit-v02-identity") {
    const id = flags.positional[0];
    if (!id || flags.positional.length !== 1 || flags.allowRealExecution)
      throw new Error("Expected a single V02-C ID for read-only identity audit.");
    const audit = await auditV02Identity(id, flags.evidenceBaseDir, flags.stateDbPath);
    if (flags.json) {
      process.stdout.write(JSON.stringify(audit, null, 2) + "\n");
    } else {
      console.log(audit.collabId, audit.policy, audit.executionMode);
      for (const attempt of audit.attempts) {
        console.log(attempt.role, attempt.runId, attempt.status, "verifiedUpstream=" + (attempt.verifiedUpstream ?? "unknown"));
      }
      console.log("strictIdentityPassed=" + String(audit.strictIdentityPassed), audit.blockers.join(", "));
    }
    process.exitCode = audit.strictIdentityPassed ? 0 : 1;
    return;
  }

  if (command === "preflight-v02-real") {
    if (
      flags.designerConfigPath === undefined ||
      flags.testerConfigPath === undefined ||
      flags.developerConfigPath === undefined ||
      flags.reviewerConfigPath === undefined
    ) {
      throw new Error(
        "preflight-v02-real requires --designer-config, --tester-config, --developer-config and --reviewer-config. No model is launched by this command.",
      );
    }
    const controller = new AbortController();
    const onSignal = (): void => controller.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const profiles = await loadV02RealRoleProfiles({
        designer: flags.designerConfigPath,
        tester: flags.testerConfigPath,
        developer: flags.developerConfigPath,
        reviewer: flags.reviewerConfigPath,
      }, flags.timeoutMs !== undefined ? { timeoutMsOverride: flags.timeoutMs } : undefined);
      const plan = await runV02RealPreflightAndDisclosure({
        ...flags,
        profiles,
        independencePolicy: flags.independencePolicy,
        evidenceBaseDir: flags.evidenceBaseDir,
        signal: controller.signal,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      } else {
        process.stdout.write(`=== SoloForge V02 Real Four-Role Offline Preflight & Disclosure ===\nOffline only: ${String(plan.offlineOnly)} | realExecutionPerformed=${String(plan.realExecutionPerformed)} | readyForUserApproval=${String(plan.readyForUserApproval)}\n`);
        for (const role of ["designer", "tester", "developer", "reviewer"] as const) {
          process.stdout.write(formatRealExecutionDisclosure(plan.roles[role].disclosure));
          process.stdout.write(`Preflight:     ${plan.roles[role].preflight.status}\n\n`);
        }
        process.stdout.write(`Independence:  policy=${plan.independenceProjection.developerReviewer.policy} configuredFamiliesDiffer=${String(plan.independenceProjection.developerReviewer.configuredFamiliesDiffer)} runtimeVerificationRequired=true\n`);
        process.stdout.write("Call plan:     " + JSON.stringify(plan.callPlan) + "\n");
        process.stdout.write(`Tester model:  requested=${plan.independenceProjection.tester.configuredModel} family=${plan.independenceProjection.tester.configuredFamily ?? "unknown"} sharesDeveloperFamily=${String(plan.independenceProjection.tester.sharesDeveloperFamily)}\n`);
        if (plan.blockers.length > 0) {
          process.stdout.write(`Blockers:\n${plan.blockers.map((item) => `- ${redactText(item, activeRuntimeSecrets)}`).join("\n")}\n`);
        }
      }
      process.exitCode = plan.readyForUserApproval ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "preflight") {
    if (flags.configPath === undefined) {
      throw new Error("Missing required --config <profile.json> for preflight command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const profile = await resolveEffectiveCliProfile(flags.configPath, flags);
      const result = await runAdapterPreflight(profile, {
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
        evidenceBaseDir: flags.evidenceBaseDir,
        signal: controller.signal,
      });
      if (flags.disclosure) {
        const disclosure = buildRealExecutionDisclosure(profile, result);
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ preflight: result, disclosure }, null, 2)}\n`);
        } else {
          process.stdout.write(formatPreflightSummary(result));
          process.stdout.write(formatRealExecutionDisclosure(disclosure));
        }
      } else if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(formatPreflightSummary(result));
      }
      process.exitCode = result.status === "ready" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "demo" || command === "run") {
    if (command === "run" && flags.configPath === undefined && flags.designReportPath !== undefined) {
      throw new Error("--design-report requires --config <profile.json> for run command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      let report: RunReport;
      if (command === "run" && flags.configPath !== undefined) {
        const profile = await resolveEffectiveCliProfile(flags.configPath, flags);
        report = await runAgentTask({
          profile,
          evidenceBaseDir: flags.evidenceBaseDir,
          ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
          ...(flags.designReportPath !== undefined
            ? { designReportPath: flags.designReportPath }
            : {}),
          ...(profile.tool.kind === "mock" ? { mockScenario: flags.scenario } : {}),
          simulateZeroTests: flags.simulateZeroTests,
          explicitRealExecutionAuthorized: flags.allowRealExecution,
          signal: controller.signal,
        });
      } else {
        report = await runOfflineTask({
          scenario: command === "demo" ? "fix_valid" : flags.scenario,
          evidenceBaseDir: flags.evidenceBaseDir,
          timeoutMs: flags.timeoutMs ?? 15_000,
          ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
          simulateZeroTests: flags.simulateZeroTests,
          signal: controller.signal,
        });
      }

      emitReport(report, flags.json);
      process.exitCode = report.status === "passed" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "design") {
    if (flags.configPath === undefined) {
      throw new Error("Missing required --config <designer.json> for design command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const designerProfile = await resolveEffectiveCliProfile(flags.configPath, flags);
      const report = await runDesignAnalysis({
        designerProfile,
        ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
        ...(flags.guidelines !== undefined ? { projectGuidelines: flags.guidelines } : {}),
        evidenceBaseDir: flags.evidenceBaseDir,
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        explicitRealExecutionAuthorized: flags.allowRealExecution,
        signal: controller.signal,
      });
      emitDesignReport(report, flags.json);
      process.exitCode = report.status === "passed" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "review") {
    if (flags.configPath === undefined) {
      throw new Error("Missing required --config <reviewer.json> for review command.");
    }
    if (flags.developerReportPath === undefined) {
      throw new Error("Missing required --developer-report <runId|path> for review command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const reviewerProfile = await resolveEffectiveCliProfile(flags.configPath, flags);
      const report = await runIndependentReview({
        reviewerProfile,
        developerReportPath: flags.developerReportPath,
        ...(flags.designReportPath !== undefined
          ? { designReportPath: flags.designReportPath }
          : {}),
        independencePolicy: flags.independencePolicy,
        evidenceBaseDir: flags.evidenceBaseDir,
        ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
        explicitRealExecutionAuthorized: flags.allowRealExecution,
        signal: controller.signal,
      });
      emitCrossReviewReport(report, flags.json);
      process.exitCode = report.status === "passed" ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "collab") {
    if (flags.designerConfigPath === undefined) {
      throw new Error("Missing required --designer-config <designer.json> for collab command.");
    }
    if (flags.developerConfigPath === undefined) {
      throw new Error("Missing required --developer-config <developer.json> for collab command.");
    }
    if (flags.reviewerConfigPath === undefined) {
      throw new Error("Missing required --reviewer-config <reviewer.json> for collab command.");
    }
    const controller = new AbortController();
    const onSignal = (): void => {
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const { designerProfile, developerProfile, reviewerProfile } =
        await resolveEffectiveCollabProfiles(
          flags.designerConfigPath,
          flags.developerConfigPath,
          flags.reviewerConfigPath,
          flags,
        );
      if (flags.preflight || flags.disclosure) {
        const plan = await runCollabPreflightAndDisclosure({
          designerProfile,
          developerProfile,
          reviewerProfile,
          independencePolicy: flags.independencePolicy,
          evidenceBaseDir: flags.evidenceBaseDir,
          signal: controller.signal,
        });
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        } else {
          process.stdout.write(formatCollabPlan(plan, flags.disclosure));
        }
        process.exitCode = plan.readyForUserApproval ? 0 : 1;
      } else {
        const report = await runMultiRoleCollab({
          designerProfile,
          developerProfile,
          reviewerProfile,
          ...(flags.requirement !== undefined ? { requirement: flags.requirement } : {}),
          ...(flags.guidelines !== undefined ? { projectGuidelines: flags.guidelines } : {}),
          independencePolicy: flags.independencePolicy,
          evidenceBaseDir: flags.evidenceBaseDir,
          ...(flags.stateDbPath !== undefined ? { stateDbPath: flags.stateDbPath } : {}),
          ...(flags.taskId !== undefined ? { taskId: flags.taskId } : {}),
          ...(flags.workspaceKey !== undefined ? { workspaceKey: flags.workspaceKey } : {}),
          ...(flags.maxStages !== undefined ? { maxStagesToExecute: flags.maxStages } : {}),
          ...(flags.repoPath !== undefined ? { repoPath: flags.repoPath } : {}),
          explicitRealExecutionAuthorized: flags.allowRealExecution,
          signal: controller.signal,
        });
        emitCollabReport(report, flags.json);
        process.exitCode = report.status === "passed" && report.deliveryEligible ? 0 : 1;
      }
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    return;
  }

  if (command === "report") {
    const target = flags.positional[0];
    if (target === undefined) {
      throw new Error(
        "Missing <runId|designId|reviewId|collabId|v02bId|v02cId|path.json> argument for report command.",
      );
    }
    let v02cReadError: unknown = null;
    if (target.trim().startsWith("v02c-") || target.trim().endsWith(".json")) {
      try {
        const v02cReport = await readV02CReport(target, flags.evidenceBaseDir);
        emitV02CReport(v02cReport, flags.json);
        return;
      } catch (err: unknown) {
        v02cReadError = err;
      }
    }
    let v02bReadError: unknown = null;
    try {
      const v02bReport = await readV02BReport(target, flags.evidenceBaseDir);
      emitV02BReport(v02bReport, flags.json);
      return;
    } catch (err: unknown) {
      v02bReadError = err;
    }
    try {
      const report = await readRunReport(target, flags.evidenceBaseDir);
      emitReport(report, flags.json);
      return;
    } catch (runErr: unknown) {
      try {
        const reviewReport = await readCrossReviewReport(target, flags.evidenceBaseDir);
        if (flags.checkFreshness) {
          const reusability = await evaluateCrossReviewFreshness(reviewReport, {
            evidenceBaseDir: flags.evidenceBaseDir,
            ...(flags.developerReportPath !== undefined
              ? { developerReportPath: flags.developerReportPath }
              : {}),
            ...(flags.designReportPath !== undefined
              ? { designReportPath: flags.designReportPath }
              : {}),
          });
          emitCrossReviewReport(reviewReport, flags.json, reusability);
          process.exitCode = reusability.reusable ? 0 : 1;
        } else {
          emitCrossReviewReport(reviewReport, flags.json);
        }
        return;
      } catch {
        try {
          const designReport = await readDesignReport(target, flags.evidenceBaseDir);
          emitDesignReport(designReport, flags.json);
          return;
        } catch {
          try {
            const collabReport = await readCollabReport(target, flags.evidenceBaseDir);
            emitCollabReport(collabReport, flags.json);
            return;
          } catch {
            if (
              v02cReadError !== null ||
              v02bReadError !== null &&
              (target.trim().startsWith("v02b-") ||
                (v02bReadError instanceof Error && v02bReadError.message.includes("V02-B")))
            ) {
              if (v02cReadError !== null) throw v02cReadError;
              throw v02bReadError;
            }
            if (v02cReadError !== null) throw v02cReadError;
            throw runErr;
          }
        }
      }
    }
  }

  if (command === "list") {
    const runIds = await listRunIds(flags.evidenceBaseDir);
    const designIds = await listDesignIds(flags.evidenceBaseDir);
    const reviewIds = await listReviewIds(flags.evidenceBaseDir);
    const collabIds = await listCollabIds(flags.evidenceBaseDir);
    const v02bIds = await listV02BReportIds(flags.evidenceBaseDir);
    const v02cIds = await listV02CReportIds(flags.evidenceBaseDir);
    const allIds = [...runIds, ...designIds, ...reviewIds, ...collabIds, ...v02bIds, ...v02cIds].sort();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(allIds, null, 2)}\n`);
    } else if (allIds.length === 0) {
      process.stdout.write("No runs, designs, reviews, or collabs recorded.\n");
    } else {
      process.stdout.write(`${allIds.join("\n")}\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${redactText(message, activeRuntimeSecrets)}\n`);
  process.exitCode = 1;
});
