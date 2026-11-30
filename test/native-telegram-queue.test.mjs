import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runNativeTelegramQueue } from "../telegram-plugin/lib/native-telegram-queue.js";
import { createNativeTelegramRouter } from "../telegram-plugin/lib/native-telegram-routing.js";
import { inspectNativeTelegramRecovery, releaseNativeTelegramStaleLease } from "../telegram-plugin/lib/native-telegram-lease.js";

const sqlite = await import("node:sqlite").catch(() => undefined);
const token = "123456789:synthetic_token_not_a_real_bot";
const botDigest = createHash("sha256").update(token).digest("hex");
const sessionId = "10000000-0000-4000-8000-000000000001";
const bindings = [{ scope: "dm:12", sessionId }];
const updates = [
  { update_id: 7, message: { chat: { id: 12, type: "private" }, message_id: 31, text: "private fixture",
    reply_to_message: { message_id: 30, text: "quoted fixture" },
    document: { file_id: "synthetic_file", file_name: "fixture.txt", thumbnail: { file_id: "nested fixture" } }
  } },
  { update_id: 8, message: { chat: { id: 13, type: "private" }, message_id: 32, text: "denied fixture" } }
];

function fixture(t) {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-native-queue-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  return { codexHome, token, bindings, authorize: message => message.chat.id === 12 };
}

const queuePath = opts => join(opts.codexHome, "channels", "codexlink-telegram-native", botDigest, "queue.sqlite");
const conflict = async () => ({ status: 409 });
const record = (opts, read) => {
  const db = new sqlite.DatabaseSync(queuePath(opts), { readOnly: true });
  try { return read(db); } finally { db.close(); }
};

test("durable native queue resumes without copying denied content or confirming a message twice", { skip: !sqlite }, async t => {
  const opts = fixture(t);
  const sentOffsets = [];
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: async (_url, request) => {
    const offset = JSON.parse(request.body).offset;
    sentOffsets.push(offset);
    if (offset === 7) return { status: 200, ok: true, json: async () => ({ ok: true, result: updates }) };
    return conflict();
  } }), { code: "TELEGRAM_POLLER_CONFLICT" });
  await assert.rejects(runNativeTelegramQueue({ ...opts, fetcher: async (_url, request) => {
    sentOffsets.push(JSON.parse(request.body).offset);
    return conflict();
  } }), { code: "TELEGRAM_POLLER_CONFLICT" });
  assert.deepEqual(sentOffsets, [7, 9, 9]);
  record(opts, db => {
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 9);
    const rows = db.prepare("SELECT update_id, payload FROM pending").all();
    assert.deepEqual(rows.map(row => row.update_id), [7]);
    const stored = JSON.parse(rows[0].payload);
    assert.equal(stored.route.sessionId, sessionId);
    assert.deepEqual(stored.message.reply_to_message, { message_id: 30 });
    assert.deepEqual(stored.message.document, { file_id: "synthetic_file", file_name: "fixture.txt" });
    assert.ok(!rows[0].payload.includes(token));
    assert.ok(!rows[0].payload.includes("quoted fixture"));
  });
});

test("ingress keeps blocked updates blocked after projection and preserves supported file references only", { skip: !sqlite }, async t => {
  const opts = fixture(t);
  const input = [
    { update_id: 7, message: { ...updates[0].message, business_connection_id: "synthetic" } },
    ...["voice", "audio", "video_note", "sticker"].map((kind, index) => ({
      update_id: 8 + index,
      message: { chat: { id: 12, type: "private" }, message_id: 9 + index, [kind]: { file_id: kind, thumbnail: { file_id: "nested fixture" } } }
    }))
  ];
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: async (_url, req) => {
    if (JSON.parse(req.body).offset !== 7) return conflict();
    return { status: 200, ok: true, json: async () => ({ ok: true, result: input }) };
  } }), { code: "TELEGRAM_POLLER_CONFLICT" });
  const router = createNativeTelegramRouter(bindings);
  record(opts, db => {
    const [blocked, ...rest] = db.prepare("SELECT payload FROM pending ORDER BY update_id").all().map(row => JSON.parse(row.payload));
    assert.equal(blocked.message.business_connection_id, undefined);
    assert.equal(router.resolve(blocked.message).route.sessionId, sessionId);
    assert.equal(router.restoreQueued(blocked).route, null);
    for (const [index, kind] of ["voice", "audio", "video_note", "sticker"].entries()) {
      assert.deepEqual(rest[index].message[kind], { file_id: kind });
      assert.equal(router.restoreQueued(rest[index]).route.sessionId, sessionId);
    }
  });
});

