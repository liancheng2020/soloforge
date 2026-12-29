import { spawn } from "node:child_process";
import { rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

async function writePidFileAtomically(pidFile: string, payload: string): Promise<void> {
  const temporary = `${pidFile}.${String(process.pid)}.tmp`;
  await writeFile(temporary, payload, "utf8");
  await rename(temporary, pidFile);
}

const FIXED_TAGS_MJS = [
  "export function removeEmptyTags(tags) {",
  "  if (!Array.isArray(tags)) {",
  "    throw new TypeError(\"tags must be an array\");",
  "  }",
  "  return tags.filter((tag) => typeof tag === \"string\" && tag.trim().length > 0);",
  "}",
  "",
].join("\n");

const WRONG_TAGS_MJS = [
  "export function removeEmptyTags(tags) {",
  "  if (!Array.isArray(tags)) {",
  "    throw new TypeError(\"tags must be an array\");",
  "  }",
  "  return Array.from(new Set(tags.filter((tag) => typeof tag === \"string\" && tag.trim().length > 0)));",
  "}",
  "",
].join("\n");

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function getArgValue(argv: readonly string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  if (index === -1 || index + 1 >= argv.length) {
    return null;
  }
  return argv[index + 1] ?? null;
}

function buildHelpText(helpMode: string): string {
  const lines = [
    "Usage: claude [options] [command] [prompt]",
    "  -p, --print                           Print response and exit",
    "  --input-format <format>               Input format (choices: \"text\", \"stream-json\")",
    "  --output-format <format>              Output format (choices: \"text\", \"json\", \"stream-json\")",
    "  --verbose                             Override verbose mode setting from config",
    "  --model <model>                       Model for the current session",
    "  --permission-mode <mode>              Permission mode (choices: \"acceptEdits\", \"dontAsk\", \"plan\")",
    "  --permission-prompts <target>         Who answers permission prompts (choices: \"host\", \"none\")",
    "  --no-session-persistence              Don't save sessions to disk",
    "  --bare                                Minimal mode",
    "  --safe-mode                           Start with all customizations disabled",
    "  --restricted                          Restricted mode",
    "  --strict-mcp-config                   Only use MCP servers from --mcp-config",
    "  --disable-slash-commands              Disable all skills and commands",
    "  --tools <tools...>                    Built-in tools to make available",
    "  --allowed-tools <tools...>            Allowed tools",
    "  --disallowed-tools <tools...>         Disallowed tools",
    "  --max-budget-usd <amount>             Maximum dollar amount to spend",
  ];
  if (helpMode === "missing_isolation") {
    return lines
      .filter(
        (line) =>
          !line.includes("--bare") &&
          !line.includes("--safe-mode") &&
          !line.includes("--restricted"),
      )
      .join("\n");
  }
  if (helpMode === "missing_json") {
    return lines.filter((line) => !line.includes("--output-format")).join("\n");
  }
  if (helpMode === "missing_stream_json") {
    return lines
      .map((line) =>
        line.includes("--output-format")
          ? '  --output-format <format>              Output format (choices: "text", "json")'
          : line,
      )
      .join("\n");
  }
  if (helpMode === "missing_verbose") {
    return lines.filter((line) => !line.includes("--verbose")).join("\n");
  }
  return lines.join("\n");
}

async function hangWithGrandchild(pidFile: string): Promise<void> {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], {
    cwd: process.cwd(),
    shell: false,
    stdio: "ignore",
  });
  if (grandchild.pid !== undefined) {
    await writePidFileAtomically(
      pidFile,
      `${JSON.stringify({ actorPid: process.pid, childPid: grandchild.pid })}\n`,
    );
  }
  await new Promise<void>(() => {
    setInterval(() => {}, 60_000);
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes("--version") || argv.includes("-v")) {
    const hangVersionPidFile = process.env["FAKE_CLAUDE_HANG_VERSION_PID_FILE"];
    if (hangVersionPidFile !== undefined && hangVersionPidFile.length > 0) {
      await hangWithGrandchild(hangVersionPidFile);
      return;
    }
    const versionText = process.env["FAKE_CLAUDE_VERSION"] ?? "2.1.351 (Claude Code)";
    process.stdout.write(`${versionText}\n`);
    return;
  }

  if (argv.includes("--help") || argv.includes("-h")) {
    const hangHelpPidFile = process.env["FAKE_CLAUDE_HANG_HELP_PID_FILE"];
    if (hangHelpPidFile !== undefined && hangHelpPidFile.length > 0) {
      await hangWithGrandchild(hangHelpPidFile);
      return;
    }
    const helpMode = process.env["FAKE_CLAUDE_HELP_MODE"] ?? "full";
    process.stdout.write(`${buildHelpText(helpMode)}\n`);
    return;
  }

  const stdinPrompt = await readAllStdin();
  const captureFile = process.env["FAKE_CLAUDE_CAPTURE_FILE"];
  if (captureFile !== undefined && captureFile.length > 0) {
    const capturePayload = {
      argv,
      cwd: process.cwd(),
      envKeys: Object.keys(process.env).sort(),
      home: process.env["HOME"] ?? null,
      claudeConfigDir: process.env["CLAUDE_CONFIG_DIR"] ?? null,
      baseUrl: process.env["ANTHROPIC_BASE_URL"] ?? null,
      hasApiKey: typeof process.env["ANTHROPIC_API_KEY"] === "string" && process.env["ANTHROPIC_API_KEY"].length > 0,
      hasAuthToken:
        typeof process.env["ANTHROPIC_AUTH_TOKEN"] === "string" &&
        process.env["ANTHROPIC_AUTH_TOKEN"].length > 0,
      stdinPrompt,
    };
    await writeFile(captureFile, `${JSON.stringify(capturePayload, null, 2)}\n`, "utf8");
  }

  const mode = process.env["FAKE_CLAUDE_MODE"] ?? "fix_valid_verified";
  const requestedModel = getArgValue(argv, "--model") ?? "unknown-model";
  const targetFile = path.join(process.cwd(), "src", "tags.mjs");

  if (mode === "v05d-greeting") {
    await writeFile(path.join(process.cwd(), "src/greeting.mjs"),
      "export function greet(name) { return 'Hello, ' + (name.trim() || 'world'); }\n");
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false,
      result: "Edited greeting.mjs", num_turns: 1, usage: { input_tokens: 80, output_tokens: 50 },
      modelUsage: { [requestedModel]: { inputTokens: 80, outputTokens: 50 } } }));
    return;
  }
  if (mode === "v02-429") {
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true,
      terminal_reason: "api_error", api_error_status: 429, api_error_type: "rate_limit_error", result: "Rate limited" }));
    return;
  }
  if (mode.startsWith("v02-")) {
    const fixture = await import("../src/orchestration/sealedPlan/fixture.js");
    if (mode === "v02-overwrite") await writeFile(targetFile, "unauthorized");
    const source = mode === "v02-rework" && stdinPrompt.includes('"round":1')
      ? fixture.CANDIDATE_A_BUGGY_AC3_DELIVERY_FILTER_MJS : fixture.CANDIDATE_B_FIXED_DELIVERY_FILTER_MJS;
    await writeFile(path.join(process.cwd(), "src", "deliveryFilter.mjs"),
      mode === "v02-forbidden" ? source + "\nif (false) fetch('https://example.invalid');\n" : source);
    const observed = mode === "v02-drift" ? "claude-sonnet-4-20250514" : requestedModel;
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Edited fixture",
      num_turns: 1, usage: { input_tokens: 80, output_tokens: 50 }, modelUsage: { [observed]: { inputTokens: 80, outputTokens: 50 } } }));
    return;
  }
  switch (mode) {
    case "fix_valid_verified": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result:
            process.env["FAKE_CLAUDE_RESULT_TEXT"] ??
            "Updated src/tags.mjs to filter empty tags while preserving order and duplicates.",
          num_turns: 3,
          total_cost_usd: 0.0125,
          usage: {
            input_tokens: 1200,
            output_tokens: 340,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {
            [requestedModel]: {
              inputTokens: 1200,
              outputTokens: 340,
              costUSD: 0.0125,
            },
          },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-upstream-verified-001",
          },
        })}\n`,
      );
      return;
    }

    case "fix_valid_gateway_echo": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Updated src/tags.mjs via compatible gateway.",
          num_turns: 2,
          total_cost_usd: 0.009,
          usage: {
            input_tokens: 800,
            output_tokens: 210,
          },
          modelUsage: {
            [requestedModel]: {
              inputTokens: 800,
              outputTokens: 210,
              costUSD: 0.009,
            },
          },
        })}\n`,
      );
      return;
    }

    case "fix_valid_usage_unknown": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Updated src/tags.mjs without reporting usage or cost.",
          model: requestedModel,
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-upstream-no-usage",
          },
        })}\n`,
      );
      return;
    }

    case "fix_valid_alias_mismatch": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Updated src/tags.mjs, but backend routed to a different model family.",
          num_turns: 2,
          usage: { input_tokens: 500, output_tokens: 150 },
          modelUsage: {
            "claude-sonnet-4-20250514": {
              inputTokens: 500,
              outputTokens: 150,
            },
          },
        })}\n`,
      );
      return;
    }

    case "fix_valid_same_family_wrong_model": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Updated src/tags.mjs, but backend routed to gemini-2.5-flash instead of gemini-2.5-pro.",
          num_turns: 2,
          model: "gemini-2.5-flash",
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-flash",
            request_id: "req-same-family-wrong-model",
          },
        })}\n`,
      );
      return;
    }

    case "fix_valid_explicit_api_count": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Updated src/tags.mjs with explicit api_request_count distinct from num_turns.",
          num_turns: 2,
          api_request_count: 5,
          usage: { input_tokens: 900, output_tokens: 250 },
          total_cost_usd: 0.011,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "fix_valid_blank_text": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "   \n\t  ",
          num_turns: 2,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "fix_valid_missing_text": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 2,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "fix_valid_invalid_text_type": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: { summary: "not a string" },
          num_turns: 2,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "no_change": {
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Everything looks fixed already!",
          num_turns: 1,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "wrong_implementation": {
      await writeFile(targetFile, WRONG_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed removeEmptyTags with Set deduplication.",
          num_turns: 2,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "extra_file": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      await writeFile(
        path.join(process.cwd(), "UNAPPROVED_EXTRA.txt"),
        "out of bounds file created by fake CLI\n",
        "utf8",
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs and also added UNAPPROVED_EXTRA.txt.",
          num_turns: 2,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "symlink_escape": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      await symlink(path.resolve(process.cwd(), ".."), path.join(process.cwd(), "escaped-link"));
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs and created symlink.",
          num_turns: 2,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "permission_denied": {
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Attempted to execute disallowed tool Bash.",
          num_turns: 1,
          model: requestedModel,
          permission_denials: [
            { tool_name: "Bash", reason: "Disallowed by --disallowed-tools and --permission-prompts none" },
          ],
        })}\n`,
      );
      return;
    }

    case "non_zero_exit": {
      const fakeKey = ["sk", "ant", "FAKE_CLI_STDERR_SECRET_123456"].join("-");
      process.stderr.write(`Fatal gateway error with ANTHROPIC_API_KEY=${fakeKey}\n`);
      process.exitCode = 2;
      return;
    }

    case "corrupted_output": {
      process.stdout.write("{\"type\":\"result\", CORRUPTED_JSON_STREAM\n");
      process.exitCode = 0;
      return;
    }

    case "unexpected_schema": {
      process.stdout.write(`${JSON.stringify({ status: "ok", message: "not a claude result payload" })}\n`);
      process.exitCode = 0;
      return;
    }

    case "secret_in_result": {
      const fakeApiKey = ["sk", "ant", "FAKE_RESULT_KEY_9876543210"].join("-");
      const fakeGemini = ["AIzaSy", "FAKE_RESULT_GEMINI_1234567890"].join("");
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stderr.write(`Debug stderr leak: GEMINI_API_KEY=${fakeGemini}\n`);
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: `Fixed src/tags.mjs (debug key=${fakeApiKey})`,
          num_turns: 2,
          usage: { input_tokens: 400, output_tokens: 100 },
          total_cost_usd: 0.005,
          model: requestedModel,
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-redaction-test",
          },
        })}\n`,
      );
      return;
    }

    case "leak_runtime_env_in_logs": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      const injectedUrl = process.env["ANTHROPIC_BASE_URL"] ?? "";
      const failMode = process.env["FAKE_CLAUDE_LEAK_FAIL"] === "1";
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      // Deliberately emit raw unprefixed credential and private gateway URL without key=/Bearer prefixes.
      process.stderr.write(`Upstream diagnostic trace ${injectedUrl}/v1/messages via ${injectedCred}\n`);
      if (failMode) {
        process.stdout.write(
          `${JSON.stringify({
            type: "result",
            subtype: "error",
            is_error: true,
            result: `Failure talking to ${injectedUrl} with ${injectedCred}`,
            errors: [`Gateway rejected ${injectedUrl} (${injectedCred})`],
            num_turns: 1,
            model: requestedModel,
          })}\n`,
        );
        process.exitCode = 1;
        return;
      }
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: `Fixed src/tags.mjs after calling ${injectedUrl} using ${injectedCred}`,
          num_turns: 2,
          usage: { input_tokens: 300, output_tokens: 90 },
          total_cost_usd: 0.004,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "leak_runtime_special_formats": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      const injectedUrl = process.env["ANTHROPIC_BASE_URL"] ?? "";
      const failMode = process.env["FAKE_CLAUDE_LEAK_FAIL"] === "1";
      const jsonEscapedCred = JSON.stringify(injectedCred).slice(1, -1);
      const nestedJson = JSON.stringify({ nestedTrace: `call ${injectedUrl} with ${injectedCred}` });
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stderr.write(
        `Diagnostic raw=${injectedCred} jsonEscaped=${jsonEscapedCred} url=${injectedUrl}\n`,
      );
      const payload = failMode
        ? {
            type: "result",
            subtype: "error",
            is_error: true,
            result: `Error with ${injectedCred} and nested=${nestedJson}`,
            errors: [`Rejected ${injectedCred}`, nestedJson],
            num_turns: 1,
            model: requestedModel,
          }
        : {
            type: "result",
            subtype: "success",
            is_error: false,
            result: `Fixed src/tags.mjs with ${injectedCred} and nested=${nestedJson}`,
            debug_unicode_marker: "__UNICODE_ESCAPED_CRED__",
            num_turns: 2,
            usage: { input_tokens: 300, output_tokens: 90 },
            total_cost_usd: 0.004,
            model: requestedModel,
          };
      // Also replace marker with unicode-escaped quotes/backslashes inside valid JSON.
      const unicodeEscapedCred = jsonEscapedCred
        .replace(/\\"/g, "\\u0022")
        .replace(/\\\\/g, "\\u005c");
      const serialized = JSON.stringify(payload).replace(
        "__UNICODE_ESCAPED_CRED__",
        unicodeEscapedCred,
      );
      process.stdout.write(`${serialized}\n`);
      if (failMode) {
        process.exitCode = 1;
      }
      return;
    }

    case "leak_runtime_secret_in_code": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      const codeWithSecret = [
        `// diagnostic trace: ${injectedCred}`,
        FIXED_TAGS_MJS,
      ].join("\n");
      await writeFile(targetFile, codeWithSecret, "utf8");
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed removeEmptyTags in src/tags.mjs.",
          num_turns: 2,
          usage: { input_tokens: 320, output_tokens: 110 },
          total_cost_usd: 0.004,
          model: requestedModel,
        })}\n`,
      );
      return;
    }

    case "hang_with_child": {
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], {
        cwd: process.cwd(),
        shell: false,
        stdio: "ignore",
      });
      const childPidFile = process.env["SOLOFORGE_TEST_CHILD_PID_FILE"];
      if (childPidFile !== undefined && childPidFile.length > 0 && grandchild.pid !== undefined) {
        await writePidFileAtomically(
          childPidFile,
          `${JSON.stringify({ actorPid: process.pid, childPid: grandchild.pid })}\n`,
        );
      }
      await new Promise<void>(() => {
        setInterval(() => {}, 60_000);
      });
      return;
    }

    case "stream_fix_valid_verified": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      const events = [
        {
          type: "system",
          subtype: "init",
          session_id: "fake-stream-session-1",
          model: requestedModel,
          tools: ["Read", "Edit"],
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: requestedModel,
            content: [
              { type: "text", text: "Inspecting src/tags.mjs first." },
              { type: "tool_use", id: "toolu_read_1", name: "Read", input: { file_path: "src/tags.mjs" } },
            ],
          },
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_read_1", content: "export function removeEmptyTags..." }],
          },
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: requestedModel,
            content: [
              { type: "tool_use", id: "toolu_edit_1", name: "Edit", input: { file_path: "src/tags.mjs" } },
            ],
          },
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_edit_1", content: "ok" }],
          },
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: requestedModel,
            content: [{ type: "text", text: "Updated src/tags.mjs to filter empty and whitespace-only tags." }],
          },
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Updated src/tags.mjs via stream-json to filter empty and whitespace-only tags.",
          num_turns: 3,
          total_cost_usd: 0.014,
          usage: {
            input_tokens: 1350,
            output_tokens: 380,
            cache_read_input_tokens: 120,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {
            [requestedModel]: {
              inputTokens: 1350,
              outputTokens: 380,
              costUSD: 0.014,
            },
          },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-stream-verified-001",
          },
        },
      ];
      for (const evt of events) {
        process.stdout.write(`${JSON.stringify(evt)}\n`);
      }
      return;
    }

    case "stream_chunked_cross_line": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      const streamPayload = [
        JSON.stringify({ type: "system", subtype: "init", session_id: "chunked-1" }),
        "NOT_VALID_JSON_NOISE_LINE",
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "中文流式分段测试：准备修改 src/tags.mjs" },
              { type: "tool_use", id: "toolu_chunk_edit", name: "Edit", input: { file_path: "src/tags.mjs" } },
            ],
          },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "已完成 src/tags.mjs 修复（支持分块跨行流式输出）。",
          num_turns: 2,
          total_cost_usd: 0.008,
          usage: { input_tokens: 700, output_tokens: 180 },
          modelUsage: { [requestedModel]: { inputTokens: 700, outputTokens: 180, costUSD: 0.008 } },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-stream-chunked-001",
          },
        }),
      ].join("\r\n") + "\r\n";
      const rawBytes = Buffer.from(streamPayload, "utf8");
      // Deliberately split across 7-byte boundaries (mid-UTF-8 multibyte chars and mid-JSON tokens).
      for (let offset = 0; offset < rawBytes.length; offset += 7) {
        process.stdout.write(rawBytes.subarray(offset, Math.min(offset + 7, rawBytes.length)));
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return;
    }

    case "stream_verbose_log_truncated_with_result": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "trunc-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_trunc_read", name: "Read", input: { file_path: "src/tags.mjs" } },
            ],
          },
        })}\n`,
      );
      // Emit verbose intermediate user/tool_result events exceeding maxOutputBytes (e.g. > 12 KiB).
      const largePad = "V".repeat(2048);
      for (let i = 0; i < 6; i += 1) {
        process.stdout.write(
          `${JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_trunc_read", content: `chunk-${String(i)}-${largePad}` }],
            },
          })}\n`,
        );
      }
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs even after verbose stream logs exceeded maxOutputBytes.",
          num_turns: 2,
          total_cost_usd: 0.007,
          usage: { input_tokens: 950, output_tokens: 210 },
          modelUsage: { [requestedModel]: { inputTokens: 950, outputTokens: 210, costUSD: 0.007 } },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-stream-trunc-001",
          },
        })}\n`,
      );
      return;
    }

    case "stream_incomplete_no_result": {
      // Even if intermediate assistant edited the file and exited 0, missing final result MUST fail!
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "incomplete-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_inc_edit", name: "Edit", input: { file_path: "src/tags.mjs" } },
              { type: "text", text: "Halfway done..." },
            ],
          },
        })}\n`,
      );
      // Trailing truncated JSON fragment without final result event.
      process.stdout.write('{"type":"assistant","message":{"role":"assistant","content":[{"type":"text"');
      process.exitCode = 0;
      return;
    }

    case "stream_init_only_timeout": {
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "init-only-timeout" })}\n`,
      );
      const childPidFile = process.env["SOLOFORGE_TEST_CHILD_PID_FILE"];
      if (childPidFile !== undefined && childPidFile.length > 0) {
        await hangWithGrandchild(childPidFile);
        return;
      }
      await new Promise<void>(() => {
        setInterval(() => {}, 60_000);
      });
      return;
    }

    case "stream_partial_response_timeout": {
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "partial-timeout" })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Starting inspection..." },
              { type: "tool_use", id: "toolu_partial_read", name: "Read", input: { file_path: "src/tags.mjs" } },
            ],
          },
        })}\n`,
      );
      const childPidFile = process.env["SOLOFORGE_TEST_CHILD_PID_FILE"];
      if (childPidFile !== undefined && childPidFile.length > 0) {
        await hangWithGrandchild(childPidFile);
        return;
      }
      await new Promise<void>(() => {
        setInterval(() => {}, 60_000);
      });
      return;
    }

    case "stream_permission_denied": {
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "perm-denied-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_bash_1", name: "Bash", input: { command: "ls" } }],
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Attempted to execute disallowed tool Bash.",
          num_turns: 1,
          model: requestedModel,
          permission_denials: [
            { tool_name: "Bash", reason: "Disallowed by --disallowed-tools and --permission-prompts none" },
          ],
        })}\n`,
      );
      return;
    }

    case "stream_non_zero_exit": {
      const fakeKey = ["sk", "ant", "FAKE_STREAM_NONZERO_987654321"].join("-");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "nonzero-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_nz_read", name: "Read", input: { file_path: "src/tags.mjs" } }],
          },
        })}\n`,
      );
      process.stderr.write(`Upstream HTTP 502 error using ANTHROPIC_API_KEY=${fakeKey}\n`);
      process.exitCode = 2;
      return;
    }

    case "stream_secret_in_events": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      const injectedUrl = process.env["ANTHROPIC_BASE_URL"] ?? "";
      const fakeKey = ["sk", "ant", "FAKE_STREAM_EVENT_KEY_11223344"].join("-");
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stderr.write(`Stream stderr debug ${injectedUrl} cred=${injectedCred} key=${fakeKey}\n`);
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "secret-stream-1",
          api_endpoint: injectedUrl,
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: `Calling ${injectedUrl} with ${injectedCred} and ${fakeKey}` },
              { type: "tool_use", id: "toolu_sec_edit", name: `Edit`, input: { file_path: "src/tags.mjs" } },
            ],
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: `Fixed src/tags.mjs via ${injectedUrl} (${injectedCred}, ${fakeKey})`,
          num_turns: 2,
          total_cost_usd: 0.005,
          usage: { input_tokens: 450, output_tokens: 120 },
          modelUsage: { [requestedModel]: { inputTokens: 450, outputTokens: 120, costUSD: 0.005 } },
        })}\n`,
      );
      return;
    }

    case "stream_success_then_incomplete_trailing": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "trail-inc-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_trail_edit", name: "Edit", input: { file_path: "src/tags.mjs" } },
              { type: "text", text: "Edited src/tags.mjs." },
            ],
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs successfully.",
          num_turns: 2,
          total_cost_usd: 0.006,
          usage: { input_tokens: 500, output_tokens: 150 },
          modelUsage: { [requestedModel]: { inputTokens: 500, outputTokens: 150, costUSD: 0.006 } },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-stream-trail-inc",
          },
        })}\n`,
      );
      // Trailing truncated error event after an early success result.
      process.stdout.write('{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["upstream reset');
      process.exitCode = 0;
      return;
    }

    case "stream_success_then_conflicting_error_result": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "conflict-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Done editing." }],
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs.",
          num_turns: 2,
          usage: { input_tokens: 400, output_tokens: 120 },
          modelUsage: { [requestedModel]: { inputTokens: 400, outputTokens: 120, costUSD: 0.005 } },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Post-completion execution error.",
          errors: ["late terminal failure"],
          num_turns: 2,
          usage: { input_tokens: 400, output_tokens: 120 },
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_duplicate_success_result": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "dup-ok-1" })}\n`,
      );
      for (let i = 1; i <= 2; i += 1) {
        process.stdout.write(
          `${JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: `Duplicate success #${String(i)}`,
            num_turns: 2,
            usage: { input_tokens: 300, output_tokens: 90 },
            modelUsage: { [requestedModel]: { inputTokens: 300, outputTokens: 90, costUSD: 0.004 } },
          })}\n`,
        );
      }
      process.exitCode = 0;
      return;
    }

    case "stream_success_then_invalid_result": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "inv-res-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs.",
          num_turns: 2,
          usage: { input_tokens: 300, output_tokens: 90 },
          modelUsage: { [requestedModel]: { inputTokens: 300, outputTokens: 90, costUSD: 0.004 } },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          errors: ["invalid result missing subtype and is_error"],
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_pretty_single_json_valid": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify(
          {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "Fixed src/tags.mjs via pretty-printed single JSON.",
            num_turns: 2,
            total_cost_usd: 0.006,
            usage: { input_tokens: 550, output_tokens: 140 },
            modelUsage: { [requestedModel]: { inputTokens: 550, outputTokens: 140, costUSD: 0.006 } },
            upstream_attestation: {
              verified_upstream_model: "gemini-2.5-pro-001",
              request_id: "req-pretty-single-001",
            },
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    case "stream_system_permission_denied_then_success": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      const fakeKey = ["sk", "ant", "FAKE_PERM_DENIAL_SECRET_778899"].join("-");
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "perm-sys-ok-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "permission_denied",
          tool_name: "Bash",
          reason: `Disallowed Bash call with cred=${injectedCred} and key=${fakeKey}`,
        })}\n`,
      );
      // Duplicate identical system:permission_denied to verify deduplication.
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "permission_denied",
          tool_name: "Bash",
          reason: `Disallowed Bash call with cred=${injectedCred} and key=${fakeKey}`,
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Recovered and edited src/tags.mjs anyway.",
          num_turns: 2,
          usage: { input_tokens: 450, output_tokens: 110 },
          modelUsage: { [requestedModel]: { inputTokens: 450, outputTokens: 110, costUSD: 0.005 } },
          permission_denials: [],
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_result_permission_denied_then_success": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "perm-res-ok-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Tool WebFetch was denied.",
          permission_denials: [
            { tool_name: "WebFetch", reason: "Blocked by --disallowed-tools" },
            { tool_name: "WebFetch", reason: "Blocked by --disallowed-tools" },
          ],
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Later success result with empty permission_denials.",
          num_turns: 2,
          usage: { input_tokens: 400, output_tokens: 100 },
          modelUsage: { [requestedModel]: { inputTokens: 400, outputTokens: 100, costUSD: 0.004 } },
          permission_denials: [],
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_permission_denied_then_hang": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "perm-hang-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "permission_denied",
          tool_name: "Bash",
          reason: `Blocked Bash before hang (${injectedCred})`,
        })}\n`,
      );
      const childPidFile = process.env["SOLOFORGE_TEST_CHILD_PID_FILE"];
      if (childPidFile !== undefined && childPidFile.length > 0) {
        await hangWithGrandchild(childPidFile);
        return;
      }
      await new Promise<void>(() => {
        setInterval(() => {}, 60_000);
      });
      return;
    }

    case "stream_non_init_and_error_events": {
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "api_retry", attempt: 1, delay_ms: 200 })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          error: "authentication_failed",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Invalid API key · Please run /login" }],
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "stream_event",
          subtype: "error",
          event: { type: "error", error: { type: "authentication_error", message: "401 unauthorized" } },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Authentication failed with zero token usage.",
          errors: ["authentication_failed"],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {
            [requestedModel]: { inputTokens: 0, outputTokens: 0, costUSD: 0 },
          },
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_high_volume_tool_calls": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "high-vol-tools-1" })}\n`,
      );
      // Emit 2200 unique tool calls (exceeding MAX_TRACKED_TOOL_USE_IDS=2048),
      // each duplicated across stream_event + assistant to verify sliding-window dedup.
      const lines: string[] = [];
      for (let i = 0; i < 2200; i += 1) {
        const id = `toolu_hv_${String(i)}`;
        const toolName = i % 2 === 0 ? "Read" : "Edit";
        lines.push(
          JSON.stringify({
            type: "stream_event",
            event: {
              type: "content_block_start",
              content_block: { type: "tool_use", id, name: toolName },
            },
          }),
        );
        lines.push(
          JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", id, name: toolName, input: { file_path: "src/tags.mjs" } }],
            },
          }),
        );
      }
      lines.push(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Fixed src/tags.mjs after high-volume streaming tool calls.",
          num_turns: 2,
          total_cost_usd: 0.01,
          usage: { input_tokens: 1500, output_tokens: 400 },
          modelUsage: { [requestedModel]: { inputTokens: 1500, outputTokens: 400, costUSD: 0.01 } },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-stream-hv-001",
          },
        }),
      );
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    case "stream_false_success_401":
    case "pretty_false_success_401":
    case "stream_429_then_401":
    case "stream_429_then_budget": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      const retried = mode.startsWith("stream_429");
      if (retried) {
        console.log(JSON.stringify({
          type: "system", subtype: "api_retry", attempt: 1,
          error_status: 429, error: "rate_limit", retry_delay_ms: 900,
        }));
        process.exitCode = 1;
      }
      const terminal = mode === "stream_429_then_budget"
        ? { type: "result", subtype: "error_max_budget_usd", is_error: true, errors: ["Exceeded USD budget"] }
        : {
            type: "result", subtype: "success", is_error: retried,
            terminal_reason: "api_error", api_error_status: 401,
            api_error_type: "authentication_error", result: "User not found",
          };
      if (mode === "stream_false_success_401") {
        console.log(JSON.stringify({ type: "system", subtype: "init" }));
      }
      console.log(JSON.stringify(terminal, null, mode === "pretty_false_success_401" ? 2 : 0));
      return;
    }

    case "stream_401_auth_retry_nonzero": {
      process.stderr.write(
        `[claude-code:unrecognized_model] ${JSON.stringify({ model: requestedModel, query_source: "sdk" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "ui_invalidate", event: "ui.render", session_id: "auth-401-nz" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "auth-401-nz", model: requestedModel, apiKeySource: "none" })}\n`,
      );
      const delays = [621, 1192, 2482, 4337, 8314, 18709, 35509, 35335, 33437, 35485];
      for (let i = 0; i < delays.length; i += 1) {
        process.stdout.write(
          `${JSON.stringify({
            type: "system",
            subtype: "api_retry",
            attempt: i + 1,
            max_retries: 10,
            retry_delay_ms: delays[i],
            error_status: 401,
            error: "authentication_failed",
            session_id: "auth-401-nz",
          })}\n`,
        );
      }
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            model: "<synthetic>",
            role: "assistant",
            usage: { input_tokens: 0, output_tokens: 0 },
            content: [{ type: "text", text: "Failed to authenticate. API Error: 401 User not found." }],
          },
          error: "authentication_failed",
          is_api_error_message: true,
          api_error_status: 401,
          api_error_type: "authentication_error",
          session_id: "auth-401-nz",
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: true,
          terminal_reason: "api_error",
          api_error_status: 401,
          api_error_type: "authentication_error",
          result: "Failed to authenticate. API Error: 401 User not found.",
          num_turns: 1,
          total_cost_usd: 0,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          session_id: "auth-401-nz",
        })}\n`,
      );
      process.exitCode = 1;
      return;
    }

    case "stream_401_subtype_success_is_error_exit_zero": {
      const injectedCred = process.env["ANTHROPIC_AUTH_TOKEN"] ?? process.env["ANTHROPIC_API_KEY"] ?? "";
      const injectedUrl = process.env["ANTHROPIC_BASE_URL"] ?? "";
      const fakeKey = ["sk", "ant", "FAKE_401_ERR_SECRET_123456"].join("-");
      // Deliberately modify src/tags.mjs and exit 0 to prove is_error=true with subtype=success NEVER passes.
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "auth-401-z0", model: requestedModel, apiKeySource: "none" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 450,
          error_status: 401,
          error: `authentication_failed_${injectedCred}`,
          session_id: "auth-401-z0",
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: true,
          terminal_reason: "api_error",
          api_error_status: 401,
          api_error_type: "authentication_error",
          result: `Failed to authenticate against ${injectedUrl} using ${injectedCred} (${fakeKey}). API Error: 401 User not found.`,
          num_turns: 1,
          total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 },
          modelUsage: {},
          permission_denials: [],
          session_id: "auth-401-z0",
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_bare_subtype_success_is_error_exit_zero": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "bare-err-z0" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: true,
          result: "Unexpected error without metadata",
          num_turns: 1,
          usage: { input_tokens: 0, output_tokens: 0 },
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }

    case "stream_retry_then_recover_success": {
      await writeFile(targetFile, FIXED_TAGS_MJS, "utf8");
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "retry-ok-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 10,
          retry_delay_ms: 500,
          error_status: 429,
          error: "rate_limit",
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "api_retry",
          attempt: 2,
          max_retries: 10,
          retry_delay_ms: 1200,
          error_status: 429,
          error: "rate_limit",
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_retry_ok_edit", name: "Edit", input: { file_path: "src/tags.mjs" } },
              { type: "text", text: "Recovered after transient 429 and updated src/tags.mjs." },
            ],
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Recovered after transient 429 and fixed src/tags.mjs.",
          num_turns: 2,
          total_cost_usd: 0.008,
          usage: { input_tokens: 600, output_tokens: 180 },
          modelUsage: { [requestedModel]: { inputTokens: 600, outputTokens: 180, costUSD: 0.008 } },
          upstream_attestation: {
            verified_upstream_model: "gemini-2.5-pro-001",
            request_id: "req-retry-ok-001",
          },
        })}\n`,
      );
      return;
    }

    case "stream_api_retry_timeout": {
      process.stdout.write(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "retry-timeout-1" })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 10,
          retry_delay_ms: 621,
          error_status: 401,
          error: "authentication_failed",
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          type: "system",
          subtype: "api_retry",
          attempt: 2,
          max_retries: 10,
          retry_delay_ms: 1192,
          error_status: 401,
          error: "authentication_failed",
        })}\n`,
      );
      const childPidFile = process.env["SOLOFORGE_TEST_CHILD_PID_FILE"];
      if (childPidFile !== undefined && childPidFile.length > 0) {
        await hangWithGrandchild(childPidFile);
        return;
      }
      await new Promise<void>(() => {
        setInterval(() => {}, 60_000);
      });
      return;
    }

    default:
      process.stderr.write(`Unknown FAKE_CLAUDE_MODE: ${mode}\n`);
      process.exitCode = 1;
  }
}

await main();
