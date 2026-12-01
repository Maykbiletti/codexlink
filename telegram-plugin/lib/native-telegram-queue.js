import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { createNativeTelegramDispatcher, validateNativeTelegramDispatchEndpoint } from "./native-telegram-dispatch.js";
import { runNativeTelegramIngress } from "./native-telegram-ingress.js";
import { acquireNativeTelegramPollerLease } from "./native-telegram-lease.js";
import { createNativeTelegramRouter } from "./native-telegram-routing.js";
import { createNativeTelegramReplySender, validateNativeTelegramReplyPolicy } from "./native-telegram-send.js";

const fail = code => Object.assign(new Error(code), { code });
const offsetValid = value => Number.isSafeInteger(value) && value >= 0;
const applicationId = 0x434c5451;
const cursorSchema = "CREATE TABLE cursor (id INTEGER PRIMARY KEY CHECK(id = 1), next_offset INTEGER NOT NULL CHECK(next_offset >= 0)) STRICT";
const pendingSchema = "CREATE TABLE pending (update_id INTEGER PRIMARY KEY CHECK(update_id >= 0), payload TEXT NOT NULL, received_at INTEGER NOT NULL) STRICT";
const deliverySchema = "CREATE TABLE delivery (update_id INTEGER PRIMARY KEY REFERENCES pending(update_id) ON DELETE CASCADE, thread_id TEXT NOT NULL, turn_id TEXT) STRICT";
const outboundSchema = "CREATE TABLE outbound (update_id INTEGER PRIMARY KEY REFERENCES delivery(update_id) ON DELETE CASCADE, turn_id TEXT NOT NULL UNIQUE, attempted_at INTEGER NOT NULL, message_id INTEGER CHECK(message_id > 0)) STRICT";
const schemas = new Map([
  [1, [cursorSchema, pendingSchema]],
  [2, [cursorSchema, deliverySchema, pendingSchema]],
  [3, [cursorSchema, deliverySchema, outboundSchema, pendingSchema, null]]
]);
const fileKeys = ["file_id", "file_unique_id", "file_name", "mime_type", "file_size"];
const fileKinds = ["document", "video", "animation", "voice", "audio", "video_note", "sticker"];

function scalars(from, keys) {
  return Object.fromEntries(keys.flatMap(key => {
    const value = from?.[key];
    return ["string", "number", "boolean"].includes(typeof value) ? [[key, value]] : [];
  }));
}

function storedEntry(entry) {
  const { message } = entry;
  const payload = scalars(message, ["message_id", "message_thread_id", "is_topic_message", "text", "caption", "media_group_id"]);
  payload.chat = scalars(message.chat, ["id", "type", "title", "is_forum", "is_direct_messages"]);
  if (message.from) payload.from = scalars(message.from, ["id", "username", "first_name", "is_bot"]);
  if (message.sender_chat) payload.sender_chat = scalars(message.sender_chat, ["id", "type", "title", "username"]);
  if (Number.isSafeInteger(message.reply_to_message?.message_id) && message.reply_to_message.message_id > 0) {
    payload.reply_to_message = { message_id: message.reply_to_message.message_id };
  }
  if (Array.isArray(message.photo)) payload.photo = message.photo.map(photo => scalars(photo, fileKeys));
  for (const kind of fileKinds) {
    if (message[kind]) payload[kind] = scalars(message[kind], fileKeys);
  }
  return { ...entry, message: payload };
}

function safePath(path, directory, optional = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
  if (!stat && optional) return undefined;
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) ||
      relative(path, realpathSync.native(path)) !== "") throw fail("TELEGRAM_QUEUE_PATH_UNSAFE");
  return stat;
}

