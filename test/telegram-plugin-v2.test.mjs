import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  formatPlainTelegramText,
  sanitizeFileName,
  sha256Hex,
  validateLocalFileForSend
} from "../telegram-plugin/lib/attachments.js";
import {
  bridgeStatus,
  editMessage,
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
    "BLUN_TELEGRAM_AGENT_NAME"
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

test("attachments validation: accepts regular doc/photo/auto, rejects missing/dir/empty/oversized/symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexlink-att-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const docPath = join(dir, "bericht.txt");
  writeFileSync(docPath, "Prüfbericht für BLUN mit Umlauten: äöüß", "utf8");
  const preparedDoc = validateLocalFileForSend(docPath, { kind: "document" });
  assert.equal(preparedDoc.kind, "document");
  assert.equal(preparedDoc.fileName, "bericht.txt");
  assert.equal(preparedDoc.mimeType, "text/plain");
  assert.equal(preparedDoc.sha256, sha256Hex(Buffer.from("Prüfbericht für BLUN mit Umlauten: äöüß", "utf8")));

  const pngPath = join(dir, "shot.png");
  writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const preparedAuto = validateLocalFileForSend(pngPath, { kind: "auto" });
  assert.equal(preparedAuto.kind, "photo");
  assert.equal(preparedAuto.mimeType, "image/png");

  const emptyPath = join(dir, "empty.txt");
  writeFileSync(emptyPath, "");
  assert.throws(() => validateLocalFileForSend(emptyPath), /empty file/i);
  assert.throws(() => validateLocalFileForSend(dir), /regular file/i);
  assert.throws(() => validateLocalFileForSend(join(dir, "missing.txt")), /cannot be accessed/i);
  assert.throws(() => validateLocalFileForSend(docPath, { maxBytes: 5 }), /exceeds size limit/i);
  assert.equal(sanitizeFileName("../bad:name?.pdf"), "bad_name_.pdf");

  // Symlink test (skip gracefully on Windows if developer mode / symlink privilege is absent)
  const linkPath = join(dir, "link.txt");
  try {
    symlinkSync(docPath, linkPath);
    assert.throws(() => validateLocalFileForSend(linkPath), /symbolic link/i);
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }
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

  // Verify receipts persisted in outbox.jsonl
  const outbox = readFileSync(join(stateDir, "outbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(outbox.length, 2);
  assert.equal(outbox[0].status, "confirmed");
  assert.equal(outbox[0].sha256, docRes.sha256);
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

test("editMessage updates in place and rejects invalid message ids or empty text", async (t) => {
  const mock = await startMockTelegramServer(t, async (req, res) => {
    const body = JSON.parse(req.bodyText || "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { message_id: body.message_id, text: body.text } }));
  });

  withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  const edited = await editMessage("7001", "**Aktualisierter** Stand mit Umlaut: geprüft", {
    chatId: "123456789",
    plainText: true
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.messageId, "7001");
  assert.equal(edited.text, "Aktualisierter Stand mit Umlaut: geprüft");

  await assert.rejects(editMessage("abc", "hi", { chatId: "123456789" }), /valid numeric message_id/i);
  await assert.rejects(editMessage("7001", "   ", { chatId: "123456789" }), /cannot be empty/i);
});

test("DSGVO Art. 7(3) owner-DM consent defaults off, enforces private allowlist, allows plain DM on opt-in, and revokes instantly", async (t) => {
  const mock = await startMockTelegramServer(t, async (req, res) => {
    const body = JSON.parse(req.bodyText || "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { message_id: 8001, text: body.text } }));
  });

  withTempEnv(t, { BLUN_TELEGRAM_API_BASE_URL: mock.baseUrl });
  assert.equal(ownerDmConsentStatus().enabled, false);
  await assert.rejects(sendOwnerDm("Status"), (err) => err?.code === "OWNER_DM_CONSENT_REQUIRED");

  setOwnerDmConsent(true, { source: "test_owner" });
  assert.equal(ownerDmConsentStatus().enabled, true);

  // Refuse group chat id as owner target
  await assert.rejects(
    sendOwnerDm("Status", { ownerChatId: "-1001234567890" }),
    (err) => err?.code === "OWNER_CHAT_ID_NOT_PRIVATE"
  );

  // Valid private allowlisted owner DM strips raw Markdown by default
  const sent = await sendOwnerDm("**Alles grün** für `9.1.699`!");
  assert.equal(sent.ok, true);
  assert.equal(sent.messageId, "8001");
  assert.equal(sent.text, "Alles grün für 9.1.699!");

  // Instant revocation blocks immediately
  setOwnerDmConsent(false, { source: "test_revoke" });
  await assert.rejects(sendOwnerDm("Noch was"), (err) => err?.code === "OWNER_DM_CONSENT_REQUIRED");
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

  const onJson = JSON.parse(execFileSync(process.execPath, [cliScript, "owner-dm", "on", "--json"], { env: cliEnv, encoding: "utf8" }));
  assert.equal(onJson.enabled, true);

  const offJson = JSON.parse(execFileSync(process.execPath, [cliScript, "owner-dm", "off", "--json"], { env: cliEnv, encoding: "utf8" }));
  assert.equal(offJson.enabled, false);
});
