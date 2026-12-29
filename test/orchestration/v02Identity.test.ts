import assert from "node:assert/strict";
import { it } from "node:test";
import { evaluateModelVerification } from "../../src/adapters/adapterCommon.js";
import { loadExecutionProfileFromFile } from "../../src/config/executionConfig.js";
import { parseClaudeCodeJsonOutput } from "../../src/adapters/claudeCodeAdapter.js";
import { parseCodexJsonlOutput } from "../../src/adapters/codexCliAdapter.js";

const model = "gemini-2.5-pro";
const proof = { verified_upstream_model: model, request_id: "req-A" };
function codex(end: object, response?: object) {
  const events = [
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(proof) } },
    ...(response ? [{ type: "response.completed", response }] : []),
    { type: "turn.completed", ...end },
  ];
  return parseCodexJsonlOutput(events.map(e => JSON.stringify(e)).join("\n"), 1, null, "fake_cli");
}
function claude(fields: object) {
  return parseClaudeCodeJsonOutput(JSON.stringify({
    type: "result", subtype: "success", is_error: false, result: "ok", ...fields,
  }), 1, null, "fake_cli");
}

it("Codex: final response proof is bound to its request, never to generated text", () => {
  assert.equal(codex({})?.upstreamAttestation, null);
  const bound = codex({}, { model, request_id: "req-A", upstream_attestation: proof });
  assert.equal(bound?.upstreamAttestation?.requestId, "req-A");
  assert.equal(bound?.returnedModel, model);
  assert.equal(bound?.isError, false);
  assert.equal(codex({ model, request_id: "req-B", upstream_attestation: proof })?.isError, true);
  assert.equal(codex({ model }, { model: "other" })?.isError, true);
  assert.equal(codex({ model, upstream_attestation: proof },
    { model, upstream_attestation: { ...proof, request_id: "req-B" } })?.isError, true);
});

it("Claude: usage aggregation cannot select an arbitrary model or override routing conflicts", () => {
  assert.equal(claude({ modelUsage: { [model]: {}, other: {} } })?.returnedModel, null);
  assert.equal(claude({ modelUsage: { [model]: {} } })?.returnedModel, model);
  assert.equal(claude({ model, response_model: "other" })?.isError, true);
  assert.equal(claude({ model, request_id: "req-B", upstream_attestation: proof })?.isError, true);
  assert.equal(claude({ model, request_id: "req-A", upstream_attestation: proof })?.upstreamAttestation?.requestId, "req-A");
});

it("Synthetic proof contract: trusted gateway plus matching proof is necessary; no real CLI is started", async () => {
  const profile = await loadExecutionProfileFromFile("docs/examples/v02-real-developer-claude-gateway.example.json");
  const trusted = { ...profile, connection: { ...profile.connection, trustsUpstreamModelHeader: true } };
  const event = claude({ model, request_id: "req-A", upstream_attestation: proof });
  assert.ok(event && !event.isError);
  const identity = (p: typeof profile, mode: "real_cli" | "fake_cli") =>
    evaluateModelVerification(p, event.returnedModel, event.upstreamAttestation, mode);
  assert.equal(identity(profile, "real_cli").verificationStatus, "unverified_gateway_echo");
  assert.equal(identity(trusted, "fake_cli").verificationStatus, "simulated_unverified");
  assert.equal(identity(trusted, "real_cli").verifiedUpstreamModel, model);
  assert.equal(evaluateModelVerification(trusted, model, null).verificationStatus, "unverified_gateway_echo");
  assert.equal(evaluateModelVerification(trusted, model + "-001", {
    requestId: "req-A", verifiedUpstreamModel: model + "-002",
  }).verificationStatus, "alias_mismatch");
  assert.equal(evaluateModelVerification(trusted, model, {
    requestId: "req-A", verifiedUpstreamModel: "gemini-2.5-flash",
  }).verificationStatus, "alias_mismatch");
});
