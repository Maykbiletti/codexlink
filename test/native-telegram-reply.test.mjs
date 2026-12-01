import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replyToNativeTelegramStoredTurn, runNativeTelegramQueue, withNativeTelegramQueueMaintenance } from "../telegram-plugin/lib/native-telegram-queue.js";
import { acquireNativeTelegramPollerLease, inspectNativeTelegramRecovery, releaseNativeTelegramStaleLease } from "../telegram-plugin/lib/native-telegram-lease.js";
import { createNativeTelegramReplyReader } from "../telegram-plugin/lib/native-telegram-reply.js";
import { createNativeTelegramRouter } from "../telegram-plugin/lib/native-telegram-routing.js";
import { createNativeTelegramReplySender } from "../telegram-plugin/lib/native-telegram-send.js";

const endpoint = "ws://127.0.0.1:8123";
const dm = "10000000-0000-4000-8000-000000000001";
const group = "10000000-0000-4000-8000-000000000002";
const topic = "10000000-0000-4000-8000-000000000003";
const id = "01990000-0000-7000-8000-000000000001";
const laterId = "01990000-0000-7000-8000-000000000002";
const text = "authorized fixture";
const answer = "A plain answer.";
const bindings = [{ scope: "dm:12", sessionId: dm }, { scope: "group:-50", sessionId: group },
  { scope: "topic:-50:2", sessionId: topic }];
const router = createNativeTelegramRouter(bindings);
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
  const makeClient = address => {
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
  };
  const read = createNativeTelegramReplyReader({ router, endpoint, authorize, makeClient });
  return { read, calls, makeClient };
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

test("reply reader reports a fixed code for invalid host configuration", () => {
  assert.throws(() => createNativeTelegramReplyReader({ endpoint }), { code: "TELEGRAM_REPLY_HOST_INVALID" });
});

const fakeToken = "123456789:synthetic_token_not_a_bot";
const botResponse = payload => ({ ok: true, json: async () => ({ ok: true, result: {
  chat: { id: payload.chat_id }, message_id: 47, text: payload.text,
  ...(payload.message_thread_id && { is_topic_message: true, message_thread_id: payload.message_thread_id }),
  ...(payload.reply_parameters && { reply_to_message: { message_id: payload.reply_parameters.message_id } })
} }) });

function senderFixture({ final = answer, released = true, verified = true, authorize = () => true, sendResponse = botResponse,
  dispatchDeadline, attempts = new Map(), beforeReserve, beforeComplete } = {}) {
  const { makeClient } = fixture({ snapshot: { ...turn, items: [userItem, { ...finalItem, text: final }] } });
  const events = [];
  const sender = createNativeTelegramReplySender({
    router, endpoint, token: fakeToken, language: "en", authorize, makeClient, deadline: dispatchDeadline,
    releaseResponse({ target_text, language, content_type }) {
      events.push(["release", target_text, language, content_type]);
      return { release_allowed: released, release_token: "mock-receipt" };
    },
    verifyResponse({ target_text, language, content_type, purpose, release_token }) {
      events.push(["verify", target_text, language, content_type, purpose, release_token]);
      return typeof verified === "function" ? verified() : verified;
    },
    fetcher: async (target, request) => {
      assert.equal(target, `https://api.telegram.org/bot${fakeToken}/sendMessage`);
      assert.equal(request.redirect, "error");
      assert.equal(request.method, "POST");
      const payload = JSON.parse(request.body);
      events.push(["send", payload]);
      return sendResponse(payload, request);
    }
  });
  const store = {
    reserve(claim) {
      events.push(["reserve", claim]);
      if (attempts.has(claim.turnId)) return false;
      beforeReserve?.();
      attempts.set(claim.turnId, claim);
      return true;
    },
    complete(claim) {
      events.push(["complete", claim]);
      beforeComplete?.();
      attempts.set(claim.turnId, claim);
      return true;
    }
  };
  return { send: (thread, signal) => sender({ ...queued(thread), store, signal }), events, attempts };
}

