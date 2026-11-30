import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withNativeTelegramPoller } from "../telegram-plugin/lib/native-telegram-poller.js";

const token = "123456789:synthetic_token_not_a_real_bot";
const moduleUrl = new URL("../telegram-plugin/lib/native-telegram-poller.js", import.meta.url).href;
const success = result => ({ status: 200, ok: true, json: async () => ({ ok: true, result }) });

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "codexlink-native-poll-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("a live lease excludes another OS process and never stores the token", async t => {
  const codexHome = fixture(t);
  await withNativeTelegramPoller({ codexHome, token }, async () => {
    const root = join(codexHome, "channels", "telegram-poller-locks");
    const names = readdirSync(root);
    assert.equal(names.length, 1);
    assert.ok(!names[0].includes(token));
    assert.ok(!readFileSync(join(root, names[0]), "utf8").includes(token));
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { withNativeTelegramPoller } from ${JSON.stringify(moduleUrl)};
      try {
        await withNativeTelegramPoller({ codexHome: process.env.TEST_HOME, token: process.env.TEST_TOKEN }, async () => process.exit(3));
      } catch (error) {
        process.exit(error.code === "TELEGRAM_POLLER_LOCKED" ? 0 : 4);
      }
    `], { env: { ...process.env, TEST_HOME: codexHome, TEST_TOKEN: token }, timeout: 5000 });
    assert.equal(child.status, 0, child.stderr?.toString());
  });
  assert.equal(await withNativeTelegramPoller({ codexHome, token }, () => "available"), "available");
});

test("long polling keeps the caller's offset, shutdown signal, and fixed configuration", async t => {
  const codexHome = fixture(t);
  let observedDeadline;
  await withNativeTelegramPoller({ codexHome, token, deadline(ms) {
    observedDeadline = ms;
    return new AbortController().signal;
  }, fetcher: async (target, options) => {
    assert.equal(new URL(target).origin, "https://api.telegram.org");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), { offset: 19, timeout: 25, limit: 100, allowed_updates: ["message"] });
    return success([{ update_id: 22 }]);
  } }, async poll => {
    assert.deepEqual(await poll(19), [{ update_id: 22 }]);
    await assert.rejects(poll(-1), { code: "TELEGRAM_POLL_OFFSET_INVALID" });
  });
  assert.equal(observedDeadline, 35000);
});

test("response body timeout is enforced and a poll capability cannot outlive its lease", async t => {
  const codexHome = fixture(t);
  const timeout = new AbortController();
  let pollAfter;
  await withNativeTelegramPoller({ codexHome, token, deadline: () => timeout.signal, fetcher: async (_target, { signal }) => ({
    status: 200, ok: true, json: () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error(token)), { once: true });
      timeout.abort();
    })
  }) }, async poll => {
    pollAfter = poll;
    await assert.rejects(poll(0), { code: "TELEGRAM_POLL_TIMEOUT", message: "TELEGRAM_POLL_TIMEOUT" });
  });
  await assert.rejects(pollAfter(0), { code: "TELEGRAM_POLLER_CLOSED" });
});

test("a conflict disables the lease before any further fetch and never emits a raw server error", async t => {
  const codexHome = fixture(t);
  let calls = 0;
  await withNativeTelegramPoller({ codexHome, token, fetcher: async () => {
    calls++;
    return { status: 409, ok: false, json: async () => ({ ok: false, error_code: 409, description: token }) };
  } }, async poll => {
    await assert.rejects(poll(0), { code: "TELEGRAM_POLLER_CONFLICT", message: "TELEGRAM_POLLER_CONFLICT" });
    await assert.rejects(poll(0), { code: "TELEGRAM_POLLER_CLOSED" });
  });
  assert.equal(calls, 1);
});

test("rate limiting exposes only valid, representable wait times", async t => {
  const codexHome = fixture(t);
  for (const [retryAfter, expected] of [[4, 4], ["4", undefined], [0, undefined], [-1, undefined],
    [1.5, undefined], [2147484, undefined], [Number.MAX_SAFE_INTEGER, undefined]]) {
    await withNativeTelegramPoller({ codexHome, token, fetcher: async () => ({ status: 429, ok: false,
      json: async () => ({ ok: false, error_code: 429, parameters: { retry_after: retryAfter }, description: token })
    }) }, async poll => {
      await assert.rejects(poll(0), error => error.code === "TELEGRAM_POLL_RATE_LIMITED" &&
        error.message === "TELEGRAM_POLL_RATE_LIMITED" && error.retryAfter === expected);
    });
  }
});

test("the owner aborts an abandoned request and waits for it before releasing", async t => {
  const codexHome = fixture(t);
  let request;
  let cancelled = false;
  await withNativeTelegramPoller({ codexHome, token, fetcher: async (_target, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { cancelled = true; reject(new Error(token)); }, { once: true });
  }) }, async poll => {
    request = poll(0);
    await assert.rejects(poll(0), { code: "TELEGRAM_POLL_IN_PROGRESS" });
  });
  assert.equal(cancelled, true);
  await assert.rejects(request, { code: "TELEGRAM_POLLER_CLOSED" });
  assert.equal(await withNativeTelegramPoller({ codexHome, token }, () => true), true);
});

test("an unclean process exit does not silently transfer a polling lease", async t => {
  const codexHome = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { withNativeTelegramPoller } from ${JSON.stringify(moduleUrl)};
    await withNativeTelegramPoller({ codexHome: process.env.TEST_HOME, token: process.env.TEST_TOKEN }, async () => process.exit(79));
  `], { env: { ...process.env, TEST_HOME: codexHome, TEST_TOKEN: token }, timeout: 5000 });
  assert.equal(child.status, 79, child.stderr?.toString());
  await assert.rejects(withNativeTelegramPoller({ codexHome, token }, () => assert.fail("unexpected lease transfer")), {
    code: "TELEGRAM_POLLER_LOCKED"
  });
});

test("native fetch cancels a real, stalled response body on loopback", { timeout: 5000 }, async t => {
  const codexHome = fixture(t);
  const timeout = new AbortController();
  const server = createServer((_req, reply) => {
    reply.writeHead(200, { "Content-Type": "application/json" });
    reply.write('{"ok":true,"result":[');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await withNativeTelegramPoller({ codexHome, token, deadline: () => timeout.signal, fetcher: async (_target, options) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/fixture`, options);
    return { status: response.status, ok: response.ok, json() {
      const body = response.json();
      timeout.abort();
      return body;
    } };
  } }, async poll => {
    await assert.rejects(poll(0), { code: "TELEGRAM_POLL_TIMEOUT" });
  });
});
