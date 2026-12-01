import assert from "node:assert/strict";
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runNativeTelegramIngress } from "../telegram-plugin/lib/native-telegram-ingress.js";
import { withNativeTelegramPoller } from "../telegram-plugin/lib/native-telegram-poller.js";

const token = "123456789:synthetic_token_not_a_real_bot";
const dmSession = "10000000-0000-4000-8000-000000000001";
const groupSession = "10000000-0000-4000-8000-000000000002";
const bindings = [{ scope: "dm:12", sessionId: dmSession }, { scope: "group:-34", sessionId: groupSession }];
const batch = [
  { update_id: 7, message: { chat: { id: 12, type: "private" }, message_id: 31, text: "private fixture" } },
  { update_id: 8, message: { chat: { id: -34, type: "supergroup" }, message_id: 32, text: "group fixture", message_thread_id: 12 } },
  { update_id: 9, message: { chat: { id: -99, type: "supergroup" }, message_id: 33, text: "unbound fixture" } },
  { update_id: 10, message: { chat: { id: 13, type: "private" }, message_id: 34, text: "denied fixture" } },
  { update_id: 11, edited_message: { chat: { id: 12, type: "private" }, message_id: 31, text: "edit fixture" } }
];
const success = result => ({ status: 200, ok: true, json: async () => ({ ok: true, result }) });

function fixture(t) {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-native-ingress-"));
  const filename = join(codexHome, "fixture-inbox.json");
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const read = () => existsSync(filename) ? JSON.parse(readFileSync(filename, "utf8")) : { offset: 0, entries: [] };
  const commit = ({ expectedOffset, nextOffset, entry }) => {
    const snapshot = read();
    assert.equal(snapshot.offset, expectedOffset);
    if (entry !== undefined) snapshot.entries.push(entry);
    snapshot.offset = nextOffset;
    const fd = openSync(`${filename}.new`, "wx");
    try { writeFileSync(fd, JSON.stringify(snapshot)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(`${filename}.new`, filename);
    return nextOffset;
  };
  return { codexHome, read, commit };
}

test("the queue owns the cursor; restart resumes from the last committed update without changing scopes", async t => {
  const vars = fixture(t);
  const controller = new AbortController();
  const sentOffsets = [];
  const options = {
    token, codexHome: vars.codexHome, bindings,
    readOffset: () => vars.read().offset,
    authorize: message => message.chat.id !== 13,
    fetcher: async (_target, request) => {
      const { offset } = JSON.parse(request.body);
      sentOffsets.push(offset);
      if (offset > batch.at(-1).update_id) controller.abort();
      return success(batch.filter(update => update.update_id >= offset));
    }
  };

  await assert.rejects(runNativeTelegramIngress({ ...options, commitUpdate: input => {
    if (input.nextOffset === 9) throw new Error("synthetic disk failure");
    return vars.commit(input);
  } }), { code: "TELEGRAM_INGRESS_COMMIT_FAILED" });
  assert.equal(vars.read().offset, 8);
  assert.deepEqual(vars.read().entries.map(value => value.updateId), [7]);

  await runNativeTelegramIngress({ ...options, commitUpdate: vars.commit, signal: controller.signal });
  assert.deepEqual(sentOffsets, [0, 8, 12]);
  const persisted = vars.read();
  assert.equal(persisted.offset, 12);
  assert.deepEqual(persisted.entries.map(value => [value.updateId, value.state, value.route?.sessionId]), [
    [7, "queued", dmSession], [8, "queued", groupSession], [9, "blocked", undefined]
  ]);
  assert.equal(persisted.entries[1].route.telegramThreadId, undefined);
  assert.equal(persisted.entries[2].reason, "unbound-chat");
  assert.ok(!JSON.stringify(persisted).includes("denied fixture"));
  assert.ok(!JSON.stringify(persisted).includes("edit fixture"));
});

test("a valid Telegram wait keeps the polling lease and reuses the same cursor", async t => {
  const { codexHome } = fixture(t);
  const controller = new AbortController();
  const steps = [];
  await runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 6, signal: controller.signal,
    authorize: () => false, commitUpdate: () => assert.fail("retry must not touch the queue"),
    fetcher: async (_target, request) => {
      steps.push(JSON.parse(request.body).offset);
      if (steps.length === 3) { controller.abort(); return success([]); }
      return { status: 429, ok: false, json: async () => ({ parameters: { retry_after: 7 } }) };
    }
  }, { wait: async (ms, signal) => {
    assert.equal(signal, controller.signal);
    await assert.rejects(withNativeTelegramPoller({ codexHome, token }, () => assert.fail("lease must be held during wait")), {
      code: "TELEGRAM_POLLER_LOCKED"
    });
    steps.push(ms);
  } });
  assert.deepEqual(steps, [6, 7000, 6]);
});

test("dispatch wakes after commit and retries while the same long poll is still open", { timeout: 5000 }, async t => {
  const { codexHome, read, commit } = fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const secondPoll = Promise.withResolvers();
  const visited = [];
  let polls = 0;
  await runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => read().offset,
    authorize: () => true, signal: controller.signal, commitUpdate: commit,
    fetcher: async (_target, request) => {
      assert.equal(JSON.parse(request.body).timeout, 25);
      if (++polls === 1) return success([batch[0]]);
      secondPoll.resolve();
      await new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
      return success([]);
    },
    async dispatchPending() {
      visited.push(read().offset);
      if (visited.length < 3) return;
      await secondPoll.promise;
      assert.equal(polls, 2);
      controller.abort();
    }
  }, { waitForDispatch: async (_ms, signal) => {
    await secondPoll.promise;
    signal.throwIfAborted();
  } });
  assert.deepEqual(visited, [0, 8, 8]);
});

