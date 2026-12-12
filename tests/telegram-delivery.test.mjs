import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppServerClient } from "../telegram-plugin/lib/app-server-client.js";
import { bridgeStatus, injectNext, relayRepliesOnce } from "../telegram-plugin/lib/bridge.js";
import { loadConfig } from "../telegram-plugin/lib/env.js";
import { defaultState } from "../telegram-plugin/lib/storage.js";

function lab(t) {
  const saved = { ...process.env };
  const root = mkdtempSync(join(tmpdir(), "codexlink-reply-"));
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { force: true, recursive: true });
  });
  Object.assign(process.env, {
    USERPROFILE: root, HOME: root, CODEX_HOME: root, CODEXLINK_MENU: "1",
    BLUN_TELEGRAM_BOT_TOKEN: "123:fixture", BLUN_TELEGRAM_PRIVATE_REPLY_MODE: "auto",
    BLUN_TELEGRAM_APP_SERVER_WS_URL: "ws://localhost.invalid",
    BLUN_TELEGRAM_PROGRESS_RELAY_MODE: "off"
  });
  const sent = [], turns = [], failures = [], connections = [];
  let session;
  t.mock.method(AppServerClient.prototype, "request", async (method, params) => {
    if (method === "turn/start") {
      turns.push(params);
      return { result: { turn: { id: "turn-" + turns.length } } };
    }
    return { result: { thread: { path: session }, data: [] } };
  });
  t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected network call"); });
  t.mock.method(https, "request", (opts, callback) => {
    assert.equal(opts.agent, false);
    const failure = failures.shift();
    connections.push(true);
    const req = new EventEmitter(), socket = new EventEmitter();
    req.destroy = () => { req.destroyed = true; };
    req.end = payload => {
      assert.equal(socket.connected, true);
      const body = JSON.parse(payload);
      sent.push(body);
      if (failure === "after") return req.emit("error", Error("lost receipt"));
      const res = new EventEmitter();
      res.statusCode = failure === "limit" ? 429 : 200;
      callback(res);
      res.emit("data", Buffer.from(JSON.stringify(failure === "limit" ?
        { ok: false, error_code: 429, parameters: { retry_after: 90 } } : { ok: true, result: {
        message_id: 700 + sent.length, chat: { id: failure === "wrong" ? 555 : Number(body.chat_id) }
      } })));
      res.emit("end");
    };
    queueMicrotask(() => {
      req.emit("socket", socket);
      if (failure === "before") return req.emit("error", Error("not sent"));
      if (typeof failure === "function") failure();
      socket.connected = true;
      socket.emit("secureConnect");
    });
    return req;
  });
  function profile(name, chatId, groupId) {
    const dir = mkdtempSync(join(root, name));
    session = join(dir, "rollout.jsonl");
    writeFileSync(session, "");
    writeFileSync(join(dir, "telegram-menu.json"), JSON.stringify({
      version: 1, profile: name, protectedToken: name, chats: [chatId, groupId].filter(Boolean)
    }));
    Object.assign(process.env, {
      BLUN_TELEGRAM_AGENT_NAME: name, BLUN_TELEGRAM_STATE_DIR: dir, BLUN_TELEGRAM_MENTION_NAMES: "SampleBot",
      CODEXLINK_TELEGRAM_REVISION: createHash("sha256").update(name).digest("hex")
    });
    const config = loadConfig();
    assert.equal(config.paths.root, dir);
    assert.deepEqual(config.allowedChatIds, [chatId, groupId].filter(Boolean));
    const queue = [{ chatId, userId: chatId, messageId: "61", chatType: "private", user: "fixture",
      status: "queued", relevance: "direct", text: "Which test is running?", ts: new Date().toISOString() }];
    writeFileSync(config.paths.stateFile, JSON.stringify({ ...defaultState(), queue }));
    return {
      save: value => writeFileSync(config.paths.stateFile, JSON.stringify(value)),
      revoke: () => writeFileSync(join(dir, "telegram-menu.json"), "{}"),
      state: () => JSON.parse(readFileSync(config.paths.stateFile, "utf8")),
      add: payload => appendFileSync(session, JSON.stringify({
        type: "event_msg", timestamp: new Date().toISOString(), payload
      }) + "\n")
    };
  }
  return { profile, turns, sent, failures, connections };
}