function openQueue(DatabaseSync, { codexHome, token, initialOffset, dispatchEndpoint, replyPolicy }, { maintenance = false, readOnly = false } = {}) {
  const home = realpathSync.native(codexHome);
  const digest = createHash("sha256").update(token).digest("hex");
  const dirs = [join(home, "channels"), join(home, "channels", "codexlink-telegram-native")];
  dirs.push(join(dirs[1], digest));
  const root = dirs.at(-1);
  const file = join(root, "queue.sqlite");
  const initialize = initialOffset !== undefined;
  for (const dir of dirs) {
    if (initialize && !safePath(dir, true, true)) mkdirSync(dir, { mode: 0o700 });
    safePath(dir, true);
  }
  function checkSidecars() {
    safePath(`${file}-journal`, false, true);
    if (lstatSync(`${file}-wal`, { throwIfNoEntry: false }) || lstatSync(`${file}-shm`, { throwIfNoEntry: false })) {
      throw fail("TELEGRAM_QUEUE_JOURNAL_UNSUPPORTED");
    }
  }
  checkSidecars();
  if (maintenance && lstatSync(`${file}-journal`, { throwIfNoEntry: false })) throw fail("TELEGRAM_QUEUE_JOURNAL_PRESENT");
  if (initialize) {
    if (lstatSync(`${file}-journal`, { throwIfNoEntry: false })) throw fail("TELEGRAM_QUEUE_JOURNAL_PRESENT");
    closeSync(openSync(file, "wx", 0o600));
  }
  const expected = safePath(file, false);
  const validateFile = () => {
    for (const dir of dirs) safePath(dir, true);
    checkSidecars();
    const current = safePath(file, false);
    if (current.dev !== expected.dev || current.ino !== expected.ino || current.birthtimeNs !== expected.birthtimeNs) {
      throw fail("TELEGRAM_QUEUE_FILE_CHANGED");
    }
    return current;
  };

  const db = new DatabaseSync(file, { readOnly, allowExtension: false, enableDoubleQuotedStringLiterals: false });
  try {
    validateFile();
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;");
    if (!readOnly) db.exec("PRAGMA synchronous = EXTRA; PRAGMA secure_delete = ON;");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") throw fail("TELEGRAM_QUEUE_JOURNAL_UNSUPPORTED");
    if (initialize) {
      db.exec(`BEGIN IMMEDIATE; PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1; ${cursorSchema}; ${pendingSchema};`);
      db.prepare("INSERT INTO cursor (id, next_offset) VALUES (1, ?)").run(initialOffset);
      validateFile();
      db.exec("COMMIT");
    }
    const schema = db.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all().map(row => row.sql);
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const expectedSchema = schemas.get(version);
    if (db.prepare("PRAGMA application_id").get().application_id !== applicationId ||
        !expectedSchema || schema.length !== expectedSchema.length ||
        expectedSchema.some((expected, index) => schema[index] !== expected) ||
        db.prepare("PRAGMA foreign_keys").get().foreign_keys !== 1) {
      throw fail("TELEGRAM_QUEUE_SCHEMA_INVALID");
    }
    const targetVersion = replyPolicy === undefined ? (dispatchEndpoint === undefined ? 1 : 2) : 3;
    if (targetVersion > version) {
      db.exec("BEGIN IMMEDIATE");
      if (version === 1) db.exec(deliverySchema);
      if (targetVersion === 3) db.exec(outboundSchema);
      db.exec(targetVersion === 3 ? "PRAGMA user_version = 3" : "PRAGMA user_version = 2");
      validateFile();
      db.exec("COMMIT");
    }
    const cursor = db.prepare("SELECT next_offset FROM cursor WHERE id = 1");
    if (maintenance) {
      const countPending = db.prepare("SELECT count(*) AS count FROM pending");
      return {
        root,
        snapshot() {
          const stat = validateFile();
          const offset = cursor.get()?.next_offset;
          const count = countPending.get().count;
          if (!offsetValid(offset) || !offsetValid(count)) throw fail("TELEGRAM_QUEUE_STATE_INVALID");
          return { offset, count, stamp: [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].map(String) };
        },
        clearPending(expectedOffset, expectedCount) {
          validateFile();
          db.exec("BEGIN IMMEDIATE");
          try {
            if (cursor.get()?.next_offset !== expectedOffset || countPending.get().count !== expectedCount) {
              throw fail("TELEGRAM_DELETE_PREVIEW_CHANGED");
            }
            const { changes } = db.prepare("DELETE FROM pending").run();
            if (changes !== expectedCount) throw fail("TELEGRAM_DELETE_PREVIEW_CHANGED");
            validateFile();
            db.exec("COMMIT");
            return changes;
          } catch (error) {
            try { db.exec("ROLLBACK"); } catch { /* Do not retry an uncertain delete. */ }
            throw error;
          }
        },
        close: () => db.close()
      };
    }
    const updateCursor = db.prepare("UPDATE cursor SET next_offset = ? WHERE id = 1 AND next_offset = ?");
    const insert = db.prepare("INSERT INTO pending (update_id, payload, received_at) VALUES (?, ?, ?)");
    const deferredReplies = new Set();
    function transaction(write) {
      validateFile();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        validateFile();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* Do not retry an uncertain commit. */ }
        throw error;
      }
    }
    function decodePending(row) {
      let entry;
      try { entry = JSON.parse(row.payload); } catch { throw fail("TELEGRAM_QUEUE_STATE_INVALID"); }
      if (entry?.updateId !== row.update_id) throw fail("TELEGRAM_QUEUE_STATE_INVALID");
      return entry;
    }
    return {
      readOffset() {
        validateFile();
        return cursor.get()?.next_offset;
      },
      commitUpdate({ expectedOffset, nextOffset, entry }) {
        if (!offsetValid(expectedOffset) || !offsetValid(nextOffset) || nextOffset <= expectedOffset ||
            (entry !== undefined && entry.updateId !== nextOffset - 1)) throw fail("TELEGRAM_QUEUE_COMMIT_INVALID");
        return transaction(() => {
          if (updateCursor.run(nextOffset, expectedOffset).changes !== 1) throw fail("TELEGRAM_QUEUE_OFFSET_CHANGED");
          if (entry !== undefined) insert.run(entry.updateId, JSON.stringify(storedEntry(entry)), Date.now());
          return nextOffset;
        });
      },
      async dispatchPending({ router, authorize, signal, makeClient }) {
        if (dispatchEndpoint === undefined) return;
        validateFile();
        const heads = new Map();
        const outstanding = db.prepare(`SELECT p.update_id, p.payload, d.thread_id AS reserved_thread
          FROM pending p LEFT JOIN delivery d USING (update_id) WHERE d.turn_id IS NULL ORDER BY p.update_id`);
        for (const row of outstanding.iterate()) {
          const entry = decodePending(row);
          const { route } = router.restoreQueued(entry);
          if (route && !heads.has(route.sessionId)) heads.set(route.sessionId, { ...row, entry });
        }
        const currentPayload = db.prepare("SELECT payload FROM pending WHERE update_id = ?");
        const reserve = db.prepare("INSERT INTO delivery (update_id, thread_id) VALUES (?, ?) ON CONFLICT(update_id) DO NOTHING");
        const complete = db.prepare("UPDATE delivery SET turn_id = ? WHERE update_id = ? AND thread_id = ? AND turn_id IS NULL");
        for (const row of heads.values()) {
          if (signal?.aborted) return;
          // An unconfirmed reservation holds its own route, not every other chat.
          if (row.reserved_thread !== null) continue;
          function checkPayload(updateId) {
            if (updateId !== row.update_id || currentPayload.get(updateId)?.payload !== row.payload) {
              throw fail("TELEGRAM_QUEUE_STATE_INVALID");
            }
          }
          await createNativeTelegramDispatcher({ router, endpoint: dispatchEndpoint, authorize, signal, makeClient, receiptStore: {
            reserve: ({ updateId, threadId }) => transaction(() => {
              checkPayload(updateId);
              return reserve.run(updateId, threadId).changes === 1;
            }),
            complete: ({ updateId, threadId, turnId }) => transaction(() => {
              checkPayload(updateId);
              return complete.run(turnId, updateId, threadId).changes === 1;
            })
          } })(row.entry);
        }
      },
      async sendPending({ router, authorize, signal, makeClient, sendFetcher, sendDeadline }, requestedUpdateId) {
        if (replyPolicy === undefined) return;
        if (signal?.aborted) return "stopped";
        const { language, releaseResponse, verifyResponse, classifyResponse } = replyPolicy;
        const send = createNativeTelegramReplySender({ router, endpoint: dispatchEndpoint, authorize, token, language,
          releaseResponse, verifyResponse, classifyResponse, makeClient, fetcher: sendFetcher, deadline: sendDeadline });
        validateFile();
        const select = `SELECT d.update_id, d.thread_id, d.turn_id, p.payload
          FROM delivery d JOIN pending p USING (update_id) WHERE d.turn_id IS NOT NULL`;
        let candidates;
        if (requestedUpdateId !== undefined) {
          const row = db.prepare(`${select} AND d.update_id = ?`).get(requestedUpdateId);
          if (!row) return "no-confirmed-turn";
          if (db.prepare("SELECT 1 FROM outbound WHERE update_id = ? OR turn_id = ?").get(row.update_id, row.turn_id)) {
            return "already-reserved";
          }
          candidates = [row];
        } else {
          candidates = db.prepare(`${select} AND NOT EXISTS (
              SELECT 1 FROM outbound o WHERE o.update_id = d.update_id OR o.turn_id = d.turn_id
            ) ORDER BY d.update_id`).all();
        }
        const current = db.prepare("SELECT d.thread_id, d.turn_id, p.payload FROM delivery d JOIN pending p USING (update_id) WHERE d.update_id = ?");
        const reserve = db.prepare("INSERT INTO outbound (update_id, turn_id, attempted_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
        const complete = db.prepare("UPDATE outbound SET message_id = ? WHERE update_id = ? AND turn_id = ? AND message_id IS NULL");
        for (const row of candidates) {
          if (signal?.aborted) return "stopped";
          if (deferredReplies.has(row.update_id)) continue;
          function checkClaim({ updateId, threadId, turnId }) {
            const latest = current.get(updateId);
            if (updateId !== row.update_id || latest?.thread_id !== threadId || latest?.turn_id !== turnId || latest?.payload !== row.payload) {
              throw fail("TELEGRAM_QUEUE_STATE_INVALID");
            }
          }
          const outcome = await send({
            entry: decodePending(row), receipt: { updateId: row.update_id, threadId: row.thread_id, turnId: row.turn_id }, signal,
            store: {
              reserve: claim => transaction(() => {
                checkClaim(claim);
                return reserve.run(claim.updateId, claim.turnId, Date.now()).changes === 1;
              }),
              complete: claim => transaction(() => {
                checkClaim(claim);
                return complete.run(claim.messageId, claim.updateId, claim.turnId).changes === 1;
              })
            }
          });
          if (requestedUpdateId !== undefined) return outcome;
          if (["blocked", "release-blocked", "too-long"].includes(outcome)) deferredReplies.add(row.update_id);
        }
      },
      close: () => db.close()
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function sqliteDatabase() {
  const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
  if (!DatabaseSync) throw fail("TELEGRAM_QUEUE_SQLITE_UNAVAILABLE");
  return DatabaseSync;
}

function validateQueueReplyPolicy({ dispatchEndpoint, replyPolicy }) {
  if (dispatchEndpoint === undefined || !replyPolicy) throw fail("TELEGRAM_REPLY_RELEASE_POLICY_INVALID");
  validateNativeTelegramDispatchEndpoint(dispatchEndpoint);
  validateNativeTelegramReplyPolicy(replyPolicy);
}

// For a trusted operator entrypoint, not a model-facing reply tool. This never starts a poller.
export async function replyToNativeTelegramStoredTurn(options, request, dependencies) {
  const getValue = name => Object.getOwnPropertyDescriptor(request, name)?.value;
  if (!request || Object.getPrototypeOf(request) !== Object.prototype || Reflect.ownKeys(request).length !== 2 ||
      getValue("confirmed") !== true || !offsetValid(getValue("updateId")) || options.initialOffset !== undefined) {
    throw fail("TELEGRAM_REPLY_MANUAL_REQUEST_INVALID");
  }
  const updateId = getValue("updateId");
  validateQueueReplyPolicy(options);
  const router = createNativeTelegramRouter(options.bindings, { retiredSessionIds: options.retiredSessionIds });
  if (options.signal?.aborted) return "stopped";
  const DatabaseSync = await sqliteDatabase();
  const release = acquireNativeTelegramPollerLease(options, { initialize: false });
  let queue;
  try {
    queue = openQueue(DatabaseSync, options);
    return await queue.sendPending({
      router, authorize: options.authorize, signal: options.signal, makeClient: dependencies?.makeClient,
      sendFetcher: dependencies?.sendFetcher, sendDeadline: dependencies?.sendDeadline
    }, updateId);
  } catch (error) {
    if (typeof error?.code === "string" && /^TELEGRAM_(?:QUEUE|REPLY)_[A-Z_]+$/.test(error.code)) throw fail(error.code);
    throw fail("TELEGRAM_REPLY_MANUAL_IO_FAILED");
  } finally {
    try { queue?.close(); } finally { release(); }
  }
}

export async function withNativeTelegramQueueMaintenance(config, { readOnly }, visit) {
  const DatabaseSync = await sqliteDatabase();
  const release = acquireNativeTelegramPollerLease(config, { initialize: false });
  let queue;
  try {
    queue = openQueue(DatabaseSync, { codexHome: config.codexHome, token: config.token }, { maintenance: true, readOnly });
    return await visit(queue);
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("TELEGRAM_")) throw error;
    throw fail("TELEGRAM_DELETE_IO_FAILED");
  } finally {
    try { queue?.close(); } finally { release(); }
  }
}

export async function runNativeTelegramQueue(options, dependencies) {
  if (options.initialOffset !== undefined && !offsetValid(options.initialOffset)) throw fail("TELEGRAM_QUEUE_INITIAL_OFFSET_INVALID");
  if (options.replyPolicy !== undefined) validateQueueReplyPolicy(options);
  else if (options.dispatchEndpoint !== undefined) validateNativeTelegramDispatchEndpoint(options.dispatchEndpoint);
  const DatabaseSync = await sqliteDatabase();
  let queue;
  await runNativeTelegramIngress({ ...options,
    // The ingress runner opens and closes this store while holding the bot's polling lease.
    readOffset: () => (queue = openQueue(DatabaseSync, options)).readOffset(),
    commitUpdate: input => queue.commitUpdate(input),
    dispatchPending: options.dispatchEndpoint === undefined ? undefined : async (router, signal) => {
      const callbacks = { router, authorize: options.authorize, signal, makeClient: dependencies?.makeClient };
      await queue.dispatchPending(callbacks);
      await queue.sendPending({ ...callbacks, sendFetcher: dependencies?.sendFetcher, sendDeadline: dependencies?.sendDeadline });
    }
  }, { ...dependencies, closeStore: () => queue?.close() });
}
