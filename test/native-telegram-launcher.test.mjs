import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";

const installedBin = process.env.CODEXLINK_TEST_INSTALLED_BIN;
const { checkManagedNativeTelegram, launchManagedNativeTelegram, replyManagedNativeTelegram } = await import(
  installedBin ? pathToFileURL(join(dirname(installedBin), "..", "telegram-plugin", "lib", "native-telegram-launcher.js")).href
    : "../telegram-plugin/lib/native-telegram-launcher.js"
);
const { createSenderAuthorizer } = await import(
  installedBin ? pathToFileURL(join(dirname(installedBin), "..", "telegram-plugin", "examples", "native-telegram-policy.mjs")).href
    : "../telegram-plugin/examples/native-telegram-policy.mjs"
);

const sqlite = await import("node:sqlite").catch(() => undefined);
const token = "12345:fixture_bot";
const threadId = "10000000-0000-4000-8000-000000000001";
const turnId = "01990000-0000-7000-8000-000000000001";
const updateId = 7;
const message = { chat: { id: -20, type: "supergroup", is_forum: false }, from: { id: 42, is_bot: false },
  text: "Synthetic prompt.", message_id: 31 };
const text = "Gr\u00fc\u00dfe: \u00c4, \u00d6, \u00dc, \u00df, \u{1f642}\nSecond line.";

function fixture(t, classifyResponse) {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-managed-test-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const digest = createHash("sha256").update(token).digest("hex");
  const marker = join(codexHome, "channels", "telegram-poller-locks", digest + ".native-only");
  const dbPath = join(codexHome, "channels", "codexlink-telegram-native", digest, "queue.sqlite");
  const stop = new AbortController();
  const opts = { codexHome, token, initialOffset: updateId, signal: stop.signal,
    dispatchEndpoint: "ws://127.0.0.1:8123", bindings: [{ scope: "group:-20", sessionId: threadId }],
    authorize: createSenderAuthorizer([[-20, [42]]]), classifyResponse };
  return {
    opts, stop, marker, dbPath,
    retire() { mkdirSync(dirname(marker), { recursive: true }); writeFileSync(marker, "", { flag: "wx" }); },
    attempt() {
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try { return db.prepare("SELECT message_id FROM outbound WHERE update_id = ?").get(updateId)?.message_id; }
      finally { db.close(); }
    }
  };
}

function makeClient() {
  return {
    request(method, { itemsView }) {
      if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
      if (method === "turn/start") return { result: { turn: { id: turnId, status: "inProgress" } } };
      assert.equal(method, "thread/turns/list");
      return { result: { data: [{ id: turnId, status: "completed", itemsView, items: itemsView === "full" ? [
        { type: "userMessage", content: [{ type: "text", text: message.text, text_elements: [] }] },
        { type: "agentMessage", phase: "final_answer", text: `  ${text.replace("\n", "\r\n")}  ` }
      ] : [] }] } };
    },
    close() {}
  };
}

const admittedPoll = { ok: true, json: () => ({ ok: true, result: [{ update_id: updateId, message }] }) };
const unexpected = () => { throw new Error("unexpected fixture call"); };
async function pollPending(_url, init) {
  if (JSON.parse(init.body).offset === updateId) return admittedPoll;
  await sleep(6000, undefined, { signal: init.signal });
  throw new Error("fixture dispatch did not stop");
}

test("managed readiness can be local-only and still fails closed if the marker or classifier is absent", async t => {
  const f = fixture(t, () => "response");
  await assert.rejects(checkManagedNativeTelegram(f.opts), { code: "TELEGRAM_NATIVE_RETIREMENT_REQUIRED" });
  f.retire();
  assert.equal(await checkManagedNativeTelegram(f.opts), "ready");
  await assert.rejects(checkManagedNativeTelegram({ ...f.opts, classifyResponse: undefined }), { code: "TELEGRAM_NATIVE_LAUNCH_CONFIG_INVALID" });
});

test("the managed queue advances the cursor without storing or dispatching denied senders", { skip: !sqlite, timeout: 10000 }, async t => {
  const f = fixture(t, unexpected);
  f.retire();
  const denied = [
    { ...message, from: { ...message.from, id: 43 } },
    { ...message, from: { ...message.from, is_bot: true } },
    { ...message, sender_chat: { id: -20 } },
    { ...message, chat: { ...message.chat, id: -21 } }
  ];
  await launchManagedNativeTelegram(f.opts, {
    makeClient: unexpected, sendFetcher: unexpected,
    pollFetcher(_url, init) {
      const { offset } = JSON.parse(init.body);
      if (offset === updateId) {
        return { ok: true, json: () => ({ ok: true, result: denied.map((message, index) => ({ update_id: updateId + index, message })) }) };
      }
      assert.equal(offset, updateId + denied.length);
      f.stop.abort();
      init.signal.throwIfAborted();
    }
  });
  const db = new sqlite.DatabaseSync(f.dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, updateId + denied.length);
    assert.equal(db.prepare("SELECT count(*) AS total FROM pending").get().total, 0);
  } finally { db.close(); }
});

