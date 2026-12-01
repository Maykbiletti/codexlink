import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createNativeTelegramGuardDelivery } from "../telegram-plugin/lib/native-telegram-guard-service.js";
import { launchManagedNativeTelegram, replyManagedNativeTelegram } from "../telegram-plugin/lib/native-telegram-launcher.js";

const sqlite = await import("node:sqlite").catch(() => undefined);
const bot = "123456789:synthetic_not_a_real_bot";
const serviceToken = "synthetic-guard-auth";
const threadId = "10000000-0000-4000-8000-000000000001";
const turnId = "01990000-0000-7000-8000-000000000001";
const updateId = 7;
const message = { text: "Synthetic request.", chat: { id: -20, type: "group" }, message_id: 15 };
const exact = Object.freeze({ target_text: "A reviewed test.\nSecond line.", language: "en", content_type: "prose" });
const claim = Object.freeze({ updateId, threadId, turnId });
const agentId = "fixture-agent";
const config = { serviceToken, botToken: bot, language: "en", agentId, classifyResponse: () => "response" };
const blocked = { status: "BLOCK", valid: false };
const pass = fields => ({ status: "PASS", ...fields });
const sequence = ["health", "register_session_epoch", "prepare_response_review", "release", "authorize_delivery",
  "consume_delivery", "retire_session_epoch"];