test("send verifies the unchanged text, reserves before the network, and confirms only the bound topic", async () => {
  const { send, events, attempts } = senderFixture();
  assert.equal(await send(topic), "sent");
  assert.deepEqual(events.map(([event]) => event), ["release", "verify", "reserve", "verify", "send", "complete"]);
  assert.deepEqual(events[1], ["verify", answer, "en", "prose", "response", "mock-receipt"]);
  assert.deepEqual(events[4][1], { chat_id: -50, message_thread_id: 2, text: answer,
    reply_parameters: { message_id: 31, allow_sending_without_reply: false }, link_preview_options: { is_disabled: true } });
  assert.deepEqual(attempts.get(id), { updateId: 7, threadId: topic, turnId: id, messageId: 47 });
});

test("Telegram whitespace normalization precedes the length check, release, send, and exact confirmation", async () => {
  const expected = "First line.\n  Indented line.";
  const { send, events } = senderFixture({
    final: `  ${" ".repeat(4096)}First line.\r\n  Indented line.\r\n `,
    sendResponse: payload => botResponse({ ...payload, text: payload.text.replace(/\r\n/g, "\n").trim() })
  });
  assert.equal(await send(group), "sent");
  assert.equal(events[0][1], expected);
  assert.ok(events.filter(([event]) => event === "verify").every(([, text]) => text === expected));
  assert.equal(events.find(([event]) => event === "send")[1].text, expected);

  const changedEcho = senderFixture({ final: "\r\n  A plain answer.\r\n", sendResponse: payload => botResponse({
    ...payload, text: `${payload.text}\n`
  }) });
  assert.equal(await changedEcho.send(group), "unconfirmed");
  assert.equal(changedEcho.attempts.get(id).messageId, undefined);
});

test("blocks unverified release, expired receipt, and over-limit text before reservation", async () => {
  for (const [options, expectedEvents] of [
    [{ released: false }, ["release"]],
    [{ verified: false }, ["release", "verify"]],
    [{ final: "\u{1f642}".repeat(4097) }, []]
  ]) {
    const { send, events } = senderFixture(options);
    const result = await send(group);
    assert.equal(result, options.final ? "too-long" : "release-blocked");
    assert.deepEqual(events.map(([event]) => event), expectedEvents);
  }
  const { send } = senderFixture({ final: "\u{1f642}".repeat(4096) });
  assert.equal(await send(group), "sent");
});

test("a mismatched return or transport failure leaves an attempt open with no second send on restart", async () => {
  for (const sendResponse of [
    () => { throw new Error("private response"); },
    payload => botResponse({ ...payload, chat_id: -20 }),
    payload => botResponse({ ...payload, message_thread_id: 3 }),
    payload => botResponse({ ...payload, reply_parameters: { message_id: 19 } })
  ]) {
    const first = senderFixture({ sendResponse });
    assert.equal(await first.send(topic), "unconfirmed");
    assert.equal(first.attempts.get(id).messageId, undefined);
    const restart = senderFixture({ attempts: first.attempts });
    assert.equal(await restart.send(topic), "already-reserved");
    assert.equal(restart.events.some(([event]) => event === "send"), false);
  }
});

test("policy change during reservation and storage failure never start another send", async () => {
  let allowed = true;
  const revoked = senderFixture({ authorize: () => allowed, beforeReserve: () => { allowed = false; } });
  assert.equal(await revoked.send(group), "unconfirmed");
  assert.equal(revoked.events.at(-1)[0], "reserve");
  let checks = 0;
  const expired = senderFixture({ verified: () => ++checks === 1 });
  assert.equal(await expired.send(group), "unconfirmed");
  assert.deepEqual(expired.events.map(([event]) => event), ["release", "verify", "reserve", "verify"]);
  const broken = senderFixture({ beforeComplete: () => { throw new Error("private sqlite path"); } });
  await assert.rejects(broken.send(group), { code: "TELEGRAM_REPLY_RECEIPT_WRITE_FAILED" });
  assert.equal(broken.attempts.get(id).messageId, undefined);
});

test("the send deadline also applies to the response body", { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const { send, attempts } = senderFixture({ dispatchDeadline: () => controller.signal, sendResponse: (_payload, request) => ({
    ok: true, json: () => new Promise((_resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(new Error("synthetic body timeout")), { once: true });
      controller.abort();
    })
  }) });
  assert.equal(await send(group), "unconfirmed");
  assert.equal(attempts.get(id).messageId, undefined);
});