test("two pending turns in one DM both get their own answer, even out of order", async t => {
  const { profile, sent } = lab(t);
  const { state, save, add } = profile("one", "321");
  const data = state();
  data.queue.push({ ...data.queue[0], messageId: "62", text: "Second question?" });
  save(data);
  for (const id of ["61", "62"]) {
    const result = await injectNext("one", { auto: true });
    assert.equal(result.message.messageId, id);
    assert.equal(result.status, "delivered");
  }
  add({ type: "task_complete", turn_id: "turn-2", last_agent_message: "two" });
  assert.equal((await relayRepliesOnce()).delivered, 1);
  add({ type: "task_complete", turn_id: "turn-1", last_agent_message: "one" });
  assert.equal((await relayRepliesOnce()).delivered, 1);
  assert.deepEqual(sent.map(row => [row.reply_to_message_id, row.text]), [[62, "two"], [61, "one"]]);
});

for (const aged of [false, true]) {
  test("DM and group share a thread but not replies, aged group: " + aged, async t => {
    const { profile, sent } = lab(t);
    const { state, save, add } = profile("one", "321", "-65");
    const data = state();
    data.queue.unshift({ ...data.queue[0], chatId: "-65", chatType: "supergroup", telegramThreadId: "47",
      ts: new Date(Date.now() - (aged ? 45000 : 1000)).toISOString(), text: "@SampleBot group question?" });
    save(data);
    const order = aged ? ["-65", "321"] : ["321", "-65"];
    for (const chatId of order) {
      const result = await injectNext("one", { auto: true });
      assert.equal(result.status, "delivered");
      assert.equal(result.message.chatId, chatId);
      add({ type: "task_started", turn_id: result.message.turnId });
      add({ type: "agent_message", phase: "final_answer", message: "to " + chatId });
    }
    assert.equal((await relayRepliesOnce()).delivered, 2);
    assert.deepEqual(sent.map(row => [row.chat_id, row.text, row.message_thread_id]),
      order.map(id => [id, "to " + id, id === "-65" ? 47 : undefined]));
  });
}

for (const failure of ["before", "after", "wrong", "limit", "revoke", "partial"]) {
  test("receipt handling: " + failure, async t => {
    const { profile, sent, failures, connections } = lab(t);
    const { state, add, revoke } = profile("one", "321");
    await injectNext("one", { auto: true });
    const msg = failure === "partial" ? "long text ".repeat(600) : "answer";
    add({ type: "task_complete", turn_id: "turn-1", last_agent_message: msg });
    if (failure === "partial") failures.push(null, "after");
    else failures.push(failure === "revoke" ? revoke : failure);
    const result = await relayRepliesOnce();
    assert.equal(result.delivered, Number(failure === "before"));
    assert.equal((await relayRepliesOnce()).delivered, 0);
    const row = state().pendingReplies[0];
    assert.equal(sent.length, failure === "revoke" ? 0 : failure === "partial" ? 2 : 1);
    if (failure === "before") {
      assert.equal(connections.length, 2);
      assert.deepEqual(row.responseMessageIds, ["701"]);
    } else if (failure === "limit") {
      assert.ok(Date.parse(row.retryAfterAt) > Date.now() + 80000);
    } else {
      assert.equal(row.deliveryError, failure === "revoke" ? "revoked" : "unknown");
      assert.equal(row.status, "error");
      const status = bridgeStatus();
      assert.equal(status.pendingReplyDepth, 0);
      assert.equal(status.unconfirmedReplyCount, Number(failure !== "revoke"));
      assert.equal(status.failedReplyCount, Number(failure === "revoke"));
      if (failure === "partial") assert.deepEqual(row.partialMessageIds, ["701"]);
    }
  });
}

test("two profiles dispatch and only relay their own turn, never a later local answer", async t => {
  const { profile, turns, sent } = lab(t);
  for (const [name, chatId] of [["first", "321"], ["second", "654"]]) {
    const { state, add } = profile(name, chatId);
    const result = await injectNext(name, { auto: true });
    assert.equal(result.status, "delivered", result.reason);
    assert.match(turns.at(-1).clientUserMessageId, /^codexlink-telegram:[a-f0-9-]{36}$/);
    const turn = state().pendingReplies[0].turnId;
    add({ type: "task_started", turn_id: "local" });
    add({ type: "agent_message", phase: "final_answer", message: "private editor" });
    add({ type: "task_complete", turn_id: "local", last_agent_message: "private editor" });
    assert.equal((await relayRepliesOnce()).delivered, 0);
    add({ type: "task_started", turn_id: turn });
    add({ type: "agent_message", phase: "final_answer", message: name });
    add({ type: "task_complete", turn_id: turn, last_agent_message: name });
    assert.equal((await relayRepliesOnce()).delivered, 1);
    assert.equal((await relayRepliesOnce()).delivered, 0);
    assert.equal(sent.at(-1).reply_to_message_id, 61);
  }
  assert.notEqual(turns[0].clientUserMessageId, turns[1].clientUserMessageId);
  assert.deepEqual(sent.map(row => [row.chat_id, row.text]), [["321", "first"], ["654", "second"]]);
});
