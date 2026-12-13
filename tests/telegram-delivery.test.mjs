import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppServerClient } from "../telegram-plugin/lib/app-server-client.js";
import { bridgeStatus, injectNext, relayRepliesOnce } from "../telegram-plugin/lib/bridge.js";
import { loadConfig } from "../telegram-plugin/lib/env.js";
import { defaultState } from "../telegram-plugin/lib/storage.js";
import { readPendingSignals, retainPendingScans } from "../telegram-plugin/lib/reply-history.js";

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
    BLUN_TELEGRAM_APP_SERVER_WS_URL: "ws://127.0.0.1:19012",
    BLUN_TELEGRAM_PROGRESS_RELAY_MODE: "off"
  });
  const sent = [], turns = [], failures = [], connections = [];
  const history = { busy: false, pages: [] };
  history.steers = [];
  let session;
  t.mock.method(AppServerClient.prototype, "request", async (method, params) => {
    if (method === "turn/steer") {
      history.steers.push(params);
      return { result: { turnId: history.receipt ?? params.expectedTurnId } };
    }
    if (method === "turn/start") {
      turns.push(params);
      return { result: { turn: { id: "turn-" + turns.length } } };
    }
    if (method === "thread/turns/list" && params.itemsView === "full") {
      if (history.pages.length) return history.pages.shift()(params);
      return { result: { data: turns.map((turn, i) => ({
        id: "turn-" + (i + 1), itemsView: "full", status: "completed",
        items: [{ type: "userMessage", clientId: turn.clientUserMessageId }]
      })) } };
    }
    if (method === "thread/read") {
      history.onRead?.();
      return { result: { thread: { path: session, id: params.threadId, status: { type: history.status ?? "idle" } } } };
    }
    if (method === "thread/turns/list" && history.stale) {
      const recent = [{ id: "latest", status: "completed" }, { id: "old", status: "inProgress" }];
      return { result: { data: recent.slice(0, params.limit) } };
    }
    return { result: { data: history.busy ? [{ id: "editor", status: "inProgress" }] : [] } };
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
    assert.equal(config.paths.runtimeDir, join(root, ".codex", "runtimes", name));
    mkdirSync(config.paths.runtimeDir, { recursive: true });
    const runtime = fields => writeFileSync(config.paths.currentRuntimeFile, JSON.stringify({
      profile: name, thread_id: name, ws_url: config.appServerWsUrl, started_at: "2026-01-01T00:00:00Z",
      app_server_pid: process.pid, frontend_host_pid: process.pid, ...fields
    }));
    runtime({});
    assert.deepEqual(config.allowedChatIds, [chatId, groupId].filter(Boolean));
    const queue = [{ chatId, userId: chatId, messageId: "61", chatType: "private", user: "fixture",
      status: "queued", relevance: "direct", text: "Which test is running?", ts: new Date().toISOString() }];
    writeFileSync(config.paths.stateFile, JSON.stringify({ ...defaultState(), queue }));
    return {
      runtime, session,
      save: value => writeFileSync(config.paths.stateFile, JSON.stringify(value)),
      revoke: () => writeFileSync(join(dir, "telegram-menu.json"), "{}"),
      state: () => JSON.parse(readFileSync(config.paths.stateFile, "utf8")),
      add: payload => appendFileSync(session, JSON.stringify({
        type: "event_msg", timestamp: new Date().toISOString(), payload
      }) + "\n")
    };
  }
  return { profile, turns, sent, failures, connections, history };
}

test("an active thread with no visible input keeps its message through restart", async t => {
  const { profile, turns, history } = lab(t);
  const { state, save } = profile("one", "321");
  history.status = "active";
  await injectNext("one", { auto: true });
  assert.equal(turns.length, 0);
  const data = state();
  assert.equal(data.queue[0].status, "queued");
  data.queue[0].retryAfterAt = null;
  save(data);
  history.status = "idle";
  await injectNext("one", { auto: true });
  assert.equal(turns.length, 1);
});

for (const change of [{profile:"two"}, {thread_id:"two"}, {ws_url:"ws://127.0.0.1:19013"},
  {app_server_pid:0}, {started_at:"2026-01-02T00:00:00Z"}]) {
  test("a runtime change before submit defers: " + Object.keys(change)[0], async t => {
    const { profile, history, turns } = lab(t);
    const { state, runtime } = profile("one", "321");
    history.onRead = () => runtime(change);
    await injectNext("one", { auto: true });
    assert.equal(turns.length, 0);
    assert.equal(state().queue[0].status, "queued");
  });
}

test("a stale active record behind a completed turn does not block a resumed idle editor", async t => {
  const { profile, history, turns } = lab(t);
  profile("one", "321");
  history.stale = true;
  assert.equal((await injectNext("", { auto: true })).status, "delivered");
  assert.equal(turns.length, 1);
});