test("launcher sends the exact UTF-8 bytes to the verified chat after reservation, without a reviewer", { skip: !sqlite, timeout: 10000 }, async t => {
  const received = [];
  const server = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const body = Buffer.concat(bytes);
    received.push({ url: req.url, body, contentType: req.headers["content-type"] });
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result: { message_id: 99, chat: { id: payload.chat_id }, text: payload.text } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const decisions = [];
  const f = fixture(t, (input, claim) => {
    assert.ok(Object.isFrozen(input) && Object.isFrozen(claim));
    assert.deepEqual(input, { source_text: message.text, target_text: text });
    assert.deepEqual(claim, { updateId, threadId, turnId });
    decisions.push(input.target_text);
    return "response";
  });
  f.retire();
  await launchManagedNativeTelegram(f.opts, {
    makeClient,
    async pollFetcher(_url, init) {
      if (JSON.parse(init.body).offset === updateId) return admittedPoll;
      while (!init.signal.aborted) {
        if (f.attempt() === 99) { f.stop.abort(); break; }
        await sleep(10);
      }
      init.signal.throwIfAborted();
    },
    sendFetcher(url, init) {
      assert.equal(url, `https://api.telegram.org/bot${token}/sendMessage`);
      assert.equal(init.redirect, "error");
      assert.equal(f.attempt(), null);
      return fetch(`http://127.0.0.1:${server.address().port}/sendMessage`, init);
    }
  });
  assert.equal(f.attempt(), 99);
  assert.deepEqual(decisions, [text, text]);
  assert.deepEqual(received, [{ url: "/sendMessage", body: Buffer.from(JSON.stringify({ chat_id: -20, text,
    link_preview_options: { is_disabled: true } }), "utf8"), contentType: "application/json" }]);
  const { initialOffset, signal, ...manual } = f.opts;
  assert.equal(await replyManagedNativeTelegram(manual, { updateId, confirmed: true }, {
    makeClient: unexpected, pollFetcher: unexpected, sendFetcher: unexpected
  }), "already-reserved");
});

test("translations, publication text and unknown tasks cannot use the ordinary reply path", { skip: !sqlite, timeout: 10000 }, async t => {
  let decision = "translation";
  const f = fixture(t, () => { setImmediate(() => f.stop.abort()); return decision; });
  f.retire();
  await launchManagedNativeTelegram(f.opts, { makeClient, sendFetcher: unexpected, pollFetcher: pollPending });
  assert.equal(f.attempt(), undefined);
  const { initialOffset, signal, ...manual } = f.opts;
  const revoked = { ...manual, authorize: createSenderAuthorizer([[-20, [43]]]) };
  assert.equal(await replyManagedNativeTelegram(revoked, { updateId, confirmed: true }, {
    makeClient: unexpected, pollFetcher: unexpected, sendFetcher: unexpected
  }), "blocked");
  assert.equal(f.attempt(), undefined);
  for (const kind of ["translation", "publication", undefined, true, { kind: "response" }]) {
    decision = kind;
    assert.equal(await replyManagedNativeTelegram(manual, { updateId, confirmed: true }, {
      makeClient, pollFetcher: unexpected, sendFetcher: unexpected
    }), "release-blocked");
    assert.equal(f.attempt(), undefined);
  }

  let classifications = 0;
  const changedPurpose = { ...manual, classifyResponse: () => ++classifications === 1 ? "response" : "publication" };
  assert.equal(await replyManagedNativeTelegram(changedPurpose, { updateId, confirmed: true }, {
    makeClient, pollFetcher: unexpected, sendFetcher: unexpected
  }), "unconfirmed");
  assert.equal(classifications, 2);
  assert.equal(f.attempt(), null);
  assert.equal(await replyManagedNativeTelegram(manual, { updateId, confirmed: true }, {
    makeClient: unexpected, pollFetcher: unexpected, sendFetcher: unexpected
  }), "already-reserved");
});

test("replacing the retirement marker stops the managed runner before reservation or send", { skip: !sqlite, timeout: 10000 }, async t => {
  const f = fixture(t, () => {
    rmSync(f.marker);
    writeFileSync(f.marker, "replaced", { flag: "wx" });
    return "response";
  });
  f.retire();
  let sends = 0;
  await assert.rejects(launchManagedNativeTelegram(f.opts, {
    makeClient, pollFetcher: pollPending, sendFetcher: () => { sends++; throw new Error("unexpected send"); }
  }), { code: "TELEGRAM_NATIVE_RETIREMENT_REQUIRED" });
  assert.equal(sends, 0);
  assert.equal(f.attempt(), undefined);
});
