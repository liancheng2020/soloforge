import { spawn } from "node:child_process";
import { symlink, writeFile } from "node:fs/promises";
import path from "node:path";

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
  return lines.join("\n");
}

async function hangWithGrandchild(pidFile: string): Promise<void> {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], {
    cwd: process.cwd(),
    shell: false,
    stdio: "ignore",
  });
  if (grandchild.pid !== undefined) {
    await writeFile(
      pidFile,
      `${JSON.stringify({ actorPid: process.pid, childPid: grandchild.pid })}\n`,
      "utf8",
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
        await writeFile(
          childPidFile,
          `${JSON.stringify({ actorPid: process.pid, childPid: grandchild.pid })}\n`,
          "utf8",
        );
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