const sqlite = await import("node:sqlite").catch(() => undefined);
test("manual and automatic replies share verified routing and one durable attempt for each turn", { skip: !sqlite }, async t => {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-native-manual-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const opts = { codexHome, token: fakeToken, bindings, authorize: () => true };
  const conflict = async () => ({ status: 409 });
  const updates = [group, dm].map((threadId, index) => ({ update_id: 7 + index, message: queued(threadId).entry.message }));
  const replyPolicy = {
    language: "en", releaseResponse: () => ({ release_allowed: true, release_token: "mock-receipt" }),
    verifyResponse: ({ target_text }) => target_text === answer
  };
  const dispatchOpts = { ...opts, dispatchEndpoint: endpoint };
  const noPoll = () => assert.fail("manual replies must not poll Telegram");
  const sendOpts = { ...dispatchOpts, replyPolicy, fetcher: noPoll };
  const manual = updateId => ({ updateId, confirmed: true });
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: async (_url, req) =>
    JSON.parse(req.body).offset === 7 ? { ok: true, json: async () => ({ ok: true, result: updates }) } : conflict()
  }), { code: "TELEGRAM_POLLER_CONFLICT" });
  let mixed = false;
  const calls = [];
  const deps = {
    makeClient: () => ({
      request(method, { threadId, itemsView }) {
        const currentTurn = threadId === group ? id : laterId;
        if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
        if (method === "turn/start") return { result: { turn: { id: currentTurn, status: "inProgress" } } };
        assert.equal(method, "thread/turns/list");
        return { result: { data: [{ ...turn, id: currentTurn, itemsView, items: itemsView === "full"
          ? (mixed ? [userItem, userItem, finalItem] : turn.items) : [] }] } };
      },
      close() {}
    }),
    sendFetcher: (_target, request) => {
      const payload = JSON.parse(request.body);
      calls.push(payload.chat_id);
      return botResponse(payload);
    }
  };
  assert.equal(await replyToNativeTelegramStoredTurn(sendOpts, manual(7), deps), "no-confirmed-turn");
  await assert.rejects(runNativeTelegramQueue({ ...dispatchOpts, fetcher: conflict }, deps), { code: "TELEGRAM_POLLER_CONFLICT" });
  for (const request of [{ updateId: 7 }, { ...manual(7), chatId: 12 }, { ...manual(7), text: "override" },
    { ...manual(7), get link() { assert.fail("must not read any extra fields"); } }, { ...manual(7), route: { id: 12 } }]) {
    await assert.rejects(replyToNativeTelegramStoredTurn(sendOpts, request, deps), { code: "TELEGRAM_REPLY_MANUAL_REQUEST_INVALID" });
  }
  const release = acquireNativeTelegramPollerLease(opts, { initialize: false });
  try {
    await assert.rejects(replyToNativeTelegramStoredTurn(sendOpts, manual(7), deps), { code: "TELEGRAM_POLLER_LOCKED" });
  } finally { release(); }
  mixed = true;
  assert.equal(await replyToNativeTelegramStoredTurn(sendOpts, manual(7), deps), "blocked");
  mixed = false;
  assert.deepEqual(calls, []);
  assert.equal(await replyToNativeTelegramStoredTurn(sendOpts, manual(7), deps), "sent");
  assert.deepEqual(calls, [-50]);
  await assert.rejects(runNativeTelegramQueue({ ...sendOpts, fetcher: conflict }, deps), { code: "TELEGRAM_POLLER_CONFLICT" });
  assert.deepEqual(calls, [-50, 12]);
  assert.equal(await replyToNativeTelegramStoredTurn(sendOpts, manual(8), deps), "already-reserved");
  assert.deepEqual(calls, [-50, 12]);
});

