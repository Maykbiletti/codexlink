import assert from "node:assert/strict";
import test from "node:test";
import { authorize as unconfigured, classifyResponse, createSenderAuthorizer } from "../telegram-plugin/examples/native-telegram-policy.mjs";

const group = { id: -20, type: "supergroup" };
const from = { id: 42, is_bot: false };
const message = { chat: group, from };
const senders = [[-20, [42, 43]], [-21, [43]], [42, [42]]];

test("authorizes only the explicitly named sender and chat pair", () => {
  const authorize = createSenderAuthorizer(senders);
  assert.equal(authorize(message), true);
  assert.equal(authorize({ ...message, from: { id: 43, is_bot: false } }), true);
  assert.equal(authorize({ chat: { id: 42, type: "private" }, from }), true);
  for (const chat of [{ id: -21, type: "group" }, { id: -22, type: "supergroup" }, { ...group, type: "channel" }]) {
    assert.equal(authorize({ chat, from }), false);
  }
  assert.equal(authorize({ chat: { id: 42, type: "private" }, from: { id: 43, is_bot: false } }), false);
});

test("denies bots, send-as-chat, missing or malformed identity and unrelated sender data", () => {
  const authorize = createSenderAuthorizer(senders);
  for (const update of [
    { ...message, from: { ...from, id: 44, username: "allowed_name", first_name: "Allowed" } },
    { ...message, from: { ...from, is_bot: true } },
    { ...message, from: { ...from, is_bot: "false" } },
    { ...message, from: { id: 42 } },
    { ...message, from: { id: "42", is_bot: false } },
    { ...message, from: undefined },
    { ...message, from: Object.create(from) },
    { ...message, sender_chat: { id: -20 } },
    { ...message, sender_chat: null },
    { ...message, chat: { ...group, id: "-20" } },
    { ...message, chat: Object.create(group) },
    { chat: group, reply_to_message: { from } },
    { chat: group, forward_origin: { type: "user", sender_user: from } }
  ]) {
    assert.equal(authorize(update), false);
  }
});

test("ships with both sender admission and reply classification disabled", () => {
  assert.equal(unconfigured(message), false);
  assert.notEqual(classifyResponse({ source_text: "Hello", target_text: "Hello" }), "response");
});

test("rejects ambiguous or malformed allowlists and copies approved IDs at configuration time", () => {
  for (const entries of [[[-20, ["42"]]], [[-20, [0]]], [[-20, [42]], [-20, [43]]], [[42, [43]]]]) {
    assert.throws(() => createSenderAuthorizer(entries), { code: "TELEGRAM_NATIVE_POLICY_INVALID" });
  }
  const ids = [42];
  const authorize = createSenderAuthorizer([[-20, ids]]);
  ids.push(43);
  assert.equal(authorize({ ...message, from: { id: 43, is_bot: false } }), false);
});
