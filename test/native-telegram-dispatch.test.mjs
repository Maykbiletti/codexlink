import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppServerClient } from "../telegram-plugin/lib/app-server-client.js";
import { createNativeTelegramDispatcher } from "../telegram-plugin/lib/native-telegram-dispatch.js";
import { runNativeTelegramQueue, withNativeTelegramQueueMaintenance } from "../telegram-plugin/lib/native-telegram-queue.js";
import { createNativeTelegramRouter } from "../telegram-plugin/lib/native-telegram-routing.js";
import { inspectNativeTelegramRecovery, releaseNativeTelegramStaleLease } from "../telegram-plugin/lib/native-telegram-lease.js";

const dm = "10000000-0000-4000-8000-000000000001";
const group = "10000000-0000-4000-8000-000000000002";
const turn = "01990000-0000-7000-8000-000000000001";
const token = "123456789:synthetic_token_not_a_real_bot";
const endpoint = "ws://127.0.0.1:8123";
const bindings = [{ scope: "dm:12", sessionId: dm }, { scope: "group:-50", sessionId: group }];
const router = createNativeTelegramRouter(bindings);
const direct = { chat: { id: 12, type: "private" }, message_id: 31, text: "dm fixture" };
const shared = { chat: { id: -50, type: "supergroup" }, message_id: 32, text: "group fixture" };
const row = (message = direct, updateId = 7) => ({ state: "queued", route: { ...router.resolve(message).route }, message, updateId });
const accepted = { result: { turn: { id: turn, status: "inProgress" } } };
const conflict = async () => ({ status: 409 });

function bridge({ read = id => ({ result: { thread: { id, status: { type: "idle" } } } }), start = () => accepted,
  authorize = () => true, failStore } = {}) {
  const calls = [];
  const events = [];
  const receipts = new Map();
  const makeClient = url => {
    assert.equal(url, endpoint);
    return {
      async request(method, params) {
        calls.push([method, params]);
        events.push(method);
        if (method === "thread/read") return read(params.threadId);
        assert.equal(method, "turn/start");
        return start(params);
      },
      async close() { events.push("close"); }
    };
  };
  const receiptStore = {
    reserve({ updateId, threadId }) {
      events.push("reserve");
      if (failStore === "reserve") throw Object.assign(new Error("synthetic private path"), { code: "TELEGRAM_QUEUE_FILE_CHANGED" });
      if (receipts.has(updateId)) return false;
      receipts.set(updateId, { threadId });
      return true;
    },
    complete({ updateId, threadId, turnId }) {
      if (failStore === "complete") throw new Error("synthetic private path");
      assert.deepEqual(receipts.get(updateId), { threadId });
      receipts.set(updateId, { threadId, turnId });
      events.push("complete");
      return true;
    }
  };
  const dispatch = createNativeTelegramDispatcher({ router, endpoint, makeClient, receiptStore, authorize });
  return { calls, events, receipts, makeClient, dispatch };
}

