import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { describe, it } from "node:test";
import { ApiRequestError, apiRequest } from "../../web/src/workbenchApi.js";

describe("V031-B browser HTTP boundary", () => {
  const fails = (code: string) => (e: unknown) => e instanceof ApiRequestError && e.code === code;
  it("rejects incomplete success responses before publishing data or confirming a write", async t => {
    const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    for (const path of ["/api/configuration", "/api/projects", "/api/tasks", "/api/tasks/preview",
      "/api/tasks/test", "/api/tasks/test/review", "/api/tasks/test/candidates/c/diff",
      "/api/tasks/test/evidences/e", "/api/tasks/test/decisions/d", "/api/tasks/test/cancel", "/api/tasks/test/resume"]) {
      await assert.rejects(apiRequest(path), fails("invalid_response"));
    }
    request.mock.mockImplementation(async () => new Response("{broken", { status: 201 }));
    await assert.rejects(apiRequest("/api/tasks", { method: "POST" }), /无效 JSON.*结果未知/);
    request.mock.mockImplementation(async () => Response.json({ error: { code: "task_not_found", message: "不存在" } }, { status: 404 }));
    await assert.rejects(apiRequest("/api/tasks/test"), fails("task_not_found"));
  });

  it("times out stalled bodies, distinguishes caller cancellation, and never retries a disconnected write", async () => {
    let writes = 0;
    const server = createServer((req, res) => {
      if (req.method === "POST") {
        writes++;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const url = "http://127.0.0.1:" + address.port + "/api/tasks";
      await assert.rejects(apiRequest(url, {}, 150), fails("request_timeout"));
      const caller = new AbortController();
      const request = apiRequest(url, { signal: caller.signal });
      caller.abort();
      await assert.rejects(request, { name: "AbortError" });
      await assert.rejects(apiRequest(url, { method: "POST", body: "{}" }), /连接中断.*结果未知/);
      assert.equal(writes, 1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