test("an existing queue sends verified turns once, retains uncertainty across reopen and deletes both receipt types with payloads",
  { skip: !sqlite }, async t => {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-native-send-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const opts = { codexHome, token: fakeToken, bindings, authorize: () => true };
  const conflict = async () => ({ status: 409 });
  const updates = [group, dm].map((threadId, index) => ({ update_id: 7 + index, message: queued(threadId).entry.message }));
  const readDb = visit => {
    const digest = createHash("sha256").update(fakeToken).digest("hex");
    const db = new sqlite.DatabaseSync(join(codexHome, "channels", "codexlink-telegram-native", digest, "queue.sqlite"), { readOnly: true });
    try { return visit(db); } finally { db.close(); }
  };
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: async (_url, req) =>
    JSON.parse(req.body).offset === 7 ? { ok: true, json: async () => ({ ok: true, result: updates }) } : conflict()
  }), { code: "TELEGRAM_POLLER_CONFLICT" });
  const makeClient = () => ({
    request(method, { threadId, itemsView }) {
      const currentTurn = threadId === dm ? id : laterId;
      if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
      if (method === "turn/start") return { result: { turn: { id: currentTurn, status: "inProgress" } } };
      assert.equal(method, "thread/turns/list");
      return { result: { data: [{ ...turn, id: currentTurn, itemsView, items: itemsView === "full" ? turn.items : [] }] } };
    },
    close() {}
  });
  await assert.rejects(runNativeTelegramQueue({ ...opts, dispatchEndpoint: endpoint, fetcher: conflict }, { makeClient }),
    { code: "TELEGRAM_POLLER_CONFLICT" });
  assert.equal(readDb(db => db.prepare("PRAGMA user_version").get().user_version), 2);

  const calls = [];
  const replyPolicy = {
    language: "en", releaseResponse: () => ({ release_allowed: true, release_token: "mock-receipt" }),
    verifyResponse: ({ target_text }) => target_text === answer
  };
  const queueUrl = new URL("../telegram-plugin/lib/native-telegram-queue.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { runNativeTelegramQueue } from ${JSON.stringify(queueUrl)};
    const { dm, id, laterId, turn } = ${JSON.stringify({ dm, id, laterId, turn })};
    await runNativeTelegramQueue({
      ...${JSON.stringify({ token: fakeToken, bindings, dispatchEndpoint: endpoint })},
      codexHome: process.env.TEST_HOME, authorize: () => true, fetcher: ${conflict},
      replyPolicy: { language: "en", releaseResponse: () => ({ release_allowed: true, release_token: "mock-receipt" }),
        verifyResponse: ({ target_text }) => target_text === ${JSON.stringify(answer)} }
    }, { makeClient: ${makeClient}, sendFetcher: (_target, request) => {
      const payload = JSON.parse(request.body);
      if (payload.chat_id > 0) process.exit(79);
      return (${botResponse})(payload);
    } });
  `], { env: { ...process.env, TEST_HOME: codexHome }, encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 79, child.stderr);
  const permit = inspectNativeTelegramRecovery(opts);
  releaseNativeTelegramStaleLease(permit, { confirmed: true });
  const reservedCalls = [];
  const unexpected = () => { reservedCalls.push(true); };
  for (const updateId of [7, 8]) {
    assert.equal(await replyToNativeTelegramStoredTurn(
      { ...opts, dispatchEndpoint: endpoint, replyPolicy, fetcher: unexpected },
      { updateId, confirmed: true }, { makeClient: unexpected, sendFetcher: unexpected }
    ), "already-reserved");
  }
  assert.deepEqual(reservedCalls, []);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(runNativeTelegramQueue({ ...opts, dispatchEndpoint: endpoint, replyPolicy, fetcher: conflict }, {
      makeClient,
      sendFetcher: (_target, request) => {
        const payload = JSON.parse(request.body);
        calls.push(payload.chat_id);
        return botResponse(payload);
      }
    }), { code: "TELEGRAM_POLLER_CONFLICT" });
  }
  assert.deepEqual(calls, []);
  readDb(db => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 3);
    assert.deepEqual(db.prepare("SELECT update_id, turn_id, message_id FROM outbound ORDER BY update_id").all().map(row => Object.values(row)),
      [[7, laterId, 47], [8, id, null]]);
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 9);
  });
  await withNativeTelegramQueueMaintenance(opts, { readOnly: false }, queue => {
    const status = queue.snapshot();
    assert.equal(queue.clearPending(status.offset, status.count), 2);
  });
  readDb(db => {
    assert.equal(db.prepare("SELECT count(*) AS count FROM outbound").get().count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM delivery").get().count, 0);
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 9);
  });
});