test("dispatches only current authorized text to its exact DM or group thread, after a durable reservation", async () => {
  const { dispatch, calls, events, receipts } = bridge();
  assert.equal(await dispatch(row()), "submitted");
  assert.equal(await dispatch(row(shared, 8)), "submitted");
  assert.deepEqual(events, ["thread/read", "reserve", "turn/start", "complete", "close",
    "thread/read", "reserve", "turn/start", "complete", "close"]);
  for (const [index, [threadId, text]] of [[dm, direct.text], [group, shared.text]].entries()) {
    assert.deepEqual(calls[index * 2], ["thread/read", { threadId, includeTurns: false }]);
    assert.deepEqual(calls[index * 2 + 1], ["turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }]);
  }
  assert.deepEqual([...receipts.values()], [{ threadId: dm, turnId: turn }, { threadId: group, turnId: turn }]);
});

test("blocks unsupported rows and current authorization failures without contacting Codex", async () => {
  const { dispatch, calls } = bridge({ authorize: () => false });
  assert.equal(await dispatch(row()), "blocked");
  const ordinary = bridge();
  assert.equal(await ordinary.dispatch({ ...row(), state: "blocked" }), "blocked");
  assert.equal(await ordinary.dispatch({ ...row(), route: row(shared).route }), "blocked");
  assert.equal(await ordinary.dispatch(row({ ...direct, photo: [{ file_id: "fixture" }] })), "unsupported");
  assert.equal(await ordinary.dispatch(row({ ...direct, text: " " })), "unsupported");
  assert.deepEqual([...calls, ...ordinary.calls], []);
});

test("does not reserve or start on a busy, unloaded, or mismatched thread", async () => {
  for (const type of ["active", "notLoaded", "systemError", "unknown", "idle"]) {
    const adapter = bridge({ read: id => ({ result: { thread: { id: type === "idle" ? group : id, status: { type } } } }) });
    const status = type === "active" || type === "notLoaded" ? "waiting" : "unavailable";
    assert.equal(await adapter.dispatch(row()), status);
    assert.deepEqual(adapter.events, ["thread/read", "close"]);
  }
});

test("does not send a second turn after an uncertain RPC result", async () => {
  for (const start of [() => { throw new Error("transport closed after write"); }, () => ({ result: { turn: { id: "broken" } } })]) {
    const { dispatch, calls, receipts } = bridge({ start });
    assert.equal(await dispatch(row()), "unconfirmed");
    assert.equal(await dispatch(row()), "already-reserved");
    assert.equal(calls.filter(([method]) => method === "turn/start").length, 1);
    assert.deepEqual(receipts.get(7), { threadId: dm });
  }
});

test("receipt-store faults stop dispatch and expose only a fixed queue code", async () => {
  for (const [failStore, code, starts] of [
    ["reserve", "TELEGRAM_QUEUE_FILE_CHANGED", 0], ["complete", "TELEGRAM_QUEUE_RECEIPT_WRITE_FAILED", 1]
  ]) {
    const { dispatch, calls, events } = bridge({ failStore });
    await assert.rejects(dispatch(row()), { code, message: code });
    assert.equal(calls.filter(([method]) => method === "turn/start").length, starts);
    assert.equal(events.at(-1), "close");
  }
});

test("requires a literal loopback websocket endpoint with an explicit valid port", () => {
  for (const url of ["https://127.0.0.1:8123", "ws://localhost:8123", "ws://2130706433:8123",
    "ws://127.0.0.1", "ws://127.0.0.1:65536", "ws://127.0.0.1:8123/other", "ws://u@127.0.0.1:8123"]) {
    assert.throws(() => createNativeTelegramDispatcher({ router, endpoint: url, makeClient() {}, receiptStore: {
      reserve() {}, complete() {}
    }, authorize() {} }), { code: "TELEGRAM_DISPATCH_ENDPOINT_INVALID" });
  }
});

test("App Server client does not reconnect for a guarded start and clears pending requests on synchronous send failure", async t => {
  let sockets = 0;
  const methods = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      sockets++;
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(encoded) {
      const { id, method } = JSON.parse(encoded);
      methods.push(method);
      if (method === "throw") throw new Error("synthetic send failure");
      if (id !== undefined) queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ id, result: {} })
      })));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", { value: Socket, configurable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", original));
  const client = new AppServerClient(endpoint);
  await client.request("thread/read");
  await assert.rejects(client.request("throw"), /synthetic send failure/);
  assert.equal(client.pending.size, 0);
  client.socket.close();
  await assert.rejects(client.request("turn/start", {}, { requireConnected: true }), /closed before request/);
  assert.equal(sockets, 1);
  assert.deepEqual(methods, ["initialize", "initialized", "thread/read", "throw"]);
  await client.close();
});

const sqlite = await import("node:sqlite").catch(() => undefined);
const digest = createHash("sha256").update(token).digest("hex");
const queueFile = home => join(home, "channels", "codexlink-telegram-native", digest, "queue.sqlite");
const database = (home, visit) => {
  const db = new sqlite.DatabaseSync(queueFile(home), { readOnly: true });
  try { return visit(db); } finally { db.close(); }
};

