import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = process.env.CODEXLINK_TEST_INSTALLED_BIN ?? fileURLToPath(new URL("../bin/blun-codex.js", import.meta.url));
const sqlite = await import("node:sqlite").catch(() => undefined);
const bot = "12345:fixture_bot";
const guardToken = "fixture-guard-token";
const hash = data => createHash("sha256").update(data).digest("hex");
const policy = `
if (process.env.BLUN_NATIVE_TELEGRAM_BOT_TOKEN || process.env.BLUN_NATIVE_TELEGRAM_GUARD_TOKEN) {
  throw new Error("launcher credentials were inherited by policy");
}
export const authorize = () => { throw new Error("check must not authorize an update"); };
export const classifyResponse = () => { throw new Error("check must not review a response"); };
`;

function profile(t) {
  const home = mkdtempSync(join(tmpdir(), "codexlink-native-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const channels = join(home, ".codex", "channels");
  const dir = join(channels, "codexlink-telegram-native", hash(bot));
  const locks = join(channels, "telegram-poller-locks");
  const marker = join(locks, `${hash(bot)}.native-only`);
  const lease = join(locks, `${hash(bot)}.native.lock`);
  const queue = join(dir, "queue.sqlite");
  function writeConfig(endpoint, overrides) {
    mkdirSync(dir, { recursive: true });
    mkdirSync(locks, { recursive: true });
    writeFileSync(marker, "");
    writeFileSync(join(dir, "policy.mjs"), policy);
    writeFileSync(join(dir, "launcher.json"), JSON.stringify({
      version: 1, dispatchEndpoint: "ws://127.0.0.1:8123",
      bindings: [{ scope: "group:-20", sessionId: "10000000-0000-4000-8000-000000000001" }],
      guard: { endpoint, language: "en", agentId: "fixture-agent" }, policySha256: hash(policy), ...overrides
    }));
  }
  function run(args, credentials = true) {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.BLUN_NATIVE_TELEGRAM_BOT_TOKEN;
    delete env.BLUN_NATIVE_TELEGRAM_GUARD_TOKEN;
    if (credentials) Object.assign(env, {
      BLUN_NATIVE_TELEGRAM_BOT_TOKEN: bot, BLUN_NATIVE_TELEGRAM_GUARD_TOKEN: guardToken
    });
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [launcher, "telegram-native", ...args], { env, timeout: 8000, windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") return reject(error);
          resolve({ code: error?.code ?? 0, stdout: stdout.trim(), stderr: stderr.trim() });
        });
    });
  }
  return { channels, dir, marker, lease, queue, run, writeConfig };
}

async function guardServer(t, ready = true) {
  const calls = [];
  const server = createServer(socket => {
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    let input = "";
    socket.on("data", chunk => {
      input += chunk;
      if (!input.endsWith("\n")) return;
      calls.push(JSON.parse(input));
      socket.end(JSON.stringify({ status: "ok", service: "blun-language-guard", isolated_key: true,
        self_test: { response_review_configured: ready } }) + "\n");
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, endpoint: `tcp:127.0.0.1:${server.address().port}` };
}

test("installed entrypoint handles native help and invalid arguments without credentials or state", async t => {
  const p = profile(t);
  assert.match((await p.run(["--help"], false)).stdout, /^Usage: codexlink telegram-native/);
  for (const args of [["reply", "07", "--confirm"], ["reply", "7"], ["run", "--live"]]) {
    assert.deepEqual(await p.run(args, false), { code: 1, stdout: "", stderr: "TELEGRAM_NATIVE_CLI_ARGUMENTS_INVALID" });
  }
  assert.equal(existsSync(p.channels), false);
});

test("installed readiness check uses only isolated Guard health and pins the policy and retirement marker", async t => {
  const p = profile(t);
  const guard = await guardServer(t);
  p.writeConfig(guard.endpoint);
  assert.deepEqual(await p.run(["check"]), { code: 0, stdout: '{"status":"ready"}', stderr: "" });
  writeFileSync(join(p.dir, "policy.mjs"), policy + "\n");
  assert.equal((await p.run(["check"])).stderr, "TELEGRAM_NATIVE_CLI_CONFIG_INVALID");
  p.writeConfig(guard.endpoint);
  rmSync(p.marker);
  assert.equal((await p.run(["check"])).stderr, "TELEGRAM_NATIVE_RETIREMENT_REQUIRED");
  assert.deepEqual(guard.calls, [{ operation: "health", service_token: guardToken }]);
  assert.equal(existsSync(p.queue), false);
  assert.equal(existsSync(p.lease), false);
});

test("installed launcher stops before running when the Guard reviewer is absent", async t => {
  const p = profile(t);
  const guard = await guardServer(t, false);
  p.writeConfig(guard.endpoint, { initialOffset: 8 });
  assert.deepEqual(await p.run(["run"]), { code: 1, stdout: "", stderr: "TELEGRAM_GUARD_NOT_READY" });
  assert.deepEqual(guard.calls, [{ operation: "health", service_token: guardToken }]);
  assert.equal(existsSync(p.queue), false);
  assert.equal(existsSync(p.lease), false);
});

test("installed run cannot infer an initial offset and manual reply cannot create a queue", { skip: !sqlite }, async t => {
  const p = profile(t);
  const guard = await guardServer(t);
  p.writeConfig(guard.endpoint);
  assert.equal((await p.run(["run"])).stderr, "TELEGRAM_INGRESS_OFFSET_READ_FAILED");
  p.writeConfig(guard.endpoint, { initialOffset: 8 });
  assert.equal((await p.run(["reply", "7", "--confirm"])).stderr, "TELEGRAM_REPLY_MANUAL_IO_FAILED");
  assert.deepEqual(guard.calls, Array.from({ length: 2 }, () => ({ operation: "health", service_token: guardToken })));
  assert.equal(existsSync(p.queue), false);
  assert.equal(existsSync(p.lease), false);
});
