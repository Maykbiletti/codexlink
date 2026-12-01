import { createNativeTelegramReplyReader } from "./native-telegram-reply.js";

const fail = code => Object.assign(new Error(code), { code });
const sendTimeoutMs = 15000;
const maxMessageCharacters = 4096;
const knownStoreErrors = new Set([
  "TELEGRAM_QUEUE_FILE_CHANGED", "TELEGRAM_QUEUE_STATE_INVALID", "TELEGRAM_QUEUE_PATH_UNSAFE",
  "TELEGRAM_QUEUE_JOURNAL_UNSUPPORTED", "TELEGRAM_REPLY_RECEIPT_UNCONFIRMED"
]);

export function validateNativeTelegramReplyPolicy({ language, releaseResponse, verifyResponse } = {}) {
  let validLanguage = false;
  try { validLanguage = typeof language === "string" && !["auto", "all"].includes(language) &&
    Intl.getCanonicalLocales(language)[0] === language; } catch { /* Invalid locale. */ }
  if (!validLanguage || typeof releaseResponse !== "function" || typeof verifyResponse !== "function") {
    throw fail("TELEGRAM_REPLY_RELEASE_POLICY_INVALID");
  }
}

async function confirmedMessageId({ payload, token, fetcher, deadline, signal }) {
  const timeout = deadline(sendTimeoutMs);
  const transportSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  transportSignal.throwIfAborted();
  const response = await fetcher(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify(payload),
    signal: transportSignal
  });
  if (response.ok !== true) {
    await response.body?.cancel();
    return;
  }
  const body = await response.json();
  transportSignal.throwIfAborted();
  const msg = body?.result;
  const id = msg?.message_id;
  if (body?.ok !== true || !Number.isSafeInteger(id) || id <= 0 ||
      msg.chat?.id !== payload.chat_id || msg.text !== payload.text ||
      (payload.message_thread_id !== undefined
        ? msg.is_topic_message !== true || msg.message_thread_id !== payload.message_thread_id
        : msg.is_topic_message === true) ||
      (payload.reply_parameters && msg.reply_to_message?.message_id !== payload.reply_parameters.message_id)) return;
  return id;
}

export function createNativeTelegramReplySender({
  token, language, releaseResponse, verifyResponse, fetcher = globalThis.fetch, deadline = AbortSignal.timeout,
  authorize, ...readerConfig
}) {
  validateNativeTelegramReplyPolicy({ language, releaseResponse, verifyResponse });
  if (typeof token !== "string" || token.trim() !== token || !/^\d+:[A-Za-z0-9_-]+$/.test(token) ||
      [fetcher, deadline].some(fn => typeof fn !== "function")) {
    throw fail("TELEGRAM_REPLY_TRANSPORT_INVALID");
  }
  const readReply = createNativeTelegramReplyReader({ ...readerConfig, authorize });
  async function writeReceipt(write) {
    try { return await write(); } catch (error) {
      throw fail(knownStoreErrors.has(error?.code) ? error.code : "TELEGRAM_REPLY_RECEIPT_WRITE_FAILED");
    }
  }
  async function authorized(entry) {
    try { return await authorize(structuredClone(entry.message)) === true; } catch { return false; }
  }
  return async ({ entry, receipt, store, signal }) => {
    if ([store?.reserve, store?.complete].some(fn => typeof fn !== "function")) throw fail("TELEGRAM_REPLY_STORE_INVALID");
    const candidate = await readReply({ entry, receipt, signal });
    if (candidate.status !== "candidate") return candidate.status;
    const text = candidate.payload.text.replace(/\r\n/g, "\n").trim();
    if (!text) return "blocked";
    const payload = Object.freeze({ ...candidate.payload, text });
    let length = 0;
    for (const _char of payload.text) if (++length > maxMessageCharacters) return "too-long";

    const releaseInput = Object.freeze({ target_text: payload.text, language, content_type: "prose" });
    let releaseToken;
    async function verifyRelease() {
      try {
        return await verifyResponse({ ...releaseInput, source_text: "", purpose: "response", release_token: releaseToken }, signal) === true;
      } catch {
        return false;
      }
    }
    try {
      if (signal?.aborted) return "stopped";
      const release = await releaseResponse(releaseInput, signal);
      if (release?.release_allowed !== true || typeof release.release_token !== "string" || !release.release_token) return "release-blocked";
      releaseToken = release.release_token;
    } catch {
      return "release-blocked";
    }
    if (!await verifyRelease()) return "release-blocked";
    if (!await authorized(entry)) return "blocked";
    if (signal?.aborted) return "stopped";

    const claim = Object.freeze({ updateId: receipt.updateId, threadId: receipt.threadId, turnId: receipt.turnId });
    const reserved = await writeReceipt(() => store.reserve(claim));
    if (reserved === false) return "already-reserved";
    if (reserved !== true) throw fail("TELEGRAM_REPLY_RECEIPT_UNCONFIRMED");

    if (signal?.aborted || !await authorized(entry) || !await verifyRelease() || !await authorized(entry) || signal?.aborted) {
      return "unconfirmed";
    }
    let messageId;
    try { messageId = await confirmedMessageId({ payload, token, fetcher, deadline, signal }); } catch { return "unconfirmed"; }
    if (messageId === undefined) return "unconfirmed";
    if (await writeReceipt(() => store.complete({ ...claim, messageId })) !== true) throw fail("TELEGRAM_REPLY_RECEIPT_UNCONFIRMED");
    return "sent";
  };
}