test("queue runner dispatches persisted rows in their own sessions and keeps an uncertain claim across reopen", { skip: !sqlite }, async t => {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-dispatch-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const updates = [{ update_id: 7, message: direct }, { update_id: 8, message: { ...direct, text: "later DM" } },
    { update_id: 9, message: shared }];
  const fetcher = async (_url, req) => JSON.parse(req.body).offset === 7
    ? { status: 200, ok: true, json: async () => ({ ok: true, result: updates }) }
    : conflict();
  const opts = { codexHome, token, bindings, authorize: () => true };
  // An existing ingress-only store must be upgradeable without losing rows.
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher }), { code: "TELEGRAM_POLLER_CONFLICT" });
  const { makeClient, calls } = bridge({ start({ threadId }) {
    if (threadId === dm) throw new Error("lost result");
    return accepted;
  } });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(runNativeTelegramQueue({ ...opts, fetcher: conflict, dispatchEndpoint: endpoint }, { makeClient }),
      { code: "TELEGRAM_POLLER_CONFLICT" });
  }
  assert.deepEqual(calls.filter(([method]) => method === "turn/start").map(([, p]) => [p.threadId, p.input[0].text]),
    [[dm, direct.text], [group, shared.text]]);
  database(codexHome, db => {
    assert.deepEqual(db.prepare("SELECT update_id, thread_id, turn_id FROM delivery ORDER BY update_id").all().map(row => [...Object.values(row)]),
      [[7, dm, null], [9, group, turn]]);
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 10);
  });
  await withNativeTelegramQueueMaintenance(opts, { readOnly: false }, queue => {
    const snapshot = queue.snapshot();
    assert.equal(queue.clearPending(snapshot.offset, snapshot.count), 3);
  });
  database(codexHome, db => {
    assert.equal(db.prepare("SELECT count(*) AS count FROM delivery").get().count, 0);
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 10);
  });
});

test("malformed persisted payload stops the runner without exposing the payload or polling", { skip: !sqlite }, async t => {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-dispatch-corrupt-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const opts = { codexHome, token, bindings, authorize: () => true };
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 8, fetcher: conflict }),
    { code: "TELEGRAM_POLLER_CONFLICT" });
  const db = new sqlite.DatabaseSync(queueFile(codexHome));
  try { db.prepare("INSERT INTO pending VALUES (7, ?, 0)").run("Private synthetic fixture; invalid JSON"); }
  finally { db.close(); }
  await assert.rejects(runNativeTelegramQueue({ ...opts, dispatchEndpoint: endpoint,
    fetcher: () => assert.fail("integrity failure should prevent polling")
  }, { makeClient: () => assert.fail("unverified entry should not reach Codex") }),
  { code: "TELEGRAM_QUEUE_STATE_INVALID", message: "TELEGRAM_QUEUE_STATE_INVALID" });
});

for (const stage of ["before-reservation", "after-reservation", "after-acceptance"]) {
  test(`hard exit ${stage} cannot start a second turn after reopening the native queue`, { skip: !sqlite }, async t => {
    const codexHome = mkdtempSync(join(tmpdir(), "codexlink-dispatch-crash-"));
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));
    const opts = { codexHome, token, bindings, dispatchEndpoint: endpoint };
    const queueUrl = new URL("../telegram-plugin/lib/native-telegram-queue.js", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { runNativeTelegramQueue } from ${JSON.stringify(queueUrl)};
      await runNativeTelegramQueue({
        ...${JSON.stringify({ token, bindings, dispatchEndpoint: endpoint })}, codexHome: process.env.TEST_HOME,
        initialOffset: 7, authorize: () => true,
        fetcher: async (_url, request) => {
          if (JSON.parse(request.body).offset !== 7) {
            await new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
            return { status: 409 };
          }
          return { status: 200, ok: true, json: async () => ({ ok: true, result: [
            ${JSON.stringify({ update_id: 7, message: direct })}
          ] }) };
        }
      }, { makeClient: () => ({ request(method, { threadId }) {
        if (method === "thread/read") {
          if (process.env.TEST_STAGE === "before-reservation") process.exit(79);
          return { result: { thread: { id: threadId, status: { type: "idle" } } } };
        }
        if (process.env.TEST_STAGE === "after-reservation") process.exit(79);
        return { result: { turn: { get id() { process.exit(79); } } } };
      }, close() {} }) });
    `], { env: { ...process.env, TEST_HOME: codexHome, TEST_STAGE: stage }, encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 79, child.stderr);
    const hasReservation = stage !== "before-reservation";
    database(codexHome, db => {
      assert.equal(db.prepare("SELECT count(*) AS count FROM delivery").get().count, Number(hasReservation));
      assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 8);
    });
    const permit = inspectNativeTelegramRecovery(opts);
    releaseNativeTelegramStaleLease(permit, { confirmed: true });
    const { makeClient, calls } = bridge();
    await assert.rejects(runNativeTelegramQueue({ ...opts, authorize: () => true, fetcher: conflict }, { makeClient }),
      { code: "TELEGRAM_POLLER_CONFLICT" });
    assert.equal(calls.filter(([method]) => method === "turn/start").length, Number(!hasReservation));
  });
}
