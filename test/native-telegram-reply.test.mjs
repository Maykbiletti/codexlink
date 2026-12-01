import assert from "node:assert/strict";
import test from "node:test";
import { createNativeTelegramReplyReader } from "../telegram-plugin/lib/native-telegram-reply.js";
import { createNativeTelegramRouter } from "../telegram-plugin/lib/native-telegram-routing.js";

const endpoint = "ws://127.0.0.1:8123";
const dm = "10000000-0000-4000-8000-000000000001";
const group = "10000000-0000-4000-8000-000000000002";
const topic = "10000000-0000-4000-8000-000000000003";
const id = "01990000-0000-7000-8000-000000000001";
const laterId = "01990000-0000-7000-8000-000000000002";
const text = "authorized fixture";
const answer = "A plain answer.";
const router = createNativeTelegramRouter([{ scope: "dm:12", sessionId: dm }, { scope: "group:-50", sessionId: group },
  { scope: "topic:-50:2", sessionId: topic }]);
const userItem = { type: "userMessage", content: [{ type: "text", text, text_elements: [] }] };
const finalItem = { type: "agentMessage", phase: "final_answer", text: answer };
const turn = { id, status: "completed", itemsView: "full", items: [userItem, { type: "commandExecution" }, finalItem] };

function queued(threadId) {
  const message = {
    chat: threadId === dm ? { id: 12, type: "private" } : { id: -50, type: "supergroup", is_forum: threadId === topic },
    text, message_id: 31, ...(threadId === dm ? {} : { message_thread_id: 2 }),
    ...(threadId === topic ? { is_topic_message: true } : {})
  };
  return { entry: { state: "queued", updateId: 7, message, route: { ...router.resolve(message).route } },
    receipt: { updateId: 7, threadId, turnId: id } };
}

function fixture({ snapshot = turn, authorize = () => true, wrongThread, older = false } = {}) {
  const calls = [];
  const read = createNativeTelegramReplyReader({ router, endpoint, authorize, makeClient: address => {
    assert.equal(address, endpoint);
    return {
      async request(method, params, options) {
        calls.push([method, params, options]);
        if (method === "thread/read") return { result: { thread: { id: wrongThread ?? params.threadId } } };
        assert.equal(method, "thread/turns/list");
        if (params.itemsView === "full") return { result: { data: [snapshot] } };
        if (older && !params.cursor) {
          return { result: { data: [{ id: laterId, status: "completed", itemsView: "notLoaded", items: [] }], nextCursor: "fixture" } };
        }
        return { result: { data: [{ id, status: snapshot.status, itemsView: "notLoaded", items: [] }], nextCursor: null } };
      },
      close() { calls.push(["close"]); }
    };
  } });
  return { read, calls };
}

test("the reply candidate uses only the verified route, with no quote in a non-forum group", async () => {
  for (const [threadId, chatId, telegramThread] of [[dm, 12], [group, -50], [topic, -50, 2]]) {
    const { read, calls } = fixture({ older: true });
    const candidate = await read(queued(threadId));
    assert.deepEqual(candidate, { status: "candidate", payload: {
      chat_id: chatId, text: answer, link_preview_options: { is_disabled: true },
      ...(telegramThread ? { message_thread_id: telegramThread } : {}),
      ...(threadId !== group ? { reply_parameters: { message_id: 31, allow_sending_without_reply: false } } : {})
    } });
    assert.deepEqual(calls, [
      ["thread/read", { threadId, includeTurns: false }, undefined],
      ["thread/turns/list", { threadId, limit: 1, itemsView: "notLoaded" }, { requireConnected: true }],
      ["thread/turns/list", { threadId, limit: 1, cursor: "fixture", itemsView: "notLoaded" }, { requireConnected: true }],
      ["thread/turns/list", { threadId, limit: 1, cursor: "fixture", itemsView: "full" }, { requireConnected: true }],
      ["close"]
    ]);
  }
});

test("a missing or mismatched receipt or revoked authorization never reads Codex", async () => {
  const allowed = fixture();
  const forbidden = fixture({ authorize: () => false });
  const scoped = queued(dm);
  for (const input of [{ ...scoped, receipt: null }, { ...scoped, receipt: { ...scoped.receipt, threadId: group } },
    { ...scoped, receipt: { ...scoped.receipt, updateId: 8 } }]) {
    assert.deepEqual(await allowed.read(input), { status: "blocked" });
  }
  assert.deepEqual(await forbidden.read(scoped), { status: "blocked" });
  assert.deepEqual([...allowed.calls, ...forbidden.calls], []);
});

test("incomplete or ambiguous turn material never yields a payload", async () => {
  for (const snapshot of [
    { ...turn, id: laterId }, { ...turn, itemsView: "summary" }, { ...turn, status: "inProgress" },
    { ...turn, items: [userItem, userItem, finalItem] },
    { ...turn, items: [{ ...userItem, content: [{ type: "text", text: "different fixture" }] }, finalItem] },
    { ...turn, items: [userItem, { ...finalItem, phase: "commentary" }] },
    { ...turn, items: [userItem, { ...finalItem, phase: null }] },
    { ...turn, items: [userItem, finalItem, finalItem] },
    { ...turn, items: [userItem, { ...finalItem, moderation: { moderated: true } }] }
  ]) {
    const { read } = fixture({ snapshot });
    assert.deepEqual(await read(queued(group)), { status: snapshot.status === "inProgress" ? "waiting" : "blocked" });
  }
  const { read, calls } = fixture({ wrongThread: dm });
  assert.deepEqual(await read(queued(group)), { status: "blocked" });
  assert.deepEqual(calls.map(([method]) => method), ["thread/read", "close"]);
});
