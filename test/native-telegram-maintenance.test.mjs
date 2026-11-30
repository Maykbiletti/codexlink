import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyNativeTelegramDeletion, inspectNativeTelegramDeletion } from "../telegram-plugin/lib/native-telegram-maintenance.js";
import { runNativeTelegramQueue } from "../telegram-plugin/lib/native-telegram-queue.js";

const sqlite = await import("node:sqlite").catch(() => undefined);
const token = "123456789:synthetic_token_not_a_real_bot";
const digest = createHash("sha256").update(token).digest("hex");
const sessionId = "10000000-0000-4000-8000-000000000001";
const conflict = async () => ({ status: 409 });
const zero = { pending: 0, attachments: 0, archives: 0, backups: 0 };

async function fixture(t) {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-native-deletion-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const root = join(codexHome, "channels", "codexlink-telegram-native", digest);
  const options = { codexHome, token, bindings: [{ scope: "dm:12", sessionId }], authorize: () => true };
  await assert.rejects(runNativeTelegramQueue({ ...options, initialOffset: 7, fetcher: async (_url, req) => {
    if (JSON.parse(req.body).offset !== 7) return conflict();
    return { status: 200, ok: true, json: async () => ({ ok: true, result: [
      { update_id: 7, message: { chat: { id: 12, type: "private" }, message_id: 31, text: "synthetic private data" } }
    ] }) };
  } }), { code: "TELEGRAM_POLLER_CONFLICT" });
  const save = path => writeFileSync(path, "synthetic private data", { flag: "wx" });
  for (const dir of ["attachments", "archives", "backups"]) {
    mkdirSync(join(root, dir, "nested"), { recursive: true });
    save(join(root, dir, "nested", "fixture"));
  }
  const separate = join(codexHome, "separate-session");
  save(separate);
  save(join(root, "routing.json"));
  return { options, root, separate, save };
}

test("the preview is text-free and explicit deletion removes payloads and backups but keeps the cursor", { skip: !sqlite }, async t => {
  const { options, root, separate } = await fixture(t);
  const filename = join(root, "queue.sqlite");
  const before = readFileSync(filename);
  const preview = await inspectNativeTelegramDeletion(options);
  assert.deepEqual(preview, { counts: { pending: 1, attachments: 1, archives: 1, backups: 1 }, includePending: false });
  assert.deepEqual(readFileSync(filename), before);
  await assert.rejects(applyNativeTelegramDeletion(preview, { confirmed: true }), { code: "TELEGRAM_DELETE_PENDING_CONFIRMATION_REQUIRED" });
  const approved = await inspectNativeTelegramDeletion(options, { includePending: true });
  await assert.rejects(applyNativeTelegramDeletion(approved), { code: "TELEGRAM_DELETE_NOT_CONFIRMED" });
  await assert.rejects(applyNativeTelegramDeletion({ ...approved }, { confirmed: true }), { code: "TELEGRAM_DELETE_PREVIEW_INVALID" });
  assert.deepEqual(await applyNativeTelegramDeletion(approved, { confirmed: true }), approved.counts);
  await assert.rejects(applyNativeTelegramDeletion(approved, { confirmed: true }), { code: "TELEGRAM_DELETE_PREVIEW_INVALID" });
  assert.deepEqual((await inspectNativeTelegramDeletion(options)).counts, zero);
  assert.ok(existsSync(separate));
  assert.ok(existsSync(join(root, "routing.json")));
  assert.ok(!readFileSync(filename).includes(Buffer.from("synthetic private data")));
  await assert.rejects(runNativeTelegramQueue({ ...options, fetcher: async (_url, req) => {
    assert.equal(JSON.parse(req.body).offset, 8);
    return conflict();
  } }), { code: "TELEGRAM_POLLER_CONFLICT" });
});

test("changed backups invalidate the whole preview and hard links are rejected", { skip: !sqlite }, async t => {
  const { options, root, separate, save } = await fixture(t);
  const preview = await inspectNativeTelegramDeletion(options, { includePending: true });
  save(join(root, "backups", "new-fixture"));
  await assert.rejects(applyNativeTelegramDeletion(preview, { confirmed: true }), { code: "TELEGRAM_DELETE_PREVIEW_CHANGED" });
  assert.equal((await inspectNativeTelegramDeletion(options)).counts.attachments, 1);
  assert.equal((await inspectNativeTelegramDeletion(options)).counts.backups, 2);
  linkSync(separate, join(root, "backups", "unsafe-fixture"));
  await assert.rejects(inspectNativeTelegramDeletion(options), { code: "TELEGRAM_DELETE_PATH_UNSAFE" });
  assert.ok(existsSync(separate));
});

test("a junction or symlink in backups is refused without following it", { skip: !sqlite }, async t => {
  const { options, root, save } = await fixture(t);
  const external = join(options.codexHome, "external");
  mkdirSync(external);
  const sentinel = join(external, "fixture");
  save(sentinel);
  const preview = await inspectNativeTelegramDeletion(options, { includePending: true });
  symlinkSync(external, join(root, "backups", "external"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(applyNativeTelegramDeletion(preview, { confirmed: true }), { code: "TELEGRAM_DELETE_PATH_UNSAFE" });
  assert.ok(existsSync(sentinel));
  assert.ok(existsSync(join(root, "attachments", "nested", "fixture")));
});

test("maintenance refuses a running native poller", { skip: !sqlite, timeout: 5000 }, async t => {
  const { options } = await fixture(t);
  const controller = new AbortController();
  await runNativeTelegramQueue({ ...options, signal: controller.signal, fetcher: async () => {
    await assert.rejects(inspectNativeTelegramDeletion(options), { code: "TELEGRAM_POLLER_LOCKED" });
    controller.abort();
    return { status: 200, ok: true, json: async () => ({ ok: true, result: [] }) };
  } });
});

test("a dry run does not provision a missing native profile", { skip: !sqlite }, async t => {
  const codexHome = mkdtempSync(join(tmpdir(), "codexlink-native-deletion-empty-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  await assert.rejects(inspectNativeTelegramDeletion({ codexHome, token }), { code: "TELEGRAM_POLLER_LOCK_OPEN_FAILED" });
  assert.equal(existsSync(join(codexHome, "channels")), false);
});

test("the CLI previews by default and refuses noninteractive deletion", { skip: !sqlite }, async t => {
  const { options } = await fixture(t);
  const script = fileURLToPath(new URL("../telegram-plugin/native-queue-maintenance.js", import.meta.url));
  const env = { ...process.env, BLUN_NATIVE_TELEGRAM_HOME: options.codexHome, BLUN_TELEGRAM_BOT_TOKEN: token };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", timeout: 5000 });
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout), { counts: { pending: 1, attachments: 1, archives: 1, backups: 1 }, includePending: false });
  const refused = run("--delete", "--include-pending");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^TELEGRAM_DELETE_INTERACTIVE_REQUIRED\s*$/);
  assert.deepEqual((await inspectNativeTelegramDeletion(options)).counts, JSON.parse(preview.stdout).counts);
});
