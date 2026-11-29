import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  formatPlainTelegramText,
  parseAllowedSendRoots,
  pathsEqual,
  sanitizeFileName,
  sha256Hex,
  validateLocalFileForSend
} from "../telegram-plugin/lib/attachments.js";
import {
  bridgeStatus,
  createLocalOperatorConsentChallenge,
  editMessage,
  mergeOwnerDmOptIn,
  mergeStateSnapshots,
  ownerDmConsentStatus,
  pollOnce,
  sendFile,
  sendOwnerDm,
  setOwnerDmConsent,
  telegramMenuSummary
} from "../telegram-plugin/lib/bridge.js";
import { ensureStateLayout } from "../telegram-plugin/lib/paths.js";

const cliScript = resolve(import.meta.dirname, "..", "telegram-plugin", "telegram-menu-cli.js");

function withTempEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codexlink-v2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const prev = {};
  const keys = [
    "BLUN_TELEGRAM_STATE_DIR",
    "BLUN_TELEGRAM_BOT_TOKEN",
    "BLUN_TELEGRAM_ALLOWED_CHAT_ID",
    "BLUN_TELEGRAM_OWNER_CHAT_ID",
    "BLUN_TELEGRAM_API_BASE_URL",
    "BLUN_TELEGRAM_REQUEST_TIMEOUT_MS",
    "BLUN_TELEGRAM_UPLOAD_TIMEOUT_MS",
    "BLUN_TELEGRAM_DOWNLOAD_TIMEOUT_MS",
    "BLUN_TELEGRAM_PLAIN_TEXT",
    "BLUN_TELEGRAM_CLEAN_TUI_HOOK",
    "BLUN_TELEGRAM_TEAM_RELAY_MODE",
    "BLUN_TELEGRAM_AGENT_NAME",
    "BLUN_TELEGRAM_ALLOWED_SEND_ROOTS",
    "BLUN_TELEGRAM_EXCHANGE_DIR"
  ];
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  const applied = {
    BLUN_TELEGRAM_STATE_DIR: stateDir,
    BLUN_TELEGRAM_BOT_TOKEN: "999000:TEST_TOKEN_SECRET_VALUE",
    BLUN_TELEGRAM_ALLOWED_CHAT_ID: "123456789,-1001234567890",
    BLUN_TELEGRAM_OWNER_CHAT_ID: "123456789",
    BLUN_TELEGRAM_TEAM_RELAY_MODE: "off",
    BLUN_TELEGRAM_AGENT_NAME: "testbot",
    BLUN_TELEGRAM_ALLOWED_SEND_ROOTS: dir,
    ...overrides
  };
  for (const [k, v] of Object.entries(applied)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  t.after(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
  ensureStateLayout();
  return { dir, stateDir };
}

async function startMockTelegramServer(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const entry = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      bodyText: rawBody.toString("utf8"),
      rawBody
    };
    requests.push(entry);
    try {
      await handler(entry, res);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, description: String(error?.message || error) }));
      }
    }
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests
  };
}

test("attachments validation: accepts regular doc/photo/auto inside allowed roots, rejects missing/dir/empty/oversized/symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexlink-att-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rootOpts = { allowedRoots: [dir] };

  const docPath = join(dir, "bericht.txt");
  writeFileSync(docPath, "Prüfbericht für BLUN mit Umlauten: äöüß", "utf8");
  const preparedDoc = validateLocalFileForSend(docPath, { ...rootOpts, kind: "document" });
  assert.equal(preparedDoc.kind, "document");
  assert.equal(preparedDoc.fileName, "bericht.txt");
  assert.equal(preparedDoc.mimeType, "text/plain");
  assert.equal(preparedDoc.sha256, sha256Hex(Buffer.from("Prüfbericht für BLUN mit Umlauten: äöüß", "utf8")));

  const pngPath = join(dir, "shot.png");
  writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const preparedAuto = validateLocalFileForSend(pngPath, { ...rootOpts, kind: "auto" });
  assert.equal(preparedAuto.kind, "photo");
  assert.equal(preparedAuto.mimeType, "image/png");

  const emptyPath = join(dir, "empty.txt");
  writeFileSync(emptyPath, "");
  assert.throws(() => validateLocalFileForSend(emptyPath, rootOpts), /empty file/i);
  assert.throws(() => validateLocalFileForSend(dir, rootOpts), /regular file/i);
  assert.throws(() => validateLocalFileForSend(join(dir, "missing.txt"), rootOpts), /cannot be accessed/i);
  assert.throws(() => validateLocalFileForSend(docPath, { ...rootOpts, maxBytes: 5 }), /exceeds size limit/i);
  assert.equal(sanitizeFileName("../bad:name?.pdf"), "bad_name_.pdf");

  // Symlink test (skip gracefully on Windows if developer mode / symlink privilege is absent)
  const linkPath = join(dir, "link.txt");
  try {
    symlinkSync(docPath, linkPath);
    assert.throws(() => validateLocalFileForSend(linkPath, rootOpts), /symbolic link/i);
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }
});

