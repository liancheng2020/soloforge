import type { TestEvent } from "node:test/reporters";

// Node can synthesize a successful file subtest even when no tests ran.
// Only the child summaries count registered tests. Never emit paths or titles.
export default async function* nodeTestReporter(source: AsyncIterable<TestEvent>) {
  let files = 0, tests = 0, passed = 0;
  for await (const event of source) {
    if (event.type !== "test:summary" || !event.data.file) continue;
    files++;
    tests += event.data.counts.tests;
    passed += event.data.counts.passed;
  }
  yield ["SOLOFORGE_NODE_V1", files, tests, passed].join(" ") + "\n";
}