async function guardServer(t, { isReady = true, consume = () => true, onRetire, override = () => undefined } = {}) {
  const calls = [], sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let input = "";
    socket.on("data", data => {
      input += data;
      if (!input.endsWith("\n")) return;
      const { service_token, ...req } = JSON.parse(input);
      assert.equal(service_token, serviceToken);
      calls.push(req);
      let out = override(req);
      if (out === "hang") return;
      out ??= ({
        health: () => ({ status: "ok", service: "blun-language-guard", isolated_key: true,
          self_test: { response_review_configured: isReady } }),
        register_session_epoch: () => pass({ registered: true }),
        prepare_response_review: () => pass({ review_context_token: "mock-review" }),
        release: () => pass({ release_allowed: true, release_token: "mock-release", response_review_sha256: "1".repeat(64) }),
        authorize_delivery: () => pass({ valid: true, delivery_grant: "mock-grant" }),
        consume_delivery: () => consume(req) ? pass({ valid: true }) : blocked,
        retire_session_epoch: () => pass({ retired: true })
      })[req.operation]();
      socket.end(JSON.stringify(out) + "\n");
      if (req.operation === "retire_session_epoch") onRetire?.();
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return { endpoint: `tcp:127.0.0.1:${server.address().port}`, calls };
}

function assertBound(calls) {
  const [, registered, prepared, released, authorized, consumed, retired] = calls;
  assert.deepEqual(calls.map(x => x.operation), sequence);
  assert.match(registered.session_id, /^[0-9a-f]{64}$/);
  assert.match(registered.session_epoch, /^[0-9a-f]{64}$/);
  for (const req of [prepared, released, authorized, consumed]) {
    assert.equal(req.session_epoch, registered.session_epoch);
    assert.equal(req.session_id, registered.session_id);
    assert.equal(req.agent_id, agentId);
    assert.equal(req.channel, "codexlink-telegram");
    assert.equal(req.task_kind, "response");
    for (const field of Object.keys(exact)) assert.equal(req[field], exact[field]);
  }
  assert.equal(released.review_context_token, "mock-review");
  assert.equal(authorized.release_token, "mock-release");
  assert.equal(consumed.delivery_grant, "mock-grant");
  assert.equal(consumed.source_sha256, createHash("sha256").update("").digest("hex"));
  assert.deepEqual(retired, { ...registered, operation: "retire_session_epoch" });
  for (const privateValue of [bot, threadId, turnId, message.text]) {
    assert.equal(JSON.stringify(calls).includes(privateValue), false);
  }
}

test("isolated guard issues a per-attempt review ticket and consumes a bound grant at most once", async t => {
  const { endpoint, calls } = await guardServer(t);
  const guard = createNativeTelegramGuardDelivery({ ...config, endpoint });
  await guard.checkReady();
  assert.equal(await guard.policy.prepareDelivery({ ...exact, language: "de-DE" }, claim), undefined);
  const permit = await guard.policy.prepareDelivery(exact, claim);
  assert.equal(await guard.policy.prepareDelivery(exact, claim), undefined);
  assert.deepEqual(await Promise.all([permit.consume(), permit.consume()]), [true, false]);
  await permit.close();
  await permit.close();
  assert.equal(await permit.consume(), false);
  assertBound(calls);
});

test("denied classification and review remain unsent; abort retires only that epoch", async t => {
  const stop = new AbortController();
  const { endpoint, calls } = await guardServer(t, { override(req) {
    if (req.operation === "release") { stop.abort(); return "hang"; }
  } });
  let taskKind = "translation";
  const guard = createNativeTelegramGuardDelivery({ ...config, endpoint, classifyResponse: () => taskKind });
  await guard.checkReady();
  assert.equal(await guard.policy.prepareDelivery(exact, claim), undefined);
  assert.deepEqual(calls.map(x => x.operation), ["health"]);
  taskKind = "response";
  assert.equal(await guard.policy.prepareDelivery(exact, claim, stop.signal), undefined);
  assert.deepEqual(calls.map(x => x.operation), sequence.filter(x => !["authorize_delivery", "consume_delivery"].includes(x)));
  assert.equal(calls[1].session_epoch, calls.at(-1).session_epoch);
});

function managed(t, endpoint) {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-managed-test-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const digest = createHash("sha256").update(bot).digest("hex");
  const marker = join(codexHome, "channels", "telegram-poller-locks", digest + ".native-only");
  const dbPath = join(codexHome, "channels", "codexlink-telegram-native", digest, "queue.sqlite");
  const stop = new AbortController();
  return {
    stop, opts: { codexHome, token: bot, initialOffset: updateId, signal: stop.signal,
      dispatchEndpoint: "ws://127.0.0.1:8123", bindings: [{ scope: "group:-20", sessionId: threadId }],
      authorize: () => true, guard: { ...config, endpoint } },
    retire() { mkdirSync(dirname(marker), { recursive: true }); writeFileSync(marker, "", { flag: "wx" }); },
    replaceMarker() { rmSync(marker); writeFileSync(marker, "foreign marker", { flag: "wx" }); },
    readReceipt() {
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try { return db.prepare("SELECT message_id FROM outbound WHERE update_id = ?").get(updateId)?.message_id; }
      finally { db.close(); }
    }
  };
}

test("a missing marker, unsafe guard endpoint or failed review readiness never polls", async t => {
  const { endpoint, calls } = await guardServer(t, { isReady: false });
  const f = managed(t, endpoint);
  let polls = 0;
  const opts = { pollFetcher() { polls++; } };
  await assert.rejects(launchManagedNativeTelegram(f.opts, opts), { code: "TELEGRAM_NATIVE_RETIREMENT_REQUIRED" });
  assert.deepEqual(calls, []);
  f.retire();
  await assert.rejects(launchManagedNativeTelegram({ ...f.opts, guard: { ...config, endpoint: "tcp:localhost:51234" } }, opts),
    { code: "TELEGRAM_GUARD_CONFIG_INVALID" });
  await assert.rejects(launchManagedNativeTelegram(f.opts, opts), { code: "TELEGRAM_GUARD_NOT_READY" });
  assert.equal(polls, 0);
});

test("the launcher does not acquire or poll after a marker change during guard readiness", async t => {
  let f;
  const { endpoint, calls } = await guardServer(t, { override(req) {
    if (req.operation === "health") f.replaceMarker();
  } });
  f = managed(t, endpoint);
  f.retire();
  let polls = 0;
  await assert.rejects(launchManagedNativeTelegram(f.opts, { pollFetcher() { polls++; } }),
    { code: "TELEGRAM_NATIVE_RETIREMENT_REQUIRED" });
  assert.equal(polls, 0);
  assert.deepEqual(calls.map(x => x.operation), ["health"]);
});

for (const allowConsume of [true, false]) {
  test(`managed queue stores its attempt before consuming the grant (grant ${allowConsume ? "accepted" : "denied"})`,
    { skip: !sqlite, timeout: 10000 }, async t => {
      let f;
      const { endpoint, calls } = await guardServer(t, {
        consume() { assert.equal(f.readReceipt(), null); return allowConsume; },
        onRetire() { f.stop.abort(); }
      });
      f = managed(t, endpoint);
      f.retire();
      const sent = [];
      await launchManagedNativeTelegram(f.opts, {
        makeClient: () => ({
          request(method, { itemsView }) {
            if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
            if (method === "turn/start") return { result: { turn: { id: turnId, status: "inProgress" } } };
            assert.equal(method, "thread/turns/list");
            return { result: { data: [{ id: turnId, status: "completed", itemsView, items: itemsView === "full" ? [
              { type: "userMessage", content: [{ type: "text", text: message.text, text_elements: [] }] },
              { type: "agentMessage", phase: "final_answer", text: "  A reviewed test.\r\nSecond line.\r\n" }
            ] : [] }] } };
          },
          close() {}
        }),
        async pollFetcher(_url, init) {
          if (JSON.parse(init.body).offset === updateId) {
            return { ok: true, json: () => ({ ok: true, result: [{ update_id: updateId, message }] }) };
          }
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", reject, { once: true });
          });
        },
        async sendFetcher(_url, init) {
          assert.equal(calls.at(-1).operation, "consume_delivery");
          const payload = JSON.parse(init.body);
          assert.equal(payload.text, exact.target_text);
          assert.equal(payload.chat_id, message.chat.id);
          sent.push(payload);
          return { ok: true, json: () => ({ ok: true, result: {
            message_id: 99, chat: { id: payload.chat_id }, text: payload.text
          } }) };
        }
      });
      assertBound(calls);
      assert.equal(sent.length, Number(allowConsume));
      assert.equal(f.readReceipt(), allowConsume ? 99 : null);
      const { initialOffset, signal, ...manual } = f.opts;
      const unexpected = () => assert.fail("reserved manual reply must not send, poll or read the turn");
      assert.equal(await replyManagedNativeTelegram(manual, { updateId, confirmed: true }, {
        makeClient: unexpected, pollFetcher: unexpected, sendFetcher: unexpected
      }), "already-reserved");
    });
}
