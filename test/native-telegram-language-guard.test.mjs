import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createNativeTelegramLanguageGuardPolicy } from "../telegram-plugin/lib/native-telegram-language-guard.js";
import { createNativeTelegramReplySender } from "../telegram-plugin/lib/native-telegram-send.js";
import { createNativeTelegramRouter } from "../telegram-plugin/lib/native-telegram-routing.js";

const releaseInput = Object.freeze({ target_text: "A reviewed fixture.\nSecond line.", language: "en", content_type: "prose" });
const receipt = "not-a-live-receipt";
const verifyInput = Object.freeze({ ...releaseInput, source_text: "", purpose: "response", release_token: receipt });

async function fixture(t, { serverName = "blun-language-guard", result } = {}) {
  const server = new Server({ name: serverName, version: "fixture" }, { capabilities: { tools: {} } });
  const client = new Client({ name: "codexlink-test", version: "fixture" });
  const calls = [];
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    calls.push(params);
    if (result !== undefined) return result;
    const structuredContent = params.name === "release_response"
      ? { status: "PASS", release_allowed: true, release_token: receipt }
      : { status: "PASS", valid: params.arguments.target_text === releaseInput.target_text };
    return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
  });
  const [send, receive] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(receive), client.connect(send)]);
  t.after(() => Promise.all([server.close(), client.close()]));
  return { client, calls };
}

test("adapter uses actual MCP requests for exactly attested text, language and response purpose", async t => {
  const { client, calls } = await fixture(t);
  const policy = createNativeTelegramLanguageGuardPolicy({ client, language: "en", reviewResponse: input => ({
    ...input, nativeness: true, orthography: true
  }) });
  assert.deepEqual(await policy.releaseResponse(releaseInput), { release_allowed: true, release_token: receipt });
  assert.equal(await policy.verifyResponse(verifyInput), true);
  assert.equal(await policy.verifyResponse({ ...verifyInput, target_text: `${verifyInput.target_text}!` }), false);
  assert.deepEqual(calls, [
    { name: "release_response", arguments: { ...releaseInput, attestations: { nativeness: true, orthography: true } } },
    { name: "verify_release_token", arguments: verifyInput },
    { name: "verify_release_token", arguments: { ...verifyInput, target_text: `${verifyInput.target_text}!` } }
  ]);
});

test("unknown MCP server, missing text-bound attestation, mismatched locale and wrong purpose are blocked", async t => {
  const wrongServer = await fixture(t, { serverName: "unrelated-fixture" });
  assert.throws(() => createNativeTelegramLanguageGuardPolicy({
    client: wrongServer.client, language: "en", reviewResponse() {}
  }), { code: "TELEGRAM_LANGUAGE_GUARD_HOST_INVALID" });
  const { client, calls } = await fixture(t);
  const guard = createNativeTelegramLanguageGuardPolicy({
    client, language: "en",
    reviewResponse: input => ({ ...input, target_text: "Other fixture.", nativeness: true, orthography: true })
  });
  assert.deepEqual(await guard.releaseResponse(releaseInput), { release_allowed: false });
  assert.deepEqual(await guard.releaseResponse({ ...releaseInput, language: "de-DE" }), { release_allowed: false });
  assert.equal(await guard.verifyResponse({ ...verifyInput, purpose: "translation" }), false);
  assert.deepEqual(calls, []);
});

test("blocked results and text-only success claims are not accepted as a receipt", async t => {
  for (const result of [
    { content: [{ type: "text", text: '{"status":"PASS","valid":true,"release_allowed":true}' }] },
    { content: [], structuredContent: { status: "BLOCK", valid: true, release_allowed: true, release_token: receipt } },
    { content: [], isError: true, structuredContent: { status: "PASS", valid: true, release_allowed: true, release_token: receipt } }
  ]) {
    const { client } = await fixture(t, { result });
    const guard = createNativeTelegramLanguageGuardPolicy({ client, language: "en",
      reviewResponse: input => ({ ...input, nativeness: true, orthography: true }) });
    assert.deepEqual(await guard.releaseResponse(releaseInput), { release_allowed: false });
    assert.equal(await guard.verifyResponse(verifyInput), false);
  }
});

test("the sender and MCP guard share one canonical string through review, receipt verification, and transport", async t => {
  const { client, calls } = await fixture(t);
  const reviewed = [];
  const policy = createNativeTelegramLanguageGuardPolicy({
    client, language: "en", reviewResponse(input) {
      reviewed.push(input.target_text);
      return { ...input, nativeness: true, orthography: true };
    }
  });
  const threadId = "10000000-0000-4000-8000-000000000001";
  const turnId = "01990000-0000-7000-8000-000000000001";
  const message = { chat: { id: -20, type: "group" }, message_id: 15, text: "Synthetic request." };
  const router = createNativeTelegramRouter([{ scope: "group:-20", sessionId: threadId }]);
  const entry = { message, route: router.resolve(message).route, updateId: 7, state: "queued" };
  let reservations = 0;
  const send = createNativeTelegramReplySender({ ...policy, router, endpoint: "ws://127.0.0.1:8123",
    token: "123456789:synthetic_token_not_a_bot", authorize: () => true,
    makeClient: () => ({
      request(method, { itemsView }) {
        return { result: method === "thread/read" ? { thread: { id: threadId } } : { data: [{
          id: turnId, status: "completed", itemsView, items: itemsView === "full" ? [
            { type: "userMessage", content: [{ type: "text", text: message.text, text_elements: [] }] },
            { type: "agentMessage", phase: "final_answer", text: "  A reviewed fixture.\r\nSecond line.\r\n" }
          ] : []
        }] } };
      },
      close() {}
    }),
    fetcher: (_target, request) => {
      assert.equal(reservations, 1);
      const payload = JSON.parse(request.body);
      assert.equal(payload.text, releaseInput.target_text);
      return { ok: true, json: async () => ({ ok: true, result: { chat: { id: -20 }, message_id: 34, text: payload.text } }) };
    }
  });
  assert.equal(await send({ entry, receipt: { updateId: 7, threadId, turnId }, store: {
    reserve: () => ++reservations === 1, complete: () => true
  } }), "sent");
  assert.deepEqual(reviewed, [releaseInput.target_text]);
  assert.deepEqual(calls.map(call => call.name), ["release_response", "verify_release_token", "verify_release_token"]);
  assert.ok(calls.every(call => call.arguments.target_text === releaseInput.target_text));
});