test("attachments fail-closed security guards: blocks every secret/state pattern, enforces allowed roots, and respects OS path casing", (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "codexlink-sec-work-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "codexlink-sec-out-"));
  const stateDir = join(workDir, "plugin-state");
  const inboundDir = join(stateDir, "attachments");
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  mkdirSync(inboundDir, { recursive: true });

  const opts = {
    workingDir: workDir,
    exchangeDir: inboundDir,
    stateDirs: [stateDir],
    stateInboundDirs: [inboundDir]
  };

  // 1. Every sensitive filename rule must fail closed even inside an allowed working root
  const blockedNames = [
    ".env",
    ".env.local",
    ".env.production",
    "server.pem",
    "tls.key",
    "signing.key",
    "id_rsa",
    "id_ed25519",
    "credentials",
    "credentials.json",
    "access.json",
    "memory.sqlite",
    "memory.sqlite3",
    "memory.sqlite-wal"
  ];
  for (const name of blockedNames) {
    const file = join(workDir, name);
    writeFileSync(file, "sensitive-test-payload", "utf8");
    assert.throws(
      () => validateLocalFileForSend(file, opts),
      (err) => err?.code === "FILE_SEND_BLOCKED_SECRET_NAME",
      `Expected ${name} to be blocked`
    );
  }

  // 2. Every sensitive directory segment (.ssh, .aws, .config/gh) must fail closed even inside allowed root
  const blockedDirs = [
    join(workDir, ".ssh", "config"),
    join(workDir, ".aws", "config"),
    join(workDir, ".config", "gh", "hosts.yml")
  ];
  for (const file of blockedDirs) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "sensitive-dir-payload", "utf8");
    assert.throws(
      () => validateLocalFileForSend(file, opts),
      (err) => err?.code === "FILE_SEND_BLOCKED_SECRET_DIR",
      `Expected ${file} to be blocked`
    );
  }

  // 3. Plugin state directory files are blocked EXCEPT benign files in inbound attachments
  for (const stateFile of ["state.json", "inbox.jsonl", "outbox.jsonl", "bot.pid"]) {
    const file = join(stateDir, stateFile);
    writeFileSync(file, "state-payload", "utf8");
    assert.throws(
      () => validateLocalFileForSend(file, opts),
      (err) => err?.code === "FILE_SEND_BLOCKED_PLUGIN_STATE",
      `Expected plugin state file ${stateFile} to be blocked`
    );
  }
  const benignInbound = join(inboundDir, "incoming-shot.png");
  writeFileSync(benignInbound, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  assert.equal(validateLocalFileForSend(benignInbound, opts).fileName, "incoming-shot.png");

  // Even inside inbound attachments, secret filenames (e.g. .env, access.json) stay blocked
  const sneakyInbound = join(inboundDir, "access.json");
  writeFileSync(sneakyInbound, "{}", "utf8");
  assert.throws(
    () => validateLocalFileForSend(sneakyInbound, opts),
    (err) => err?.code === "FILE_SEND_BLOCKED_SECRET_NAME"
  );

  // 4. Allowed roots: benign file outside workingDir/exchangeDir fails closed; explicit allowedRoots allows it
  const outsideDoc = join(outsideDir, "report.txt");
  writeFileSync(outsideDoc, "outside report", "utf8");
  assert.throws(
    () => validateLocalFileForSend(outsideDoc, opts),
    (err) => err?.code === "FILE_SEND_OUTSIDE_ALLOWED_ROOTS"
  );
  assert.equal(
    validateLocalFileForSend(outsideDoc, { ...opts, allowedRoots: [outsideDir] }).fileName,
    "report.txt"
  );
  // Explicit allowedRoots pointing only to non-existent directories fails closed
  assert.throws(
    () => validateLocalFileForSend(outsideDoc, { ...opts, allowedRoots: [join(outsideDir, "does-not-exist")] }),
    (err) => err?.code === "FILE_SEND_NO_VALID_ALLOWED_ROOTS"
  );

  // 5. OS-aware canonical vs resolved comparison: case-insensitive ONLY on win32, exact on POSIX
  assert.equal(pathsEqual("C:\\Work\\File.txt", "c:\\work\\file.txt", "win32"), true);
  assert.equal(pathsEqual("/Work/File.txt", "/work/file.txt", "linux"), false);
  assert.equal(pathsEqual("/Work/File.txt", "/Work/File.txt", "linux"), true);
  assert.equal(pathsEqual("/Work/File.txt", "/work/file.txt", "darwin"), false);
  assert.deepEqual(parseAllowedSendRoots("C:\\A;D:\\B", "win32"), ["C:\\A", "D:\\B"]);
  assert.deepEqual(parseAllowedSendRoots("/srv/a:/srv/b", "linux"), ["/srv/a", "/srv/b"]);
});