test("a replacement console during TLS cannot receive or redirect the old reply", async t => {
  const { profile, failures, sent } = lab(t);
  const { runtime, add, state, save } = profile("one", "321");
  await injectNext("one", { auto: true });
  add({ type: "task_complete", turn_id: "turn-1", last_agent_message: "private" });
  failures.push(() => runtime({thread_id:"two"}));
  assert.equal((await relayRepliesOnce()).delivered, 0);
  assert.equal(sent.length, 0);
  const data = state();
  assert.ok(data.pendingReplies[0].retryAfterAt);
  data.pendingReplies[0].retryAfterAt = null;
  save(data);
  assert.equal((await relayRepliesOnce()).delivered, 0);
  runtime({started_at:"2026-01-03T00:00:00Z"});
  assert.equal((await relayRepliesOnce()).delivered, 1);
  assert.equal(sent.length, 1);
});

for (const sender of ["321", "999"]) {
  test("active delivery is limited to configured sender IDs: " + sender, async t => {
    const { profile, history, turns } = lab(t);
    process.env.BLUN_TELEGRAM_STEER_SENDER_IDS = sender;
    const { state } = profile("one", "321");
    history.busy = true;
    history.status = "active";
    await injectNext("one", { auto: true });
    assert.equal(turns.length, 0);
    assert.equal(history.steers.length, sender === "321" ? 1 : 0);
    if (sender === "321") {
      assert.equal(history.steers[0].expectedTurnId, "editor");
      assert.equal(state().pendingReplies[0].clientUserMessageId, history.steers[0].clientUserMessageId);
    }
  });
}

test("wrong steering receipt cannot start a second turn or bind a reply", async t => {
  const { profile, history, turns } = lab(t);
  process.env.BLUN_TELEGRAM_STEER_SENDER_IDS = "321";
  const { state } = profile("one", "321");
  Object.assign(history, { busy: true, status: "active", receipt: "different" });
  await injectNext("one", { auto: true });
  await injectNext("one", { auto: true });
  assert.equal(history.steers.length, 1);
  assert.equal(turns.length, 0);
  assert.equal(state().pendingReplies.length, 0);
});

test("two verified corrections keep both receipts and reply once to the last DM", async t => {
  const { profile, history, sent } = lab(t);
  process.env.BLUN_TELEGRAM_STEER_SENDER_IDS = "321";
  const { state, save, add } = profile("one", "321");
  const data = state();
  data.queue.push({ ...data.queue[0], messageId: "62", text: "correction" });
  save(data);
  Object.assign(history, { busy: true, status: "active" });
  await injectNext("one", { auto: true });
  await injectNext("one", { auto: true });
  assert.equal(history.steers.length, 2);
  assert.equal(state().pendingReplies.length, 2);
  const items = history.steers.map(p => ({ type: "userMessage", clientId: p.clientUserMessageId }));
  const page = () => ({ result: { data: [{ id: "editor", itemsView: "full", status: "completed", items }] } });
  history.pages.push(page, page);
  add({ type: "task_complete", turn_id: "editor", last_agent_message: "done" });
  await relayRepliesOnce();
  await relayRepliesOnce();
  assert.deepEqual(sent.map(row => row.reply_to_message_id), [62]);
});

test("an explicitly enabled group bot can steer but cannot receive a mixed DM", async t => {
  const { profile, history, sent } = lab(t);
  process.env.BLUN_TELEGRAM_STEER_SENDER_IDS = "321,456";
  const { state, save, add } = profile("one", "321", "-65");
  const data = state();
  data.queue.push({ ...data.queue[0], chatId: "-65", chatType: "supergroup", senderIsBot: true,
    userId: "456", messageId: "62", text: "@SampleBot change task?" });
  save(data);
  Object.assign(history, { busy: true, status: "active" });
  await injectNext("one", { auto: true });
  await injectNext("one", { auto: true });
  assert.equal(history.steers.length, 2);
  const items = history.steers.map(p => ({ type: "userMessage", clientId: p.clientUserMessageId }));
  const page = () => ({ result: { data: [{ id: "editor", itemsView: "full", status: "completed", items }] } });
  history.pages.push(page, page);
  add({ type: "task_complete", turn_id: "editor", last_agent_message: "private" });
  await relayRepliesOnce();
  assert.equal(sent.length, 0);
});

test("a busy editor keeps the Telegram request queued", async t => {
  const { profile, history, turns } = lab(t);
  const { state } = profile("one", "321");
  history.busy = true;
  await injectNext("one", { auto: true });
  assert.equal(turns.length, 0);
  assert.equal(state().queue[0].status, "queued");
});

for (const mixed of [true, false]) {
  test("a matching turn with " + (mixed ? "mixed inputs" : "another input ID") + " stays local", async t => {
    const { profile, turns, sent, history } = lab(t);
    const { state, add } = profile("one", "321");
    await injectNext("one", { auto: true });
    const items = [{ type: "userMessage", clientId: "editor" }];
    if (mixed) items.unshift({ type: "userMessage", clientId: turns[0].clientUserMessageId });
    history.pages.push(() => ({ result: { data: [{ id: "turn-1", itemsView: "full", items }] } }));
    add({ type: "task_complete", turn_id: "turn-1", last_agent_message: "private editor" });
    await relayRepliesOnce();
    assert.equal(state().pendingReplies[0].deliveryError, "ambiguous_origin");
    await relayRepliesOnce();
    assert.equal(sent.length, 0);
  });
}