test("if inserting a pending row fails, the cursor update rolls back too", { skip: !sqlite }, async t => {
  const opts = fixture(t);
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: conflict }), { code: "TELEGRAM_POLLER_CONFLICT" });
  const db = new sqlite.DatabaseSync(queuePath(opts));
  try { db.prepare("INSERT INTO pending VALUES (7, ?, 0)").run("existing fixture"); } finally { db.close(); }
  let fetches = 0;
  await assert.rejects(runNativeTelegramQueue({ ...opts, fetcher: async () => ++fetches === 1
    ? { status: 200, ok: true, json: async () => ({ ok: true, result: [updates[0]] }) }
    : conflict()
  }), { code: "TELEGRAM_INGRESS_COMMIT_FAILED" });
  assert.equal(fetches, 1);
  record(opts, reopened => {
    assert.equal(reopened.prepare("SELECT next_offset FROM cursor").get().next_offset, 7);
    assert.equal(reopened.prepare("SELECT payload FROM pending").get().payload, "existing fixture");
  });
});

for (const stage of ["before-commit", "after-commit"]) {
  test(`hard exit ${stage} keeps the cursor and pending row consistent; automatic takeover is blocked`, { skip: !sqlite }, async t => {
    const opts = fixture(t);
    const queueUrl = new URL("../telegram-plugin/lib/native-telegram-queue.js", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { runNativeTelegramQueue } from ${JSON.stringify(queueUrl)};
      const { token, bindings } = ${JSON.stringify(opts)};
      await runNativeTelegramQueue({ codexHome: process.env.TEST_HOME, token, bindings, initialOffset: 7,
        authorize() { if (process.env.TEST_STAGE === "before-commit") process.exit(79); return true; },
        fetcher: async (_url, req) => {
          if (JSON.parse(req.body).offset === 8) process.exit(79);
          return { status: 200, ok: true, json: async () => ({ ok: true, result: ${JSON.stringify([updates[0]])} }) };
        }
      });
    `], { env: { ...process.env, TEST_HOME: opts.codexHome, TEST_STAGE: stage }, encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 79, child.stderr);
    const committed = stage === "after-commit";
    record(opts, db => {
      assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, committed ? 8 : 7);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending").get().count, committed ? 1 : 0);
    });
    await assert.rejects(runNativeTelegramQueue({ ...opts, fetcher: () => assert.fail("stale lock must prevent all polling") }), {
      code: "TELEGRAM_POLLER_LOCKED"
    });
    const permit = inspectNativeTelegramRecovery(opts);
    assert.equal(permit.ownerPid, child.pid);
    releaseNativeTelegramStaleLease(permit, { confirmed: true });
    const offsets = [];
    await assert.rejects(runNativeTelegramQueue({ ...opts, fetcher: async (_url, req) => {
      const { offset } = JSON.parse(req.body);
      offsets.push(offset);
      if (offset >= 8) return conflict();
      return { status: 200, ok: true, json: async () => ({ ok: true, result: [updates[0]] }) };
    } }), { code: "TELEGRAM_POLLER_CONFLICT" });
    assert.deepEqual(offsets, committed ? [8] : [7, 8]);
    record(opts, db => {
      assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 8);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending").get().count, 1);
    });
  });
}

test("resume never initializes a missing queue and initialize never overwrites it", { skip: !sqlite }, async t => {
  const opts = fixture(t);
  const neverFetch = () => assert.fail("invalid queue state must not fetch");
  await assert.rejects(runNativeTelegramQueue({ ...opts, fetcher: neverFetch }), { code: "TELEGRAM_INGRESS_OFFSET_READ_FAILED" });
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: conflict }), { code: "TELEGRAM_POLLER_CONFLICT" });
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 0, fetcher: neverFetch }), { code: "TELEGRAM_INGRESS_OFFSET_READ_FAILED" });
  assert.equal(record(opts, db => db.prepare("SELECT next_offset FROM cursor").get().next_offset), 7);
});

test("an unexpected SQLite sidecar prevents the commit without altering the queue", { skip: !sqlite }, async t => {
  const opts = fixture(t);
  const sidecar = `${queuePath(opts)}-wal`;
  let fetched = 0;
  await assert.rejects(runNativeTelegramQueue({ ...opts, initialOffset: 7, fetcher: async () => {
    if (++fetched > 1) return conflict();
    writeFileSync(sidecar, "unrelated fixture", { flag: "wx" });
    return { status: 200, ok: true, json: async () => ({ ok: true, result: updates }) };
  } }), { code: "TELEGRAM_INGRESS_COMMIT_FAILED" });
  assert.equal(fetched, 1);
  assert.equal(readFileSync(sidecar, "utf8"), "unrelated fixture");
  rmSync(sidecar);
  record(opts, db => {
    assert.equal(db.prepare("SELECT next_offset FROM cursor").get().next_offset, 7);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending").get().count, 0);
  });
});