test("formatPlainTelegramText strips Markdown artifacts and local file links while keeping German umlauts", () => {
  const input = "## **Übersicht**\nSiehe [Bericht](file:///C:/tmp/bericht.md) und `npm test` — prüfen & größer (https://blun.ai)\n```js\nconst x = 1;\n```";
  const plain = formatPlainTelegramText(input);
  assert.equal(plain, "Übersicht\nSiehe Bericht und npm test — prüfen & größer (https://blun.ai)\nconst x = 1;");
  assert.doesNotMatch(plain, /\*\*|`|###|file:\/\/\//);
});

test("sendFile uploads document & photo with multipart body, reply/thread routing, confirmed receipt, and caption guard", async (t) => {
  const mock = await startMockTelegramServer(t, async (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url.endsWith("/sendDocument")) {
      res.end(JSON.stringify({
        ok: true,
        result: {
          message_id: 7001,
          document: { file_id: "DOC_FILE_ID_1", file_unique_id: "DOC_UNIQ_1" }
        }
      }));
      return;
    }
    if (req.url.endsWith("/sendPhoto")) {
      res.end(JSON.stringify({
        ok: true,
        result: {
          message_id: 7002,
          photo: [{ file_id: "PHOTO_SM", file_unique_id: "U1" }, { file_id: "PHOTO_LG", file_unique_id: "PHOTO_UNIQ_2" }]
        }
      }));
      return;
    }
    res.end(JSON.stringify({ ok: false, description: "unexpected endpoint" }));
  });

  const { dir, stateDir } = withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  const docPath = join(dir, "status.json");
  writeFileSync(docPath, JSON.stringify({ ok: true, label: "Prüfung" }), "utf8");
  const photoPath = join(dir, "preview.png");
  writeFileSync(photoPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  const docRes = await sendFile(docPath, {
    chatId: "-1001234567890",
    replyToMessageId: "44010",
    telegramThreadId: "55",
    caption: "**Fertig** für die Prüfung",
    plainText: true
  });
  assert.equal(docRes.ok, true);
  assert.equal(docRes.messageId, "7001");
  assert.equal(docRes.fileId, "DOC_FILE_ID_1");
  assert.match(mock.requests[0].bodyText, /name="chat_id"\r\n\r\n-1001234567890/);
  assert.match(mock.requests[0].bodyText, /name="reply_to_message_id"\r\n\r\n44010/);
  assert.match(mock.requests[0].bodyText, /name="message_thread_id"\r\n\r\n55/);
  assert.match(mock.requests[0].bodyText, /Fertig für die Prüfung/);
  assert.doesNotMatch(mock.requests[0].bodyText, /\*\*Fertig\*\*/);

  const photoRes = await sendFile(photoPath, {
    chatId: "123456789",
    kind: "auto",
    caption: "Vorschaubild"
  });
  assert.equal(photoRes.ok, true);
  assert.equal(photoRes.kind, "photo");
  assert.equal(photoRes.messageId, "7002");
  assert.equal(photoRes.fileId, "PHOTO_LG");

  // Caption > 1024 rejected fail-closed without hitting network
  await assert.rejects(
    sendFile(docPath, { chatId: "123456789", caption: "x".repeat(1025) }),
    /exceeds 1024 characters/i
  );
  assert.equal(mock.requests.length, 2);

  // Verify receipts persisted in outbox.jsonl contain hash + basename only (no full host path)
  const rawOutbox = readFileSync(join(stateDir, "outbox.jsonl"), "utf8");
  assert.equal(rawOutbox.includes(dir), false);
  const outbox = rawOutbox.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(outbox.length, 2);
  assert.equal(outbox[0].status, "confirmed");
  assert.equal(outbox[0].sha256, docRes.sha256);

  // Verify sendFile fails closed on plugin state / secret files and non-allowlisted chat without hitting Telegram API
  const envSecret = join(stateDir, ".env");
  writeFileSync(envSecret, "BLUN_TELEGRAM_BOT_TOKEN=secret\n", "utf8");
  await assert.rejects(
    sendFile(envSecret, { chatId: "123456789" }),
    (err) => err?.code === "FILE_SEND_BLOCKED_SECRET_NAME"
  );
  const stateJson = join(stateDir, "state.json");
  writeFileSync(stateJson, "{}\n", "utf8");
  await assert.rejects(
    sendFile(stateJson, { chatId: "123456789" }),
    (err) => err?.code === "FILE_SEND_BLOCKED_PLUGIN_STATE"
  );
  await assert.rejects(
    sendFile(docPath, { chatId: "999999999" }),
    (err) => err?.code === "FILE_SEND_TARGET_CHAT_NOT_ALLOWED"
  );
  assert.equal(mock.requests.length, 2);
});

test("sendFile timeout logs uncertain_timeout without blind retry, and blocks private-DM to group leak", async (t) => {
  const mock = await startMockTelegramServer(t, async (_req, res) => {
    await new Promise((r) => setTimeout(r, 1500));
    if (!res.writableEnded) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { message_id: 9999 } }));
    }
  });

  const { dir, stateDir } = withTempEnv(t, {
    BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl,
    BLUN_TELEGRAM_UPLOAD_TIMEOUT_MS: "550"
  });
  const docPath = join(dir, "slow.txt");
  writeFileSync(docPath, "timeout probe", "utf8");

  await assert.rejects(
    sendFile(docPath, { chatId: "123456789" }),
    (err) => err?.code === "TELEGRAM_UNCERTAIN_TIMEOUT" && err?.uncertain === true
  );
  assert.equal(mock.requests.length, 1);

  const outbox = readFileSync(join(stateDir, "outbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(outbox[0].status, "uncertain_timeout");

  // Seed private DM as latest inbound -> group send must fail closed without double confirmation
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({
    lastInbound: { chatId: "123456789", chatType: "private", messageId: "50", ts: new Date().toISOString() },
    queue: [],
    pendingReplies: []
  }), "utf8");

  await assert.rejects(
    sendFile(docPath, { chatId: "-1001234567890" }),
    /Refusing to send private DM context/i
  );
  assert.equal(mock.requests.length, 1);
});

test("editMessage enforces allowlist, private-DM-to-group guard, updates in place, and rejects invalid ids or empty text", async (t) => {
  const mock = await startMockTelegramServer(t, async (req, res) => {
    const body = JSON.parse(req.bodyText || "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { message_id: body.message_id, text: body.text } }));
  });

  const { stateDir } = withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  const edited = await editMessage("7001", "**Aktualisierter** Stand mit Umlaut: geprüft", {
    chatId: "123456789",
    plainText: true
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.messageId, "7001");
  assert.equal(edited.text, "Aktualisierter Stand mit Umlaut: geprüft");

  // Non-allowlisted chat must fail closed without hitting Telegram API
  await assert.rejects(
    editMessage("7001", "hi", { chatId: "999999999" }),
    (err) => err?.code === "EDIT_TARGET_CHAT_NOT_ALLOWED"
  );
  assert.equal(mock.requests.length, 1);

  // 1. Group edit without any server-side originating conversation MUST fail closed (EDIT_ORIGIN_MISSING)
  await assert.rejects(
    editMessage("7001", "orphan group edit", { chatId: "-1001234567890" }),
    (err) => err?.code === "EDIT_ORIGIN_MISSING"
  );
  assert.equal(mock.requests.length, 1);

  // 2. Active private-DM origin MUST block group edit EVEN IF caller tries to spoof originChatId as the group!
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({
    lastInbound: { chatId: "-1001234567890", chatType: "supergroup", messageId: "7001", ts: new Date().toISOString() },
    queue: [
      { chatId: "-1001234567890", chatType: "supergroup", messageId: "7001", status: "delivered", ts: "2026-11-29T06:00:00.000Z" },
      { chatId: "123456789", chatType: "private", messageId: "51", status: "submitted", ts: "2026-11-29T06:05:00.000Z" }
    ],
    pendingReplies: [
      { chatId: "123456789", chatType: "private", messageId: "51", status: "pending", createdAt: "2026-11-29T06:05:00.000Z" }
    ]
  }), "utf8");
  await assert.rejects(
    editMessage("7001", "leak attempt", { chatId: "-1001234567890" }),
    /Refusing to send private DM context/i
  );
  await assert.rejects(
    editMessage("7001", "spoofed origin attempt", { chatId: "-1001234567890", originChatId: "-1001234567890", originMessageId: "7001" }),
    /Refusing to send private DM context/i
  );
  await assert.rejects(
    editMessage("7001", "half confirmed", { chatId: "-1001234567890", allowPrivateToGroup: true }),
    /Refusing to send private DM context/i
  );
  assert.equal(mock.requests.length, 1);

  // 3. Explicit double confirmation allows editing the group message
  const confirmedGroupEdit = await editMessage("7001", "Freigegebenes Gruppen-Update", {
    chatId: "-1001234567890",
    allowPrivateToGroup: true,
    confirmGroupBroadcast: true
  });
  assert.equal(confirmedGroupEdit.ok, true);
  assert.equal(confirmedGroupEdit.chatId, "-1001234567890");
  assert.equal(mock.requests.length, 2);

  // 4. Active group origin allows matching group edit, but rejects contradictory caller origin hint
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({
    lastInbound: { chatId: "-1001234567890", chatType: "supergroup", messageId: "7100", ts: new Date().toISOString() },
    queue: [
      { chatId: "-1001234567890", chatType: "supergroup", messageId: "7100", status: "submitted", ts: "2026-11-29T06:10:00.000Z" }
    ],
    pendingReplies: []
  }), "utf8");
  await assert.rejects(
    editMessage("7001", "contradictory hint", { chatId: "-1001234567890", originChatId: "123456789" }),
    (err) => err?.code === "EDIT_ORIGIN_CONTRADICTION"
  );
  const legitimateGroupEdit = await editMessage("7001", "Normales Gruppen-Update", {
    chatId: "-1001234567890"
  });
  assert.equal(legitimateGroupEdit.ok, true);
  assert.equal(mock.requests.length, 3);

  await assert.rejects(editMessage("abc", "hi", { chatId: "123456789" }), /valid numeric message_id/i);
  await assert.rejects(editMessage("7001", "   ", { chatId: "123456789" }), /cannot be empty/i);
});

test("DSGVO Art. 7(3) owner-DM consent requires owner userId, Telegram message.date strictly after revocation, fresh explicit single-use command, or interactive challenge", async (t) => {
  const mock = await startMockTelegramServer(t, async (req, res) => {
    const body = JSON.parse(req.bodyText || "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { message_id: 8001, text: body.text } }));
  });

  const { stateDir } = withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  const nowMs = Date.parse("2026-11-29T07:00:00.000Z");
  const freshTgSec = Math.floor(Date.parse("2026-11-29T06:58:00.000Z") / 1000);
  const staleTgSec = Math.floor(Date.parse("2026-11-29T06:00:00.000Z") / 1000);
  const beforeRevokeTgSec = Math.floor(Date.parse("2026-11-29T06:59:00.000Z") / 1000);
  const afterRevokeTgSec = Math.floor(Date.parse("2026-11-29T07:00:05.000Z") / 1000);
  const freshRecvTs = "2026-11-29T06:59:50.000Z";

  assert.equal(ownerDmConsentStatus().enabled, false);
  await assert.rejects(sendOwnerDm("Status"), (err) => err?.code === "OWNER_DM_CONSENT_REQUIRED");

  // Unverified opt-in or bare boolean flag must fail closed
  assert.throws(
    () => setOwnerDmConsent(true, { source: "mcp_menu", nowMs }),
    (err) => err?.code === "OWNER_DM_VERIFIED_EVENT_REQUIRED"
  );
  assert.throws(
    () => setOwnerDmConsent(true, { verification: { kind: "local_operator_cli", operatorConfirmed: true }, nowMs }),
    (err) => err?.code === "OWNER_DM_LOCAL_CHALLENGE_FAILED"
  );
  assert.equal(ownerDmConsentStatus().enabled, false);

  // Seed inbox with: group, senderIsBot, missing userId, wrong userId, missing telegramDate (only local ts), generic text, stale telegramDate, valid fresh DM, and pre-revocation / post-revocation DMs
  writeFileSync(join(stateDir, "inbox.jsonl"), [
    JSON.stringify({ chatId: "-1001234567890", chatType: "supergroup", messageId: "900", userId: "123456789", senderIsBot: false, telegramDate: freshTgSec, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "901", userId: "123456789", senderIsBot: true, telegramDate: freshTgSec, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "9011", userId: "", senderIsBot: false, telegramDate: freshTgSec, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "9012", userId: "555555555", senderIsBot: false, telegramDate: freshTgSec, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "9013", userId: "123456789", senderIsBot: false, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "902", userId: "123456789", senderIsBot: false, telegramDate: freshTgSec, ts: freshRecvTs, text: "Hallo, wie läuft es?" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "903", userId: "123456789", senderIsBot: false, telegramDate: staleTgSec, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "904", userId: "123456789", senderIsBot: false, telegramDate: freshTgSec, ts: freshRecvTs, text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "905", userId: "123456789", senderIsBot: false, telegramDate: beforeRevokeTgSec, ts: "2026-11-29T07:00:04.000Z", text: "/owner-dm on" }),
    JSON.stringify({ chatId: "123456789", chatType: "private", messageId: "906", userId: "123456789", senderIsBot: false, telegramDate: afterRevokeTgSec, ts: "2026-11-29T07:00:06.000Z", text: "/owner-dm on" })
  ].join("\n") + "\n", "utf8");

  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "900" }, nowMs }), (err) => err?.code === "OWNER_DM_EVENT_NOT_FOUND");
  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "901" }, nowMs }), (err) => err?.code === "OWNER_DM_EVENT_NOT_FOUND");
  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "9011" }, nowMs }), (err) => err?.code === "OWNER_DM_EVENT_NOT_FOUND");
  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "9012" }, nowMs }), (err) => err?.code === "OWNER_DM_EVENT_NOT_FOUND");
  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "9013" }, nowMs }), (err) => err?.code === "OWNER_DM_TELEGRAM_TIMESTAMP_REQUIRED");
  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "902" }, nowMs }), (err) => err?.code === "OWNER_DM_EXPLICIT_COMMAND_REQUIRED");
  assert.throws(() => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "903" }, nowMs }), (err) => err?.code === "OWNER_DM_EVENT_EXPIRED");

  // Genuine fresh explicit private non-bot owner DM command succeeds and consumes messageId once
  const granted = setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "904" }, nowMs });
  assert.equal(granted.enabled, true);
  assert.equal(granted.revision, 1);
  assert.equal(granted.source, "verified_owner_dm");
  assert.equal(granted.verifiedEvent.messageId, "904");
  assert.ok(granted.consumedEventIds.includes("123456789:904"));

  // Refuse group chat id as owner target
  await assert.rejects(
    sendOwnerDm("Status", { ownerChatId: "-1001234567890" }),
    (err) => err?.code === "OWNER_CHAT_ID_NOT_PRIVATE"
  );

  // Valid private allowlisted owner DM strips raw Markdown by default
  const sent = await sendOwnerDm("**Alles grün** für `9.1.700`!");
  assert.equal(sent.ok, true);
  assert.equal(sent.messageId, "8001");
  assert.equal(sent.text, "Alles grün für 9.1.700!");

  // Instant revocation at nowMs + 1000 (07:00:01Z) increments revision and blocks immediately
  const revoked = setOwnerDmConsent(false, { source: "test_revoke", nowMs: nowMs + 1000 });
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.revision, 2);
  assert.ok(revoked.revokedAt);
  await assert.rejects(sendOwnerDm("Noch was"), (err) => err?.code === "OWNER_DM_CONSENT_REQUIRED");

  // Replaying already-consumed messageId 904 after revocation MUST fail closed!
  assert.throws(
    () => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "904" }, nowMs: nowMs + 2000 }),
    (err) => err?.code === "OWNER_DM_EVENT_ALREADY_CONSUMED"
  );

  // Unconsumed command 905 sent BEFORE revocation (telegramDate 06:59:00Z <= revokedAt 07:00:01Z) MUST fail closed even though local receive ts was later!
  assert.throws(
    () => setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "905" }, nowMs: nowMs + 5000 }),
    (err) => err?.code === "OWNER_DM_EVENT_BEFORE_REVOCATION"
  );

  // Unconsumed command 906 sent strictly AFTER revocation (telegramDate 07:00:05Z > revokedAt 07:00:01Z) succeeds cleanly!
  const reGranted = setOwnerDmConsent(true, { verification: { kind: "verified_owner_dm", messageId: "906" }, nowMs: nowMs + 7000 });
  assert.equal(reGranted.enabled, true);
  assert.equal(reGranted.revision, 3);

  // Interactive single-use challenge works once and rejects wrong code or replay
  const chBad = createLocalOperatorConsentChallenge(nowMs + 8000);
  assert.throws(
    () => setOwnerDmConsent(true, { verification: { kind: "local_operator_cli", challengeId: chBad.challengeId, responseCode: "WRONG" }, nowMs: nowMs + 8100 }),
    (err) => err?.code === "OWNER_DM_LOCAL_CHALLENGE_FAILED"
  );
  const chGood = createLocalOperatorConsentChallenge(nowMs + 9000);
  const cliGranted = setOwnerDmConsent(true, {
    verification: { kind: "local_operator_cli", challengeId: chGood.challengeId, responseCode: chGood.code },
    nowMs: nowMs + 9100
  });
  assert.equal(cliGranted.enabled, true);
  assert.equal(cliGranted.revision, 4);
  assert.throws(
    () => setOwnerDmConsent(true, { verification: { kind: "local_operator_cli", challengeId: chGood.challengeId, responseCode: chGood.code }, nowMs: nowMs + 9200 }),
    (err) => err?.code === "OWNER_DM_LOCAL_CHALLENGE_FAILED"
  );

  // Verify MCP server source does NOT expose owner_dm_on in enum and rejects it fail-closed
  const serverSrc = readFileSync(resolve(import.meta.dirname, "..", "telegram-plugin", "server.js"), "utf8");
  assert.match(serverSrc, /enum:\s*\["status",\s*"allowlist",\s*"recent_receipts",\s*"owner_dm_off"\]/);
  assert.match(serverSrc, /OWNER_DM_AGENT_OPT_IN_FORBIDDEN/);
});

test("stale state snapshots and equal-revision timestamp races never overwrite a revocation", async (t) => {
  const { stateDir } = withTempEnv(t);
  const nowMs = Date.parse("2026-11-29T07:00:00.000Z");
  const ch = createLocalOperatorConsentChallenge(nowMs);
  const granted = setOwnerDmConsent(true, {
    verification: { kind: "local_operator_cli", challengeId: ch.challengeId, responseCode: ch.code },
    nowMs
  });
  assert.equal(granted.enabled, true);
  assert.equal(granted.revision, 1);

  const staleSnapshot = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
  const revoked = setOwnerDmConsent(false, { source: "operator_revoke", nowMs: nowMs + 1000 });
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.revision, 2);
  const diskAfterRevoke = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));

  // Stale lower revision cannot clobber revocation
  const merged = mergeStateSnapshots(diskAfterRevoke, staleSnapshot);
  assert.equal(merged.ownerDmOptIn.enabled, false);
  assert.equal(merged.ownerDmOptIn.revision, 2);

  // Equal revision: revocation (enabled: false) MUST beat a LATER timestamp on enabled: true!
  assert.equal(
    mergeOwnerDmOptIn(
      { enabled: false, revision: 3, updatedAt: "2026-11-29T06:30:00.000Z", revokedAt: "2026-11-29T06:30:00.000Z" },
      { enabled: true, revision: 3, updatedAt: "2026-11-29T06:35:00.000Z" }
    ).enabled,
    false
  );
  assert.equal(
    mergeOwnerDmOptIn(
      { enabled: true, revision: 3, updatedAt: "2026-11-29T06:35:00.000Z" },
      { enabled: false, revision: 3, updatedAt: "2026-11-29T06:30:00.000Z", revokedAt: "2026-11-29T06:30:00.000Z" }
    ).enabled,
    false
  );

  // Consumed event IDs merge monotonically even if older state didn't have them
  const mergedEvents = mergeOwnerDmOptIn(
    { enabled: false, revision: 2, consumedEventIds: ["123456789:904"] },
    { enabled: false, revision: 1, consumedEventIds: ["123456789:900"] }
  );
  assert.deepEqual(mergedEvents.consumedEventIds.sort(), ["123456789:900", "123456789:904"]);
});

test("pollOnce stages inbound voice, audio, and static sticker attachments with SHA-256 hashes", async (t) => {
  const voiceBytes = Buffer.from("OggS-test-voice-data");
  const stickerBytes = Buffer.from("RIFF-test-webp-sticker");
  const mock = await startMockTelegramServer(t, async (req, res) => {
    if (req.url.endsWith("/getUpdates")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        result: [
          {
            update_id: 101,
            message: {
              message_id: 501,
              date: 1730000000,
              chat: { id: 123456789, type: "private" },
              from: { id: 123456789, first_name: "Owner" },
              voice: { file_id: "V1", file_unique_id: "VU1", mime_type: "audio/ogg", file_size: voiceBytes.byteLength }
            }
          },
          {
            update_id: 102,
            message: {
              message_id: 502,
              date: 1730000001,
              chat: { id: 123456789, type: "private" },
              from: { id: 123456789, first_name: "Owner" },
              sticker: { file_id: "S1", file_unique_id: "SU1", is_animated: false, is_video: false, file_size: stickerBytes.byteLength }
            }
          }
        ]
      }));
      return;
    }
    if (req.url.endsWith("/getFile")) {
      const body = JSON.parse(req.bodyText || "{}");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        result: {
          file_path: body.file_id === "V1" ? "voice/v1.ogg" : "stickers/s1.webp",
          file_size: body.file_id === "V1" ? voiceBytes.byteLength : stickerBytes.byteLength
        }
      }));
      return;
    }
    if (req.url.endsWith("/voice/v1.ogg")) {
      res.writeHead(200, { "Content-Type": "audio/ogg", "Content-Length": String(voiceBytes.byteLength) });
      res.end(voiceBytes);
      return;
    }
    if (req.url.endsWith("/stickers/s1.webp")) {
      res.writeHead(200, { "Content-Type": "image/webp", "Content-Length": String(stickerBytes.byteLength) });
      res.end(stickerBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { stateDir } = withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  const polled = await pollOnce();
  assert.equal(polled.captured, 2);

  const inbox = readFileSync(join(stateDir, "inbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(inbox[0].attachments[0].kind, "voice");
  assert.equal(inbox[0].attachments[0].sha256, sha256Hex(voiceBytes));
  assert.equal(inbox[0].attachments[0].isImage, false);
  assert.equal(inbox[1].attachments[0].kind, "sticker");
  assert.equal(inbox[1].attachments[0].sha256, sha256Hex(stickerBytes));
  assert.equal(inbox[1].attachments[0].isImage, true);
});

test("telegramMenuSummary & CLI redact bot token, expose cleanTuiHook, and toggle owner-dm cleanly", (t) => {
  const { stateDir } = withTempEnv(t, { BLUN_TELEGRAM_CLEAN_TUI_HOOK: "1" });

  const summary = telegramMenuSummary({ receiptLimit: 5 });
  assert.equal(summary.botTokenConfigured, true);
  assert.equal(summary.ownerChatConfigured, true);
  assert.equal(summary.cleanTuiHook.enabled, true);
  assert.equal(summary.cleanTuiHook.scriptExists, true);
  assert.doesNotMatch(JSON.stringify(summary), /TEST_TOKEN_SECRET_VALUE/);

  const status = bridgeStatus();
  assert.equal(status.cleanTuiHook.enabled, true);

  const cliEnv = { ...process.env, BLUN_TELEGRAM_STATE_DIR: stateDir };
  const statusJson = JSON.parse(execFileSync(process.execPath, [cliScript, "status", "--json"], { env: cliEnv, encoding: "utf8" }));
  assert.equal(statusJson.botTokenConfigured, true);
  assert.equal(statusJson.ownerDmOptIn.enabled, false);
  assert.doesNotMatch(JSON.stringify(statusJson), /TEST_TOKEN_SECRET_VALUE/);

  // Non-TTY 'owner-dm on' without verified message id must fail closed
  assert.throws(() => execFileSync(process.execPath, [cliScript, "owner-dm", "on", "--json"], { env: cliEnv, encoding: "utf8", stdio: "pipe" }));

  // Non-TTY 'owner-dm on --verified-message-id' succeeds with fresh explicit owner DM in inbox.jsonl
  writeFileSync(join(stateDir, "inbox.jsonl"), JSON.stringify({
    chatId: "123456789",
    chatType: "private",
    messageId: "777",
    userId: "123456789",
    senderIsBot: false,
    telegramDate: Math.floor(Date.now() / 1000) - 5,
    ts: new Date().toISOString(),
    text: "/owner-dm on"
  }) + "\n", "utf8");
  const onJson = JSON.parse(execFileSync(process.execPath, [cliScript, "owner-dm", "on", "--verified-message-id", "777", "--json"], { env: cliEnv, encoding: "utf8" }));
  assert.equal(onJson.enabled, true);

  const offJson = JSON.parse(execFileSync(process.execPath, [cliScript, "owner-dm", "off", "--json"], { env: cliEnv, encoding: "utf8" }));
  assert.equal(offJson.enabled, false);
});

test("CLI send-file preserves omitted reply_to and thread_id fallback to latest inbound forum topic", async (t) => {
  const mock = await startMockTelegramServer(t, async (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      result: {
        message_id: 7099,
        document: { file_id: "TOPIC_DOC_1", file_unique_id: "TOPIC_UNIQ_1" }
      }
    }));
  });

  const { dir, stateDir } = withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  const docPath = join(dir, "topic-note.txt");
  writeFileSync(docPath, "Themen-Upload", "utf8");
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({
    lastInbound: {
      chatId: "-1001234567890",
      chatType: "supergroup",
      messageId: "44510",
      telegramThreadId: "77",
      ts: new Date().toISOString()
    },
    queue: [],
    pendingReplies: []
  }), "utf8");

  const cliEnv = {
    ...process.env,
    BLUN_TELEGRAM_STATE_DIR: stateDir,
    BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl
  };
  const { stdout } = await execFileAsync(process.execPath, [cliScript, "send-file", docPath], { env: cliEnv, encoding: "utf8" });
  const out = JSON.parse(stdout);
  assert.equal(out.ok, true);
  assert.equal(out.replyToMessageId, "44510");
  assert.equal(out.telegramThreadId, "77");
  assert.match(mock.requests[0].bodyText, /name="chat_id"\r\n\r\n-1001234567890/);
  assert.match(mock.requests[0].bodyText, /name="reply_to_message_id"\r\n\r\n44510/);
  assert.match(mock.requests[0].bodyText, /name="message_thread_id"\r\n\r\n77/);
});
