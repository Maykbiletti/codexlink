import { createNativeTelegramReplyReader } from "./native-telegram-reply.js";
import { nativeTelegramText } from "./native-telegram-dispatch.js";

const fail = code => Object.assign(new Error(code), { code });
const sendTimeoutMs = 15000;
const maxMessageCharacters = 4096;
const knownStoreErrors = new Set([
  "TELEGRAM_QUEUE_FILE_CHANGED", "TELEGRAM_QUEUE_STATE_INVALID", "TELEGRAM_QUEUE_PATH_UNSAFE",
  "TELEGRAM_QUEUE_JOURNAL_UNSUPPORTED", "TELEGRAM_REPLY_RECEIPT_UNCONFIRMED"
]);

export function validateNativeTelegramReplyPolicy({ language, releaseResponse, verifyResponse, classifyResponse } = {}) {
  if (classifyResponse !== undefined) {
    if (typeof classifyResponse !== "function" || [language, releaseResponse, verifyResponse].some(value => value !== undefined)) {
      throw fail("TELEGRAM_REPLY_RELEASE_POLICY_INVALID");
    }
    return;
  }
  let validLanguage = false;
  try { validLanguage = typeof language === "string" && !["auto", "all"].includes(language) &&
    Intl.getCanonicalLocales(language)[0] === language; } catch { /* Invalid locale. */ }
  const validRelease = typeof releaseResponse === "function" && typeof verifyResponse === "function";
  if (!validLanguage || !validRelease) {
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
    body: Buffer.from(JSON.stringify(payload), "utf8"),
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
  token, language, releaseResponse, verifyResponse, classifyResponse, fetcher = globalThis.fetch, deadline = AbortSignal.timeout,
  authorize, ...readerConfig
}) {
  validateNativeTelegramReplyPolicy({ language, releaseResponse, verifyResponse, classifyResponse });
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
  async function prepareLegacyDelivery(input, _claim, signal) {
    const release = await releaseResponse(input, signal);
    if (release?.release_allowed !== true || typeof release.release_token !== "string" || !release.release_token) return;
    const verify = async () => {
      try {
        return await verifyResponse({ ...input, source_text: "", purpose: "response", release_token: release.release_token }, signal) === true;
      } catch { return false; }
    };
    if (await verify()) return { consume: verify, close() {} };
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

    if (signal?.aborted) return "stopped";
    const claim = Object.freeze({ updateId: receipt.updateId, threadId: receipt.threadId, turnId: receipt.turnId });
    const ordinaryInput = classifyResponse && Object.freeze({ source_text: nativeTelegramText(entry.message), target_text: payload.text });
    async function isOrdinary() {
      try { return await classifyResponse(ordinaryInput, claim, signal) === "response"; }
      catch { return false; }
    }
    let delivery;
    if (classifyResponse) {
      if (!await isOrdinary()) return "release-blocked";
    } else {
      const releaseInput = Object.freeze({ target_text: payload.text, language, content_type: "prose" });
      try { delivery = await prepareLegacyDelivery(releaseInput, claim, signal); }
      catch { return "release-blocked"; }
      if (!delivery || typeof delivery.consume !== "function" || typeof delivery.close !== "function") return "release-blocked";
    }
    try {
      if (!await authorized(entry)) return "blocked";
      if (signal?.aborted) return "stopped";
      const reserved = await writeReceipt(() => store.reserve(claim));
      if (reserved === false) return "already-reserved";
      if (reserved !== true) throw fail("TELEGRAM_REPLY_RECEIPT_UNCONFIRMED");

      if (signal?.aborted || !await authorized(entry)) return "unconfirmed";
      try {
        if ((classifyResponse ? await isOrdinary() : await delivery.consume()) !== true) return "unconfirmed";
      } catch { return "unconfirmed"; }
      if (!await authorized(entry) || signal?.aborted) return "unconfirmed";
      let messageId;
      try { messageId = await confirmedMessageId({ payload, token, fetcher, deadline, signal }); } catch { return "unconfirmed"; }
      if (messageId === undefined) return "unconfirmed";
      if (await writeReceipt(() => store.complete({ ...claim, messageId })) !== true) throw fail("TELEGRAM_REPLY_RECEIPT_UNCONFIRMED");
      return "sent";
    } finally {
      await delivery?.close();
    }
  };
}