test("a failed lookup waits, then follows the cursor to verify the original input", async t => {
  const { profile, history, sent, turns } = lab(t);
  const { add } = profile("one", "321");
  await injectNext("one", { auto: true });
  add({ type: "task_complete", turn_id: "turn-1", last_agent_message: "answer" });
  history.pages.push(
    () => { throw Error("offline"); },
    () => ({ result: { data: [], nextCursor: "older" } }),
    params => {
      assert.equal(params.cursor, "older");
      return { result: { data: [{ id: "turn-1", itemsView: "full",
        items: [{ type: "userMessage", clientId: turns[0].clientUserMessageId }] }] } };
    }
  );
  assert.equal((await relayRepliesOnce()).delivered, 0);
  assert.equal(sent.length, 0);
  assert.equal((await relayRepliesOnce()).delivered, 1);
  assert.equal(sent.length, 1);
});

test("restart: a cold journal cannot hold a fresh receipt behind an old offset", async t => {
  const { profile, sent } = lab(t);
  const { state, save, add, session } = profile("one", "321");
  const data = state();
  data.queue.push({ ...data.queue[0], messageId: "62", text: "Second question?" });
  save(data);
  await injectNext("one", { auto: true });
  add({ type: "task_started", turn_id: "turn-1" });
  add({ type: "agent_message", phase: "final_answer", message: "old" });
  const padding = JSON.stringify({ type: "padding", text: "x".repeat(8192) }) + "\n";
  appendFileSync(session, padding.repeat(300));
  const before = state();
  before.replyOffsets[session] = 0;
  save(before);
  const start = performance.now();
  await injectNext("one", { auto: true });
  add({ type: "task_complete", turn_id: "turn-2", last_agent_message: "fresh" });
  await relayRepliesOnce();
  const elapsed = performance.now() - start;
  assert.deepEqual(sent.map(row => [row.reply_to_message_id, row.text]), [[62, "fresh"]]);
  assert.ok(elapsed < 5000);
  t.diagnostic("fresh receipt ms: " + Math.round(elapsed));
  for (let n = 0; n < 100 && sent.length < 2; n++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    await relayRepliesOnce();
  }
  await relayRepliesOnce();
  assert.deepEqual(sent.map(row => [row.reply_to_message_id, row.text]), [[62, "fresh"], [61, "old"]]);
});

test("a late abort wins over a cold final, and truncation invalidates the scan", async t => {
  const { session } = lab(t).profile("one", "321");
  const entry = { sessionPath: session, sessionOffset: 0, threadId: "one", turnId: "old" };
  t.after(() => retainPendingScans([]));
  const event = data => JSON.stringify({ type: "event_msg", payload: data }) + "\n";
  writeFileSync(session, event({ type: "task_started", turn_id: "old" }) +
    (" ".repeat(4095) + "\n").repeat(300) +
    event({ type: "agent_message", phase: "final_answer", message: "do not send" }));
  assert.equal(await readPendingSignals(entry), undefined);
  appendFileSync(session, event({ type: "turn_aborted", reason: "cancelled" }));
  let signals;
  for (let n = 0; n < 100 && !signals; n++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    signals = await readPendingSignals(entry);
  }
  assert.equal(signals.abort.reason, "cancelled");
  writeFileSync(session, event({ type: "task_complete", turn_id: "other", last_agent_message: "foreign" }));
  assert.equal(await readPendingSignals(entry), undefined);
});

test("a replaced journal never inherits cached signals from its predecessor", async t => {
  const { session, add } = lab(t).profile("one", "321");
  t.after(() => retainPendingScans([]));
  const entry = { sessionPath: session, sessionOffset: 0, threadId: "one", turnId: "old" };
  add({ type: "task_complete", turn_id: "old", last_agent_message: "previous" });
  appendFileSync(session, (" ".repeat(4095) + "\n").repeat(300));
  assert.equal(await readPendingSignals(entry), undefined);
  let found;
  for (let n = 0; n < 100 && !found; n++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    found = await readPendingSignals(entry);
  }
  assert.equal(found.complete.message, "previous");
  renameSync(session, session + ".previous");
  add({ type: "task_complete", turn_id: "new", last_agent_message: "next" });
  assert.equal(await readPendingSignals(entry), undefined);
});

test("a partial multibyte row is read from its own turn offset, once complete", async t => {
  const { session } = lab(t).profile("one", "321");
  const entry = { sessionPath: session, sessionOffset: 0, threadId: "one", turnId: "fresh" };
  const row = Buffer.from(JSON.stringify({ type: "event_msg",
    payload: { type: "task_complete", turn_id: "fresh", last_agent_message: "\u20ac" } }) + "\n");
  const split = row.indexOf(0xe2) + 1;
  writeFileSync(session, row.subarray(0, split));
  assert.equal(await readPendingSignals(entry), undefined);
  appendFileSync(session, row.subarray(split));
  assert.equal((await readPendingSignals(entry)).complete.message, "\u20ac");
});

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
