import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { FeishuProjectBindingView } from "../../shared/contracts/feishuNotification.js";
import {
  DecisionNotificationSenderWorker, FeishuNotificationAdapter, type FeishuRealDeliveryAuthorization,
} from "../../src/notifications/index.js";
import type { SqliteStateStore } from "../../src/storage/stateStore.js";

export function offlineDeliveryPolicy(binding: FeishuProjectBindingView) {
  const authorization: FeishuRealDeliveryAuthorization = {
    projectId: binding.projectId,
    bindingId: binding.bindingId,
    bindingVersion: binding.bindingVersion,
    bindingDigest: binding.bindingDigest,
    targetChatId: binding.targetChatId,
    recipientIdType: binding.recipientIdType,
    recipientId: binding.recipientId,
    authorizedAt: new Date().toISOString(),
    authorizedBy: "ops_owner",
  };
  return { transportMode: "authorized_real", realDeliveryAuthorization: authorization } as const;
}

// Exercise both HTTP requests with fake credentials. Never forward a request to the network.
export async function acceptOfflineDelivery(
  t: TestContext,
  store: SqliteStateStore,
  policy: ReturnType<typeof offlineDeliveryPolicy>,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const binding = policy.realDeliveryAuthorization;
  const transport = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, "https://open.feishu.cn");
    if (endpoint.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      return Response.json({ code: 0, tenant_access_token: "t-sim-accepted-001122334455667788" });
    }
    assert.equal(endpoint.pathname, "/open-apis/im/v1/messages");
    assert.equal(typeof init.body, "string");
    assert.ok(String(init.body).includes(binding.targetChatId));
    assert.ok(String(init.body).includes(binding.recipientId));
    return Response.json({ code: 0, data: { message_id: "om_real_accepted_001" } });
  });
  try {
    const adapter = new FeishuNotificationAdapter({ ...policy, authorizeRealDelivery: true, env });
    const cycle = await new DecisionNotificationSenderWorker({
      store, adapter, feishuDispatchPolicy: policy, maxBatchSize: 1,
    }).runOnce();
    assert.equal(cycle.sentCount, 1);
    assert.equal(transport.mock.callCount(), 2, "one authentication and one message POST");
  } finally {
    transport.mock.restore();
  }
}
