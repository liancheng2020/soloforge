import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

function findFlagValue(args: readonly string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return null;
  }
  return args[idx + 1] ?? null;
}

function readStdinSync(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function hangWithPidFile(pidFile: string): void {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    stdio: "ignore",
  });
  writeFileSync(
    pidFile,
    JSON.stringify({ parentPid: process.pid, childPid: child.pid ?? null }),
    "utf8",
  );
  setInterval(() => {}, 1000);
}

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  const hangFile = process.env["FAKE_CODEX_HANG_VERSION_PID_FILE"];
  if (typeof hangFile === "string" && hangFile.length > 0) {
    hangWithPidFile(hangFile);
  } else {
    const version = process.env["FAKE_CODEX_VERSION"] ?? "0.179.0";
    process.stdout.write(`codex-cli ${version}\n`);
    process.exit(0);
  }
} else if (argv.includes("exec") && argv.includes("--help")) {
  const hangFile = process.env["FAKE_CODEX_HANG_EXEC_HELP_PID_FILE"];
  if (typeof hangFile === "string" && hangFile.length > 0) {
    hangWithPidFile(hangFile);
  } else {
    const omit = new Set(
      (process.env["FAKE_CODEX_OMIT_EXEC_HELP_FLAGS"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );
    const lines = [
      "Run Codex non-interactively",
      "Usage: codex exec [OPTIONS] [PROMPT]",
      "Options:",
      "  -m, --model <MODEL>",
      "  -s, --sandbox <SANDBOX_MODE>",
      "  -C, --cd <DIR>",
      "      --json",
      "      --output-schema <FILE>",
      "  -o, --output-last-message <FILE>",
      "      --color <COLOR>",
      "      --ephemeral",
      "      --ignore-user-config",
      "      --ignore-rules",
      "      --skip-git-repo-check",
      "      --no-subagents",
      "      --strict-config",
    ].filter((line) => ![...omit].some((flag) => line.includes(flag)));
    process.stdout.write(`${lines.join("\n")}\n`);
    process.exit(0);
  }
} else if (argv.includes("login") && argv.includes("status")) {
  const stageFile = process.env["FAKE_CODEX_LOGIN_STATUS_STAGE_FILE"];
  if (typeof stageFile === "string" && stageFile.length > 0 && !existsSync(stageFile)) {
    writeFileSync(stageFile, "preflight_ok\n", "utf8");
    process.stdout.write("Logged in using ChatGPT\n");
    process.exit(0);
  }
  const hangFile = process.env["FAKE_CODEX_HANG_LOGIN_STATUS_PID_FILE"];
  if (typeof hangFile === "string" && hangFile.length > 0) {
    const preHangStdout = process.env["FAKE_CODEX_LOGIN_STATUS_STDOUT"];
    const preHangStderr = process.env["FAKE_CODEX_LOGIN_STATUS_STDERR"];
    if (typeof preHangStdout === "string" && preHangStdout.length > 0) {
      process.stdout.write(preHangStdout);
    }
    if (typeof preHangStderr === "string" && preHangStderr.length > 0) {
      process.stderr.write(preHangStderr);
    }
    hangWithPidFile(hangFile);
  } else {
    const codexHomeDir = process.env["CODEX_HOME"] ?? null;
    const loginCaptureFile = process.env["FAKE_CODEX_LOGIN_STATUS_CAPTURE_FILE"];
    if (typeof loginCaptureFile === "string" && loginCaptureFile.length > 0) {
      const envKeys = Object.keys(process.env).sort();
      writeFileSync(
        loginCaptureFile,
        JSON.stringify(
          {
            argv,
            home: process.env["HOME"] ?? null,
            codexHome: codexHomeDir,
            xdgConfigHome: process.env["XDG_CONFIG_HOME"] ?? null,
            envKeys,
            hasOpenAiApiKey:
              typeof process.env["OPENAI_API_KEY"] === "string" &&
              process.env["OPENAI_API_KEY"].length > 0,
            hasCodexApiKey:
              typeof process.env["CODEX_API_KEY"] === "string" &&
              process.env["CODEX_API_KEY"].length > 0,
            hasCodexAccessToken:
              typeof process.env["CODEX_ACCESS_TOKEN"] === "string" &&
              process.env["CODEX_ACCESS_TOKEN"].length > 0,
            hasDeepSeekApiKey:
              typeof process.env["DEEPSEEK_API_KEY"] === "string" &&
              process.env["DEEPSEEK_API_KEY"].length > 0,
          },
          null,
          2,
        ),
        "utf8",
      );
    }
    const customStdout = process.env["FAKE_CODEX_LOGIN_STATUS_STDOUT"];
    const customStderr = process.env["FAKE_CODEX_LOGIN_STATUS_STDERR"];
    const customExitRaw = process.env["FAKE_CODEX_LOGIN_STATUS_EXIT"];
    const padBytesRaw = process.env["FAKE_CODEX_LOGIN_STATUS_PAD_BYTES"];
    const tailText = process.env["FAKE_CODEX_LOGIN_STATUS_TAIL"];
    const exitZeroOnSigterm =
      process.env["FAKE_CODEX_LOGIN_STATUS_EXIT_ZERO_ON_SIGTERM"] === "1";
    if (
      customStdout !== undefined ||
      customStderr !== undefined ||
      customExitRaw !== undefined ||
      padBytesRaw !== undefined ||
      exitZeroOnSigterm
    ) {
      if (typeof customStdout === "string" && customStdout.length > 0) {
        process.stdout.write(customStdout);
      }
      const padBytes = padBytesRaw !== undefined ? Number.parseInt(padBytesRaw, 10) : 0;
      if (Number.isFinite(padBytes) && padBytes > 0) {
        process.stdout.write(`${" ".repeat(padBytes)}\n`);
      }
      if (typeof tailText === "string" && tailText.length > 0) {
        process.stdout.write(tailText);
      }
      if (typeof customStderr === "string" && customStderr.length > 0) {
        process.stderr.write(customStderr);
      }
      if (exitZeroOnSigterm) {
        process.on("SIGTERM", () => {
          process.exit(0);
        });
        setInterval(() => {}, 1000);
      } else {
        const parsedExit = customExitRaw !== undefined ? Number.parseInt(customExitRaw, 10) : 0;
        process.exitCode = Number.isFinite(parsedExit) ? parsedExit : 0;
      }
    } else {
      const forced = process.env["FAKE_CODEX_LOGIN_STATUS"];
      let hasAuthMarker = false;
      if (codexHomeDir !== null) {
        try {
          const entries = readdirSync(codexHomeDir);
          hasAuthMarker = entries.includes("auth.json") || entries.includes(".fake-logged-in");
        } catch {
          hasAuthMarker = false;
        }
      }
      const loggedIn = forced === "logged_in" || (forced !== "not_logged_in" && hasAuthMarker);
      if (loggedIn) {
        process.stdout.write("Logged in using ChatGPT\n");
        process.exit(0);
      } else {
        process.stdout.write("Not logged in\n");
        process.exit(1);
      }
    }
  }
} else if (argv.includes("--help")) {
  const hangFile = process.env["FAKE_CODEX_HANG_HELP_PID_FILE"];
  if (typeof hangFile === "string" && hangFile.length > 0) {
    hangWithPidFile(hangFile);
  } else {
    const omit = new Set(
      (process.env["FAKE_CODEX_OMIT_HELP_FLAGS"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );
    const lines = [
      "Codex CLI",
      "Usage: codex [OPTIONS] <COMMAND>",
      "Commands:",
      "  exec    Run Codex non-interactively",
      "  login   Manage login",
      "Options:",
      "  -a, --ask-for-approval <APPROVAL_POLICY>",
      "  -s, --sandbox <SANDBOX_MODE>",
      "      --strict-config",
      "      --no-daemon",
      "  -V, --version",
    ].filter((line) => ![...omit].some((flag) => line.includes(flag)));
    process.stdout.write(`${lines.join("\n")}\n`);
    process.exit(0);
  }
} else {
  const mode = process.env["FAKE_CODEX_MODE"] ?? "approve";
  if (mode === "subscription-limit-curly") {
    process.stderr.write("You’ve hit your usage limit. Please try again at 6:02 AM.\n");
    process.exit(1);
  }
  if (mode === "subscription-limit") {
    process.stderr.write("You have hit your usage limit. Please try again at 1:01 AM.\n");
    process.exit(1);
  }
  const stdinPrompt = argv.includes("-") ? readStdinSync() : "";
  const requestedModel = findFlagValue(argv, "--model") ?? "gpt-5.3-codex";
  const schemaPath = findFlagValue(argv, "--output-schema");
  const lastMessagePath = findFlagValue(argv, "--output-last-message");

  let outputSchemaValid = false;
  if (schemaPath !== null) {
    try {
      const parsedSchema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
      outputSchemaValid = parsedSchema["type"] === "object" && Array.isArray(parsedSchema["required"]);
    } catch {
      outputSchemaValid = false;
    }
  }

  const captureFile = process.env["FAKE_CODEX_CAPTURE_FILE"];
  const codexHomeDir = process.env["CODEX_HOME"] ?? null;
  let codexHomeEntries: string[] = [];
  if (codexHomeDir !== null) {
    try {
      codexHomeEntries = readdirSync(codexHomeDir).sort();
    } catch {
      codexHomeEntries = [];
    }
    const markerName = process.env["FAKE_CODEX_WRITE_SESSION_MARKER"];
    if (typeof markerName === "string" && markerName.length > 0) {
      writeFileSync(path.join(codexHomeDir, markerName), "role-session-marker\n", "utf8");
    }
  }
  if (typeof captureFile === "string" && captureFile.length > 0) {
    const envKeys = Object.keys(process.env).sort();
    const hasAnthropicLeak = envKeys.some(
      (k) =>
        k.startsWith("ANTHROPIC_") ||
        k.startsWith("CLAUDE_") ||
        k === "GEMINI_API_KEY" ||
        k === "SOLOFORGE_DEV_SECRET",
    );
    const hasCrossRoleCodexEnvLeak = envKeys.some(
      (k) => k === "SOLOFORGE_CODEX_DESIGNER_KEY" || k === "SOLOFORGE_CODEX_REVIEW_KEY",
    );
    let configToml: string | null = null;
    if (codexHomeDir !== null) {
      try {
        configToml = readFileSync(path.join(codexHomeDir, "config.toml"), "utf8");
      } catch {
        configToml = null;
      }
    }
    writeFileSync(
      captureFile,
      JSON.stringify(
        {
          argv,
          cwd: process.cwd(),
          stdinPrompt,
          envKeys,
          home: process.env["HOME"] ?? null,
          codexHome: codexHomeDir,
          codexHomeEntries,
          configToml,
          xdgConfigHome: process.env["XDG_CONFIG_HOME"] ?? null,
          outputSchemaBasename: schemaPath !== null ? path.basename(schemaPath) : null,
          hasStrictConfigFlag: argv.includes("--strict-config"),
          hasIgnoreUserConfigFlag: argv.includes("--ignore-user-config"),
          hasOpenAiApiKey: typeof process.env["OPENAI_API_KEY"] === "string" && process.env["OPENAI_API_KEY"].length > 0,
          hasCodexApiKey: typeof process.env["CODEX_API_KEY"] === "string" && process.env["CODEX_API_KEY"].length > 0,
          openAiApiKeyTag:
            typeof process.env["OPENAI_API_KEY"] === "string"
              ? process.env["OPENAI_API_KEY"].slice(0, 18)
              : null,
          hasDeepSeekApiKey:
            typeof process.env["DEEPSEEK_API_KEY"] === "string" &&
            process.env["DEEPSEEK_API_KEY"].length > 0,
          deepSeekApiKeyTag:
            typeof process.env["DEEPSEEK_API_KEY"] === "string"
              ? process.env["DEEPSEEK_API_KEY"].slice(0, 18)
              : null,
          hasCodexAccessToken: typeof process.env["CODEX_ACCESS_TOKEN"] === "string" && process.env["CODEX_ACCESS_TOKEN"].length > 0,
          hasOpenAiBaseUrl: typeof process.env["OPENAI_BASE_URL"] === "string" && process.env["OPENAI_BASE_URL"].length > 0,
          hasAnthropicLeak,
          hasCrossRoleCodexEnvLeak,
          outputSchemaValid,
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  if (mode === "hang_with_child") {
    const pidFile = process.env["FAKE_CODEX_CHILD_PID_FILE"];
    if (typeof pidFile === "string" && pidFile.length > 0) {
      hangWithPidFile(pidFile);
    } else {
      setInterval(() => {}, 1000);
    }
  } else if (mode === "corrupted_jsonl") {
    process.stdout.write("not-valid-jsonl-output {{{\n");
    process.exit(0);
  } else if (mode === "non_zero_exit") {
    process.stderr.write("Simulated Codex CLI fatal error\n");
    process.exit(2);
  } else if (mode === "reconnect_recover_8ac") {
    // Sanitized JSONL stream modeled on real Codex CLI 0.179.0 WebSocket reconnect -> HTTPS fallback recovery.
    const designPayload8Ac = JSON.stringify({
      status: "ready",
      requirementSummary:
        "Fix removeEmptyTags(tags) to remove empty and whitespace-only strings while preserving original values, order, duplicates, and existing TypeError validation.",
      technicalPlan:
        "Update src/tags.mjs to filter with tags.filter(tag => tag.trim().length > 0) while preserving input validation, non-mutation, and original string values.",
      modificationScope: ["src/tags.mjs"],
      nonGoals: [
        "Modifying TASK.md, package.json, or other files outside src/tags.mjs.",
        "Adding external dependencies or deduplicating non-empty tags.",
      ],
      risks: ["Trimming returned values would alter non-empty tags with surrounding whitespace."],
      openQuestions: [],
      acceptanceCriteria: [
        { id: "AC-1", description: "removeEmptyTags(['A', '', 'B', 'A']) returns ['A', 'B', 'A'].", verificationMethod: "Automated Node.js deep equality assertion." },
        { id: "AC-2", description: "removeEmptyTags(['A', '   ', '\\t', '\\n', 'B']) returns ['A', 'B'].", verificationMethod: "Automated Node.js deep equality assertion." },
        { id: "AC-3", description: "removeEmptyTags([]) returns [].", verificationMethod: "Automated Node.js deep equality assertion." },
        { id: "AC-4", description: "removeEmptyTags(['', '   ']) returns [].", verificationMethod: "Automated Node.js deep equality assertion." },
        { id: "AC-5", description: "removeEmptyTags([' A ', '', ' B ']) returns [' A ', ' B '].", verificationMethod: "Automated Node.js deep equality assertion." },
        { id: "AC-6", description: "Non-array inputs throw TypeError with message 'tags must be an array'.", verificationMethod: "Automated Node.js exception assertions." },
        { id: "AC-7", description: "Input array is not mutated and a new array is returned deterministically.", verificationMethod: "Automated Node.js frozen-array and identity assertions." },
        { id: "AC-8", description: "Only src/tags.mjs is modified with no external dependencies introduced.", verificationMethod: "Inspect diff and changed file list." },
      ],
    });
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-reconnect-thread" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))" },
      { type: "error", message: "Reconnecting... 3/5 (stream disconnected before completion: Connection reset by peer (os error 54))" },
      { type: "error", message: "Reconnecting... 4/5 (stream disconnected before completion: Connection reset by peer (os error 54))" },
      { type: "error", message: "Reconnecting... 5/5 (stream disconnected before completion: Connection reset by peer (os error 54))" },
      {
        type: "item.completed",
        item: {
          id: "item_0",
          type: "error",
          message: "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: Connection reset by peer (os error 54)",
          severity: "warning",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "agent_message",
          text: "Inspecting baseline fixture files to verify scope.",
          phase: "commentary",
        },
      },
      { type: "item.started", item: { id: "item_2", type: "tool_call", tool: "exec" } },
      { type: "item.completed", item: { id: "item_2", type: "tool_call", tool: "exec" } },
      {
        type: "item.completed",
        item: {
          id: "item_4",
          type: "agent_message",
          text: designPayload8Ac,
          phase: "final_answer",
        },
      },
      {
        type: "turn.completed",
        // Intentionally omits `model` to mirror real Codex CLI 0.179.0 JSONL output.
        usage: {
          input_tokens: 22485,
          cached_input_tokens: 11078,
          cache_write_input_tokens: 0,
          output_tokens: 672,
          reasoning_output_tokens: 0,
        },
      },
    ];
    if (lastMessagePath !== null) {
      writeFileSync(lastMessagePath, designPayload8Ac, "utf8");
    }
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (mode === "reconnect_then_turn_failed") {
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-fail-thread" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))" },
      { type: "turn.failed", error: { message: "stream disconnected before completion after max retries" } },
    ];
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (mode === "reconnect_incomplete_stream") {
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-incomplete-thread" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))" },
      {
        type: "item.completed",
        item: {
          id: "item_0",
          type: "error",
          message: "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: Connection reset by peer (os error 54)",
          severity: "warning",
        },
      },
    ];
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (mode === "fatal_error_event_exit_zero") {
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-fatal-err-thread" },
      { type: "turn.started" },
      { type: "error", message: "Upstream account quota exceeded" },
      {
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "{}", phase: "final_answer" },
      },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
    ];
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (mode === "reconnect_empty_output_exit_zero") {
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-empty-thread" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion)" },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 0 } },
    ];
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (mode === "truncated_stream_exit_zero") {
    const padBytes = Number(process.env["FAKE_CODEX_TRUNCATE_PAD_BYTES"] ?? "4096");
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-trunc-thread" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "agent_message",
          text: JSON.stringify({ status: "ready", pad: "x".repeat(Math.max(256, padBytes)) }),
          phase: "final_answer",
        },
      },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 50 } },
    ];
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (mode === "review_approve_8ac") {
    const reviewPayload8Ac = JSON.stringify({
      verdict: "approve",
      summary: "Independent read-only review verified src/tags.mjs against all 8 frozen acceptance criteria.",
      findings: [],
      unverifiedItems: ["Host OS kernel sandboxing is not independently enforced in V01-C1."],
      checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4", "AC-5", "AC-6", "AC-7", "AC-8"],
      criteriaResults: [
        { criterionId: "AC-1", status: "pass", evidence: "Order and duplicates preserved." },
        { criterionId: "AC-2", status: "pass", evidence: "Whitespace-only strings filtered." },
        { criterionId: "AC-3", status: "pass", evidence: "Empty array returns []." },
        { criterionId: "AC-4", status: "pass", evidence: "All-empty array returns []." },
        { criterionId: "AC-5", status: "pass", evidence: "Surrounding whitespace on non-empty tags preserved." },
        { criterionId: "AC-6", status: "pass", evidence: "Non-array throws TypeError." },
        { criterionId: "AC-7", status: "pass", evidence: "Input array not mutated; returns new array." },
        { criterionId: "AC-8", status: "pass", evidence: "Only src/tags.mjs modified." },
      ],
    });
    const streamEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-review-8ac-thread" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: reviewPayload8Ac, phase: "final_answer" },
      },
      {
        type: "turn.completed",
        usage: {
          input_tokens: 240,
          cached_input_tokens: 40,
          cache_write_input_tokens: 0,
          output_tokens: 95,
        },
        total_cost_usd: 0.0025,
      },
    ];
    if (lastMessagePath !== null) {
      writeFileSync(lastMessagePath, reviewPayload8Ac, "utf8");
    }
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else if (
    mode === "review_model_metadata_fallback_approve" ||
    mode === "review_model_metadata_fallback_then_api_error_exit_zero" ||
    mode === "review_model_metadata_fallback_incomplete_stream_exit_zero" ||
    mode === "review_model_metadata_fallback_nonzero_exit" ||
    mode === "review_model_metadata_fallback_with_diagnostic_models" ||
    mode === "review_valid_response_model_with_metadata_fallback_and_post_diag"
  ) {
    const fallbackWarningMsg = `Model metadata for \`${requestedModel}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`;
    const criteriaCount = process.env["FAKE_CODEX_CRITERIA_COUNT"] === "9" ? 9 : 4;
    const criteriaIds = Array.from({ length: criteriaCount }, (_, idx) => `AC-${String(idx + 1)}`);
    const reviewPayload = JSON.stringify({
      verdict: "approve",
      summary:
        "Candidate patch removes empty and whitespace-only strings while preserving order, duplicates, exact content, and input validation.",
      findings: [],
      unverifiedItems: [],
      checkedCriteria: criteriaIds,
      criteriaResults: criteriaIds.map((criterionId) => ({
        criterionId,
        status: "pass",
        evidence: `Verified ${criterionId} via read-only inspection and isolated Node assertion check.`,
      })),
    });
    const baseEvents: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-metadata-fallback-thread" },
      {
        type: "item.completed",
        item: {
          id: "item_0",
          type: "error",
          message: fallbackWarningMsg,
          severity: "warning",
        },
      },
      { type: "turn.started" },
      {
        type: "item.started",
        item: {
          id: "item_1",
          type: "command_execution",
          command: "/bin/zsh -lc 'sed -n 1,60p src/tags.mjs'",
          aggregated_output: "",
          exit_code: null,
          status: "in_progress",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "command_execution",
          command: "/bin/zsh -lc 'sed -n 1,60p src/tags.mjs'",
          aggregated_output: "export function removeEmptyTags(tags) { ... }\n",
          exit_code: 0,
          status: "completed",
        },
      },
    ];
    // Deliberately omit any returned `model` field to mirror real Codex CLI 0.179.0 `exec --json` output.
    let exitCode = 0;
    if (mode === "review_model_metadata_fallback_with_diagnostic_models") {
      baseEvents.length = 0;
      baseEvents.push(
        {
          type: "thread.started",
          thread_id: "fake-codex-diag-model-isolation",
          model: requestedModel,
          upstream_attestation: { verified_upstream_model: requestedModel, request_id: "req-init-untrusted" },
        },
        {
          type: "item.completed",
          model: requestedModel,
          response_model: requestedModel,
          upstream_attestation: { verified_upstream_model: requestedModel, request_id: "req-meta-untrusted" },
          item: {
            id: "item_0",
            type: "error",
            message: fallbackWarningMsg,
            severity: "warning",
            model: requestedModel,
            response_model: requestedModel,
          },
        },
        { type: "turn.started", model: requestedModel },
        {
          type: "error",
          message: "Reconnecting... 1/5 (stream disconnected before completion: Connection reset by peer (os error 54))",
          model: requestedModel,
          usage: { input_tokens: 999, output_tokens: 999 },
        },
        {
          type: "item.completed",
          model: requestedModel,
          item: {
            id: "item_1",
            type: "command_execution",
            command: "/bin/zsh -lc 'sed -n 1,60p src/tags.mjs'",
            aggregated_output: "export function removeEmptyTags(tags) { ... }\n",
            exit_code: 0,
            status: "completed",
            model: requestedModel,
          },
        },
        {
          type: "item.completed",
          item: {
            id: "item_sub",
            type: "sub_agent_activity",
            model: "gpt-5.3-codex",
          },
        },
        {
          type: "item.completed",
          item: {
            id: "item_commentary",
            type: "agent_message",
            text: "Inspecting candidate file...",
            phase: "commentary",
            model: requestedModel,
          },
        },
        {
          type: "item.completed",
          model: requestedModel,
          item: { id: "item_2", type: "agent_message", text: reviewPayload, phase: "final_answer" },
        },
        {
          type: "turn.completed",
          usage: {
            input_tokens: 28688,
            cached_input_tokens: 19456,
            cache_write_input_tokens: 0,
            output_tokens: 2612,
            reasoning_output_tokens: 841,
          },
        },
      );
    } else if (mode === "review_valid_response_model_with_metadata_fallback_and_post_diag") {
      const validReturnedModel = process.env["FAKE_CODEX_RETURNED_MODEL"] ?? "gpt-5.3-codex";
      baseEvents.length = 0;
      baseEvents.push(
        { type: "thread.started", thread_id: "fake-codex-valid-resp-preserve", model: "init-config-model" },
        {
          type: "item.completed",
          model: "outer-metadata-fallback-model",
          upstream_attestation: { verified_upstream_model: "fake-before", request_id: "req-before" },
          item: {
            id: "item_0",
            type: "error",
            message: fallbackWarningMsg,
            severity: "warning",
            model: "inner-metadata-fallback-model",
            response_model: "inner-metadata-fallback-model",
          },
        },
        { type: "turn.started", model: "turn-start-model" },
        {
          type: "item.completed",
          item: { id: "item_2", type: "agent_message", text: reviewPayload, phase: "final_answer" },
        },
        {
          type: "turn.completed",
          response_model: validReturnedModel,
          usage: {
            input_tokens: 28688,
            cached_input_tokens: 19456,
            cache_write_input_tokens: 0,
            output_tokens: 2612,
            reasoning_output_tokens: 841,
          },
        },
        {
          type: "diagnostic",
          model: "post-diag-spoof-model",
          response_model: "post-diag-spoof-model",
          upstream_attestation: { verified_upstream_model: "fake-after", request_id: "req-after" },
        },
        {
          type: "item.completed",
          item: { id: "item_sub_late", type: "sub_agent_activity", model: "post-subagent-spoof-model" },
        },
      );
    } else if (mode === "review_model_metadata_fallback_then_api_error_exit_zero") {
      baseEvents.push(
        { type: "error", message: "401 Unauthorized: invalid_api_key" },
        {
          type: "item.completed",
          item: { id: "item_2", type: "agent_message", text: reviewPayload, phase: "final_answer" },
        },
        {
          type: "turn.completed",
          usage: {
            input_tokens: 28688,
            cached_input_tokens: 19456,
            cache_write_input_tokens: 0,
            output_tokens: 2612,
            reasoning_output_tokens: 841,
          },
        },
      );
    } else if (mode === "review_model_metadata_fallback_incomplete_stream_exit_zero") {
      baseEvents.push({
        type: "item.completed",
        item: { id: "item_2", type: "agent_message", text: reviewPayload, phase: "final_answer" },
      });
    } else if (mode === "review_model_metadata_fallback_nonzero_exit") {
      const leakedSecret = process.env["DEEPSEEK_API_KEY"] ?? process.env["OPENAI_API_KEY"] ?? "";
      process.stderr.write(
        `Upstream connection terminated unexpectedly (auth=${leakedSecret})\n`,
      );
      baseEvents.push(
        {
          type: "item.completed",
          item: { id: "item_2", type: "agent_message", text: reviewPayload, phase: "final_answer" },
        },
        {
          type: "turn.completed",
          usage: {
            input_tokens: 28688,
            cached_input_tokens: 19456,
            cache_write_input_tokens: 0,
            output_tokens: 2612,
            reasoning_output_tokens: 841,
          },
        },
      );
      exitCode = 1;
    } else {
      baseEvents.push(
        {
          type: "item.completed",
          item: { id: "item_2", type: "agent_message", text: reviewPayload, phase: "final_answer" },
        },
        {
          type: "turn.completed",
          usage: {
            input_tokens: 28688,
            cached_input_tokens: 19456,
            cache_write_input_tokens: 0,
            output_tokens: 2612,
            reasoning_output_tokens: 841,
          },
        },
      );
    }
    if (lastMessagePath !== null) {
      writeFileSync(lastMessagePath, reviewPayload, "utf8");
    }
    for (const ev of baseEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(exitCode);
  } else if (
    mode === "turn2_empty_after_turn1_answer" ||
    mode === "commentary_only_exit_zero" ||
    mode === "post_completion_answer_exit_zero" ||
    mode === "turn2_unclosed_after_turn1_answer" ||
    mode === "fallback_terminal_error_exit_zero" ||
    mode === "reconnect_mixed_business_error_exit_zero" ||
    mode === "multi_turn_missing_usage_exit_zero"
  ) {
    const validDesignPayload = JSON.stringify({
      status: "ready",
      requirementSummary: "Filter empty and whitespace-only string tags in removeEmptyTags(tags).",
      technicalPlan: "Update src/tags.mjs filter predicate without mutating input array.",
      modificationScope: ["src/tags.mjs"],
      nonGoals: ["Do not touch files outside src/tags.mjs."],
      risks: ["Low risk."],
      openQuestions: [],
      acceptanceCriteria: [
        { id: "AC-1", description: "Filters empty and whitespace-only tags.", verificationMethod: "Unit test" },
        { id: "AC-2", description: "Preserves non-empty values and order.", verificationMethod: "Unit test" },
      ],
    });
    let streamEvents: Record<string, unknown>[];
    if (mode === "turn2_empty_after_turn1_answer") {
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-turn2-empty" },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Re-checking files...", phase: "commentary" } },
        { type: "turn.completed", usage: { input_tokens: 80, output_tokens: 20 } },
      ];
    } else if (mode === "commentary_only_exit_zero") {
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-commentary-only" },
        { type: "turn.started" },
        // Even if commentary contains valid-looking JSON, explicit phase="commentary" MUST NOT be accepted.
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: validDesignPayload, phase: "commentary" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } },
      ];
    } else if (mode === "post_completion_answer_exit_zero") {
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-post-completion" },
        { type: "turn.started" },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
      ];
    } else if (mode === "turn2_unclosed_after_turn1_answer") {
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-turn2-unclosed" },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_2", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
      ];
    } else if (mode === "fallback_terminal_error_exit_zero") {
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-fallback-terminal" },
        { type: "turn.started" },
        {
          type: "item.completed",
          item: {
            id: "item_0",
            type: "error",
            message: "Falling back from WebSockets to HTTPS transport failed: 401 Unauthorized",
            severity: "warning",
          },
        },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } },
      ];
    } else if (mode === "reconnect_mixed_business_error_exit_zero") {
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-mixed-business-error" },
        { type: "turn.started" },
        {
          type: "error",
          message:
            "Reconnecting... 2/5 (stream disconnected before completion: context_length_exceeded)",
        },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } },
      ];
    } else {
      // multi_turn_missing_usage_exit_zero: Turn 1 has usage, Turn 2 completes with valid answer but NO usage.
      streamEvents = [
        { type: "thread.started", thread_id: "fake-codex-multiturn-missing-usage" },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Drafting plan...", phase: "commentary" } },
        {
          type: "turn.completed",
          usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 100 },
        },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_2", type: "agent_message", text: validDesignPayload, phase: "final_answer" } },
        { type: "turn.completed" },
      ];
    }
    if (lastMessagePath !== null) {
      // Intentionally write validDesignPayload to --output-last-message to prove stale/commentary/late
      // fallback files NEVER bypass turn-bound JSONL final-answer validation.
      writeFileSync(lastMessagePath, validDesignPayload, "utf8");
    }
    for (const ev of streamEvents) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  } else {
    if (mode === "modify_workspace" || mode === "design_modify_workspace") {
      writeFileSync(
        path.join(process.cwd(), "src", "tags.mjs"),
        "export function removeEmptyTags() { return ['tampered-by-readonly-role']; }\n",
        "utf8",
      );
    } else if (mode === "symlink_workspace" || mode === "design_symlink_workspace") {
      symlinkSync("/etc/hosts", path.join(process.cwd(), "readonly-escape-link"));
    }

    const returnedModelEnv = process.env["FAKE_CODEX_RETURNED_MODEL"];
    const returnedModel =
      returnedModelEnv === "__OMIT__"
        ? null
        : typeof returnedModelEnv === "string" && returnedModelEnv.length > 0
          ? returnedModelEnv
          : requestedModel;
    const upstreamModel = process.env["FAKE_CODEX_UPSTREAM_MODEL"];
    const requestId = process.env["FAKE_CODEX_REQUEST_ID"] ?? "req-fake-codex-1";
    const costUsdRaw = process.env["FAKE_CODEX_COST_USD"];
    const totalCostUsd = costUsdRaw !== undefined && costUsdRaw.length > 0 ? Number(costUsdRaw) : 0.0025;

    let agentText: string;
    if (mode === "empty_text") {
      agentText = "   ";
    } else if (mode === "plain_text_approve") {
      agentText = "Looks good to me! Tests passed, approved.";
    } else if (mode === "malformed_review_json") {
      agentText = JSON.stringify({ verdict: "approve", summary: "missing criteria", findings: [], unverifiedItems: [], checkedCriteria: [] });
    } else if (
      mode === "design_ready" ||
      mode === "design_ready_null_verification_method" ||
      mode === "design_modify_workspace" ||
      mode === "design_symlink_workspace"
    ) {
      const extraNote = process.env["FAKE_CODEX_DESIGN_EXTRA_NOTE"];
      if (typeof extraNote === "string" && extraNote.length > 0) {
        process.stderr.write(`DESIGNER_INTERNAL_CHAT: ${extraNote}\n`);
      }
      const nullMethod = mode === "design_ready_null_verification_method";
      agentText = JSON.stringify({
        status: "ready",
        requirementSummary:
          "Filter empty and whitespace-only string tags in removeEmptyTags(tags) while preserving original non-empty values, duplicates, ordering, and TypeError validation.",
        technicalPlan:
          "Inspect src/tags.mjs and filter with typeof item === 'string' && item.trim().length > 0 after Array.isArray guard.",
        modificationScope: ["src/tags.mjs"],
        nonGoals: [
          "Do not deduplicate tags or trim non-empty tag values.",
          "Do not touch files outside src/tags.mjs.",
        ],
        risks: ["Trimming kept strings would violate value preservation."],
        openQuestions: [],
        acceptanceCriteria: [
          {
            id: "AC-1",
            description:
              "removeEmptyTags(tags) returns only non-empty, non-whitespace-only string tags.",
            verificationMethod: nullMethod ? null : "Independent assertions",
          },
          {
            id: "AC-2",
            description:
              "Non-empty tags preserve their original string values, duplicates, and order.",
            verificationMethod: nullMethod ? null : "Independent assertions",
          },
          {
            id: "AC-3",
            description: "Passing a non-array value throws a TypeError.",
            verificationMethod: nullMethod ? null : "Independent assertions",
          },
          {
            id: "AC-4",
            description: "Only src/tags.mjs is modified with zero unauthorized files or symlinks.",
            verificationMethod: nullMethod ? null : "Workspace diff scan",
          },
        ],
      });
    } else if (mode === "design_needs_clarification") {
      agentText = JSON.stringify({
        status: "needs_clarification",
        requirementSummary:
          "Requested tag filtering has ambiguous handling for surrounding whitespace and non-string entries.",
        technicalPlan:
          "Pending user confirmation before freezing behavior for whitespace trimming and deduplication.",
        modificationScope: ["src/tags.mjs"],
        nonGoals: ["Do not guess ambiguous product semantics on behalf of the user."],
        risks: ["Implementing unconfirmed trimming or deduplication could break downstream callers."],
        openQuestions: [
          "Should surrounding whitespace in non-empty tags like ' alpha ' be preserved or trimmed?",
          "Should duplicate non-empty tags be preserved or deduplicated?",
        ],
        acceptanceCriteria: [],
      });
    } else if (mode === "design_missing_criteria") {
      agentText = JSON.stringify({
        status: "ready",
        requirementSummary: "Filter empty tags in src/tags.mjs.",
        technicalPlan: "Update src/tags.mjs filter predicate.",
        modificationScope: ["src/tags.mjs"],
        nonGoals: ["No API signature change."],
        risks: ["Low risk."],
        openQuestions: [],
        acceptanceCriteria: [],
      });
    } else if (mode === "design_ready_with_open_questions") {
      agentText = JSON.stringify({
        status: "ready",
        requirementSummary: "Filter empty tags in src/tags.mjs while pending ambiguity resolution.",
        technicalPlan: "Update src/tags.mjs filter predicate once whitespace handling is confirmed.",
        modificationScope: ["src/tags.mjs"],
        nonGoals: ["No API signature change."],
        risks: ["Unconfirmed trimming semantics."],
        openQuestions: [
          "Should surrounding whitespace in non-empty tags be preserved or trimmed?",
        ],
        acceptanceCriteria: [
          {
            id: "AC-1",
            description: "removeEmptyTags filters empty tags.",
            verificationMethod: "Independent assertions",
          },
        ],
      });
    } else if (mode === "design_invalid_criterion_id") {
      agentText = JSON.stringify({
        status: "ready",
        requirementSummary: "Filter empty tags in src/tags.mjs.",
        technicalPlan: "Update src/tags.mjs filter predicate.",
        modificationScope: ["src/tags.mjs"],
        nonGoals: ["No API signature change."],
        risks: ["Low risk."],
        openQuestions: [],
        acceptanceCriteria: [
          {
            id: "criterion-one",
            description: "Invalid unnumbered ID format.",
          },
        ],
      });
    } else if (mode === "approve_with_criteria_results") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Verified all numbered acceptance criteria (AC-1..AC-4) against diff and tests.",
        findings: [],
        unverifiedItems: ["Host OS kernel sandboxing is not independently enforced in V01-C1."],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Candidate assertions 4/4 passed." },
          { criterionId: "AC-2", status: "pass", evidence: "Preserves original whitespace and duplicates." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained in src/tags.mjs." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "approve_with_failed_criterion") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Inconsistent approve while AC-2 failed.",
        findings: [],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-2", status: "fail", evidence: "Original tag order altered." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "approve_unverified_criterion") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Inconsistent approve while AC-3 is unverified.",
        findings: [],
        unverifiedItems: ["AC-3 not checked."],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-2", status: "pass", evidence: "Original values preserved." },
          { criterionId: "AC-3", status: "unverified", evidence: "Did not inspect TypeError branch." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "approve_missing_criteria_results") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Approve without criteriaResults field.",
        findings: [],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
      });
    } else if (mode === "approve_partial_criteria") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Only checked AC-1 and AC-2, omitted AC-3 and AC-4.",
        findings: [],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-2", status: "pass", evidence: "Original values preserved." },
        ],
      });
    } else if (mode === "approve_duplicate_criteria") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Duplicate AC-1 criterion result.",
        findings: [],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-1", status: "pass", evidence: "Duplicate AC-1 entry." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "approve_unknown_criterion") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Contains unknown AC-99 instead of AC-4.",
        findings: [],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-99"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-2", status: "pass", evidence: "Original values preserved." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-99", status: "pass", evidence: "Invented criterion." },
        ],
      });
    } else if (mode === "approve_empty_evidence") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Blank evidence on AC-2.",
        findings: [],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-2", status: "pass", evidence: "   " },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "request_changes") {
      agentText = JSON.stringify({
        verdict: "request_changes",
        summary: "Candidate patch fails whitespace handling edge case.",
        findings: [
          {
            severity: "high",
            filePath: "src/tags.mjs",
            line: 5,
            description: "Whitespace-only tags are not filtered out.",
            reproductionBasis: "Candidate assertion removeEmptyTags([' ', 'ok']) failed.",
            recommendation: "Use tag.trim().length > 0 when filtering tags.",
          },
        ],
        unverifiedItems: ["Host OS sandbox not enforced."],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "fail", evidence: "Whitespace-only tag was not removed." },
          { criterionId: "AC-2", status: "pass", evidence: "Original values preserved." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "approve_with_critical_finding") {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Approved despite critical issue (inconsistent model output test).",
        findings: [
          {
            severity: "critical",
            filePath: "src/tags.mjs",
            line: 1,
            description: "Critical defect detected in candidate.",
            reproductionBasis: "Inspection of src/tags.mjs diff hunk.",
            recommendation: "Block until fixed.",
          },
        ],
        unverifiedItems: [],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Empty tags filtered." },
          { criterionId: "AC-2", status: "pass", evidence: "Original values preserved." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else if (mode === "secret_in_logs") {
      const cred =
        process.env["OPENAI_API_KEY"] ??
        process.env["DEEPSEEK_API_KEY"] ??
        process.env["CODEX_ACCESS_TOKEN"] ??
        "";
      const baseUrl = process.env["OPENAI_BASE_URL"] ?? "";
      process.stderr.write(`DEBUG leaked cred=${cred} baseUrl=${baseUrl}\n`);
      agentText = JSON.stringify({
        verdict: "approve",
        summary: `Reviewed patch cleanly (debug secret=${cred}, endpoint=${baseUrl}).`,
        findings: [],
        unverifiedItems: [`debug_ref=${cred}`],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: `Verified AC-1 (ref=${cred}).` },
          { criterionId: "AC-2", status: "pass", evidence: "Preserves original values and order." },
          { criterionId: "AC-3", status: "pass", evidence: "TypeError guard retained." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs modified." },
        ],
      });
    } else {
      agentText = JSON.stringify({
        verdict: "approve",
        summary: "Independent read-only review verified src/tags.mjs diff against all acceptance criteria.",
        findings: [],
        unverifiedItems: ["Host OS kernel sandboxing is not independently enforced in V01-C1."],
        checkedCriteria: ["AC-1", "AC-2", "AC-3", "AC-4"],
        criteriaResults: [
          { criterionId: "AC-1", status: "pass", evidence: "Candidate assertions verified empty and whitespace-only tags are filtered." },
          { criterionId: "AC-2", status: "pass", evidence: "Original non-empty tag values, duplicates, and order are preserved." },
          { criterionId: "AC-3", status: "pass", evidence: "Non-array input throws TypeError in src/tags.mjs." },
          { criterionId: "AC-4", status: "pass", evidence: "Only src/tags.mjs was modified with zero unauthorized paths or symlinks." },
        ],
      });
    }

    agentText = process.env["FAKE_V02_JSON"] ?? agentText;
    const events: Record<string, unknown>[] = [
      { type: "thread.started", thread_id: "fake-codex-thread-1" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "agent_message",
          text: agentText,
        },
      },
      {
        type: "turn.completed",
        ...(returnedModel !== null ? { model: returnedModel } : {}),
        ...(typeof upstreamModel === "string" && upstreamModel.length > 0
          ? {
              upstream_attestation: {
                verified_upstream_model: upstreamModel,
                request_id: requestId,
              },
            }
          : {}),
        ...(mode === "permission_denied"
          ? {
              permission_denials: [
                { tool_name: "Write", reason: "Blocked by read-only sandbox" },
              ],
            }
          : {}),
        usage: {
          input_tokens: 240,
          cached_input_tokens: 40,
          output_tokens: 95,
        },
        total_cost_usd: totalCostUsd,
      },
    ];

    if (lastMessagePath !== null) {
      writeFileSync(lastMessagePath, agentText, "utf8");
    }
    for (const ev of events) {
      process.stdout.write(`${JSON.stringify(ev)}\n`);
    }
    process.exit(0);
  }
}