test("a dispatch integrity failure cancels the long poll before closing the store or freeing the lease", { timeout: 5000 }, async t => {
  const { codexHome } = fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const polling = Promise.withResolvers();
  const events = [];
  const error = Object.assign(new Error("TELEGRAM_QUEUE_FILE_CHANGED"), { code: "TELEGRAM_QUEUE_FILE_CHANGED" });
  const running = runNativeTelegramIngress({ codexHome, token, bindings, signal: controller.signal, readOffset: () => 6,
    authorize: () => true, commitUpdate: () => assert.fail("no update can commit"),
    fetcher: async (_target, request) => {
      events.push("poll");
      polling.resolve();
      await new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
      events.push("abort");
      return success([]);
    },
    async dispatchPending() {
      if (events.length === 0) return;
      throw error;
    }
  }, {
    waitForDispatch: async () => polling.promise,
    closeStore: async () => {
      events.push("close");
      await assert.rejects(withNativeTelegramPoller({ codexHome, token }, () => assert.fail("lease released too early")), {
        code: "TELEGRAM_POLLER_LOCKED"
      });
    }
  });
  await assert.rejects(running, { code: error.code });
  assert.deepEqual(events, ["poll", "abort", "close"]);
  await withNativeTelegramPoller({ codexHome, token }, () => {});
});

test("a malformed rate-limit delay does not trigger a retry or advance the durable cursor", async t => {
  const { codexHome } = fixture(t);
  let fetches = 0;
  await assert.rejects(runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 6,
    authorize: () => false, commitUpdate: () => assert.fail("no update can commit"),
    fetcher: async () => {
      fetches++;
      return { status: 429, ok: false, json: async () => ({ parameters: { retry_after: "5" } }) };
    }
  }, { wait: () => assert.fail("invalid wait must not retry") }), { code: "TELEGRAM_POLL_RATE_LIMITED" });
  assert.equal(fetches, 1);
});

test("an unconfirmed commit never triggers a request with an advanced offset", async t => {
  const { codexHome } = fixture(t);
  const requested = [];
  await assert.rejects(runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 7,
    authorize: () => true,
    commitUpdate: ({ expectedOffset }) => expectedOffset,
    fetcher: async (_target, request) => {
      requested.push(JSON.parse(request.body).offset);
      return success([batch[0]]);
    }
  }), { code: "TELEGRAM_INGRESS_COMMIT_UNCONFIRMED" });
  assert.deepEqual(requested, [7]);
});

test("missing authorization fails closed instead of silently consuming an update", async t => {
  const { codexHome } = fixture(t);
  let commits = 0;
  await assert.rejects(runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 7,
    authorize: () => undefined, commitUpdate: () => { commits++; }, fetcher: async () => success([batch[0]])
  }), { code: "TELEGRAM_INGRESS_AUTHORIZATION_UNCONFIRMED" });
  assert.equal(commits, 0);
});

test("only transport errors back off under the same lease and a success resets the delay", async t => {
  const { codexHome } = fixture(t);
  const stages = ["transport", "timeout", "ok", "transport", "conflict"];
  const delays = [];
  const offsets = [];
  let deadline;
  await assert.rejects(runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 6,
    authorize: () => false, commitUpdate: () => assert.fail("no update can commit"),
    deadline: () => (deadline = new AbortController()).signal,
    fetcher: async (_target, request) => {
      offsets.push(JSON.parse(request.body).offset);
      switch (stages.shift()) {
        case "ok": return success([]);
        case "timeout": deadline.abort(); throw new Error("must not log transport internals");
        case "transport": throw new Error("must not log transport internals");
        case "conflict": return { status: 409 };
        default: assert.fail("no restart after conflict");
      }
    }
  }, { wait: (ms) => { delays.push(ms); } }), { code: "TELEGRAM_POLLER_CONFLICT" });
  assert.deepEqual(delays, [1000, 2000, 1000]);
  assert.deepEqual(offsets, [6, 6, 6, 6, 6]);
});

test("a rate limit with a non-JSON body is still a hard stop, not a transport retry", async t => {
  const { codexHome } = fixture(t);
  await assert.rejects(runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 6,
    authorize: () => false, commitUpdate: () => assert.fail("no update can commit"),
    fetcher: async () => new Response("Bad response", { status: 429 })
  }, { wait: () => assert.fail("unparseable 429 must not retry") }), { code: "TELEGRAM_POLL_RATE_LIMITED" });
});

test("502, 503 and 504 stop from the status line without reading a broken proxy body", async t => {
  const { codexHome } = fixture(t);
  for (const status of [502, 503, 504]) {
    let fetched = 0;
    let read = false;
    await assert.rejects(runNativeTelegramIngress({ codexHome, token, bindings, readOffset: () => 6,
      authorize: () => false, commitUpdate: () => assert.fail("upstream failure must not change the cursor"),
      fetcher: async () => {
        fetched++;
        return { status, ok: false, json: async () => { read = true; throw new TypeError("synthetic truncated body"); } };
      }
    }, { wait: () => assert.fail("no retry policy for explicit 5xx statuses") }), { code: "TELEGRAM_POLL_UPSTREAM_REJECTED" });
    assert.equal(fetched, 1);
    assert.equal(read, false);
  }
});
