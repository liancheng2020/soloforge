import { deepStrictEqual } from "node:assert";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AssertionCaseResult } from "../types.js";

interface AssertionScriptOutput {
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly cases: readonly AssertionCaseResult[];
}

interface TestCaseSpec {
  readonly name: string;
  readonly input: readonly string[];
  readonly expected: readonly string[];
  readonly checkNoMutation?: boolean;
}

const TEST_CASES: readonly TestCaseSpec[] = [
  {
    name: "removes_empty_tags_and_preserves_order_and_duplicates",
    input: ["A", "", "B", "A"],
    expected: ["A", "B", "A"],
    checkNoMutation: true,
  },
  {
    name: "handles_empty_array",
    input: [],
    expected: [],
  },
  {
    name: "handles_all_empty_tags",
    input: ["", "   ", "\t"],
    expected: [],
  },
  {
    name: "preserves_order_with_leading_and_trailing_empty_tags",
    input: ["", "first", "", "second", "first", ""],
    expected: ["first", "second", "first"],
  },
];

function parseArgs(argv: readonly string[]): { targetPath: string | null; simulateZeroTests: boolean } {
  let targetPath: string | null = null;
  let simulateZeroTests = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (next !== undefined) {
        targetPath = next;
        i += 1;
      }
    } else if (arg === "--simulate-zero-tests") {
      simulateZeroTests = true;
    }
  }
  return { targetPath, simulateZeroTests };
}

async function main(): Promise<void> {
  const { targetPath, simulateZeroTests } = parseArgs(process.argv.slice(2));

  if (simulateZeroTests) {
    // Deliberately exit 0 with 0 executed tests so verifier must reject zero_tests (A3).
    const emptyOutput: AssertionScriptOutput = {
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      cases: [],
    };
    process.stdout.write(`${JSON.stringify(emptyOutput)}\n`);
    process.exitCode = 0;
    return;
  }

  if (targetPath === null || targetPath.trim().length === 0) {
    process.stderr.write("Missing required --target argument.\n");
    process.exitCode = 2;
    return;
  }

  const resolvedTarget = path.resolve(targetPath);
  let loadedModule: unknown;
  try {
    loadedModule = await import(pathToFileURL(resolvedTarget).href);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Failed to import candidate module: ${message}\n`);
    process.exitCode = 1;
    return;
  }

  if (
    typeof loadedModule !== "object" ||
    loadedModule === null ||
    !("removeEmptyTags" in loadedModule) ||
    typeof (loadedModule as { removeEmptyTags?: unknown }).removeEmptyTags !== "function"
  ) {
    process.stderr.write("Candidate module does not export function removeEmptyTags.\n");
    process.exitCode = 1;
    return;
  }

  const removeEmptyTags = (loadedModule as { removeEmptyTags: (tags: string[]) => unknown })
    .removeEmptyTags;

  const results: AssertionCaseResult[] = [];
  let passedTests = 0;
  let failedTests = 0;

  for (const spec of TEST_CASES) {
    const inputCopy = [...spec.input];
    const beforeSnapshot = JSON.stringify(inputCopy);
    try {
      const actual = removeEmptyTags(inputCopy);
      deepStrictEqual(actual, [...spec.expected]);
      if (spec.checkNoMutation === true && JSON.stringify(inputCopy) !== beforeSnapshot) {
        throw new Error("Input array was mutated in place.");
      }
      passedTests += 1;
      results.push({
        name: spec.name,
        passed: true,
        expected: JSON.stringify(spec.expected),
        actual: JSON.stringify(actual),
        message: null,
      });
    } catch (err: unknown) {
      failedTests += 1;
      const message = err instanceof Error ? err.message : String(err);
      let actualSerialized = "<threw>";
      try {
        const retryVal = removeEmptyTags([...spec.input]);
        actualSerialized = JSON.stringify(retryVal);
      } catch {
        // keep <threw>
      }
      results.push({
        name: spec.name,
        passed: false,
        expected: JSON.stringify(spec.expected),
        actual: actualSerialized,
        message,
      });
    }
  }

  const output: AssertionScriptOutput = {
    totalTests: results.length,
    passedTests,
    failedTests,
    cases: results,
  };

  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = failedTests === 0 && results.length > 0 ? 0 : 1;
}

await main();
