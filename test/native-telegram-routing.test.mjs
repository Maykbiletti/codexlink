import assert from "node:assert/strict";
import test from "node:test";
import * as routing from "../telegram-plugin/lib/native-telegram-routing.js";

const dmSession = "10000000-0000-4000-8000-000000000001";
const groupSession = "10000000-0000-4000-8000-000000000002";
const topicSession = "10000000-0000-4000-8000-000000000003";
const oldSession = "10000000-0000-4000-8000-000000000004";
const bind = [
  { scope: "dm:12", sessionId: dmSession },
  { scope: "group:-34", sessionId: groupSession },
  { scope: "topic:-56:9", sessionId: topicSession }
];
const update = (chat, extra = {}) => ({ chat, message_id: 17, ...extra });
const privateMessage = () => update({ id: 12, type: "private" });
const groupReply = () => update({ id: -34, type: "supergroup", is_forum: false }, { message_thread_id: 81 });
const forum = () => update(
  { id: -56, type: "supergroup", is_forum: true },
  { message_thread_id: 9, is_topic_message: true }
);

test("private, non-forum group reply and verified topic have separate sessions", () => {
  const router = routing.createNativeTelegramRouter(bind, { retiredSessionIds: [oldSession] });
  const dm = router.resolve(privateMessage()).route;
  const group = router.resolve(groupReply()).route;
  const topic = router.resolve(forum()).route;
  assert.deepEqual([dm.sessionId, group.sessionId, topic.sessionId], [dmSession, groupSession, topicSession]);
  assert.equal(group.telegramThreadId, undefined, "a reply chain is not a forum topic");
  assert.equal(topic.telegramThreadId, 9);
  assert.ok(Object.isFrozen(topic));
  assert.equal(router.resolve({ ...privateMessage(), text: "topic:-56:9" }).route.sessionId, dmSession);
});

test("missing, conflicting or unbound routes never use a shared fallback", () => {
  const router = routing.createNativeTelegramRouter(bind, { retiredSessionIds: [oldSession] });
  assert.equal(router.resolve(update({ id: 13, type: "private" })).reason, "unbound-chat");
  assert.equal(router.resolve({ ...forum(), is_topic_message: undefined }).reason, "unverified-topic");
  assert.equal(router.resolve({ ...groupReply(), is_topic_message: true }).reason, "unverified-topic");
  assert.equal(router.resolve({ ...forum(), message_thread_id: 1 }).reason, "unverified-topic");
  assert.equal(router.resolve({ ...forum(), message_thread_id: 10 }).reason, "unbound-chat");
  assert.equal(router.resolve({ ...privateMessage(), message_id: "17" }).reason, "unsupported-message");
  assert.equal(router.resolve({ ...forum(), business_connection_id: "synthetic" }).reason, "unsupported-message");
  assert.equal(router.resolve(update({ id: "-34", type: "supergroup" })).reason, "unsupported-message");
  assert.equal(router.resolve(update({ id: -34, type: "supergroup", is_forum: "true" })).reason, "unsupported-message");
});

test("channel direct messages and malformed direct-message flags have no group fallback", () => {
  const router = routing.createNativeTelegramRouter(bind);
  const chat = groupReply().chat;
  for (const message of [
    update({ ...chat, is_direct_messages: true }),
    update({ ...chat, is_direct_messages: "false" }),
    update({ ...chat, is_direct_messages: false }, { direct_messages_topic: { topic_id: 17 } }),
    update({ ...chat, is_direct_messages: false }, { direct_messages_topic: null })
  ]) assert.equal(router.resolve(message).reason, "unsupported-message");
  assert.equal(router.resolve(update({ ...chat, is_direct_messages: false })).route.sessionId, groupSession);
});

test("no session can serve two scopes or reuse a retired mixed session", () => {
  const make = extra => () => routing.createNativeTelegramRouter([...bind, extra], { retiredSessionIds: [oldSession] });
  assert.throws(make({ scope: "dm:13", sessionId: groupSession }), /Duplicate/);
  assert.throws(make({ scope: "dm:12", sessionId: oldSession }), /Retired/);
  assert.throws(make({ scope: "dm:13", sessionId: oldSession }), /Retired/);
  assert.throws(make({ scope: "group:-34", sessionId: "session" }), /Invalid/);
  assert.throws(make({ scope: "topic:-56:1", sessionId: "10000000-0000-4000-8000-000000000005" }), /Invalid/);
});

test("outbound addressing is granted only by the same router and quotes groups only by explicit opt-in", () => {
  const router = routing.createNativeTelegramRouter(bind);
  const group = router.resolve(groupReply()).route;
  const topic = router.resolve(forum()).route;
  assert.deepEqual(router.replyAddress(group), { chat_id: -34 });
  assert.deepEqual(router.replyAddress(group, { quoteGroup: true }), {
    chat_id: -34, reply_parameters: { message_id: 17, allow_sending_without_reply: false }
  });
  assert.deepEqual(router.replyAddress(topic), {
    chat_id: -56, message_thread_id: 9, reply_parameters: { message_id: 17, allow_sending_without_reply: false }
  });
  assert.deepEqual(router.replyAddress(router.resolve(privateMessage()).route), {
    chat_id: 12, reply_parameters: { message_id: 17, allow_sending_without_reply: false }
  });
  assert.throws(() => router.replyAddress({ ...group }), /Unverified/);
  assert.throws(() => routing.createNativeTelegramRouter(bind).replyAddress(group), /Unverified/);
});

test("only a queued entry with the exact persisted binding can recover its route", () => {
  const router = routing.createNativeTelegramRouter(bind);
  const stored = JSON.parse(JSON.stringify({ state: "queued", message: forum(), route: router.resolve(forum()).route }));
  const reopened = routing.createNativeTelegramRouter(bind);
  assert.throws(() => reopened.replyAddress(stored.route), /Unverified/);
  const verified = reopened.restoreQueued(stored).route;
  assert.deepEqual(reopened.replyAddress(verified), {
    chat_id: -56, message_thread_id: 9, reply_parameters: { message_id: 17, allow_sending_without_reply: false }
  });
  for (const changed of [
    { ...stored, state: "blocked" },
    { ...stored, state: undefined },
    Object.create(stored),
    { ...stored, route: null },
    { ...stored, route: { ...stored.route, sessionId: dmSession } },
    { ...stored, route: { ...stored.route, telegramThreadId: 10 } },
    { ...stored, route: { ...stored.route, fallback: true } },
    { ...stored, message: privateMessage() },
    { ...stored, message: { ...forum(), message_id: 18 } },
    { ...stored, message: { ...forum(), guest_query_id: "synthetic" } }
  ]) assert.equal(reopened.restoreQueued(changed).route, null);
  const moved = routing.createNativeTelegramRouter(bind.map(binding => binding.scope === "topic:-56:9"
    ? { ...binding, sessionId: oldSession } : binding));
  assert.equal(moved.restoreQueued(stored).route, null);
});

test("a blocked entry never reads its projected message or old route", () => {
  const router = routing.createNativeTelegramRouter(bind);
  const blocked = {
    state: "blocked",
    get message() { assert.fail("blocked message must not be read"); },
    get route() { assert.fail("blocked route must not be read"); }
  };
  assert.equal(router.restoreQueued(blocked).reason, "not-queued");
});
