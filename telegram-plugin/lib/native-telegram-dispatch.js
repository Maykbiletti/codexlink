import { AppServerClient } from "./app-server-client.js";

const fail = code => Object.assign(new Error(code), { code });
const mediaKeys = ["photo", "document", "video", "animation", "voice", "audio", "video_note", "sticker", "media_group_id"];
const turnIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const turnStatuses = new Set(["completed", "interrupted", "failed", "inProgress"]);
const knownStoreErrors = new Set([
  "TELEGRAM_QUEUE_FILE_CHANGED", "TELEGRAM_QUEUE_STATE_INVALID", "TELEGRAM_QUEUE_PATH_UNSAFE",
  "TELEGRAM_QUEUE_JOURNAL_UNSUPPORTED", "TELEGRAM_QUEUE_RECEIPT_UNCONFIRMED"
]);

export function validateNativeTelegramDispatchEndpoint(endpoint) {
  const matched = typeof endpoint === "string" && /^ws:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/.exec(endpoint);
  if (!matched || matched[0] !== endpoint || Number(matched[1]) > 65535) throw fail("TELEGRAM_DISPATCH_ENDPOINT_INVALID");
}

export function nativeTelegramText(message) {
  const text = message?.text;
  return typeof text === "string" && text.trim() && !mediaKeys.some(key => Object.hasOwn(message, key)) ? text : undefined;
}

export function isNativeTelegramTurnId(id) {
  return typeof id === "string" && turnIdPattern.test(id);
}

export function createNativeTelegramDispatcher({
  router, endpoint, receiptStore, authorize, signal, makeClient = url => new AppServerClient(url)
}) {
  validateNativeTelegramDispatchEndpoint(endpoint);
  if ([router?.restoreQueued, receiptStore?.reserve, receiptStore?.complete, authorize, makeClient].some(fn => typeof fn !== "function")) {
    throw fail("TELEGRAM_DISPATCH_HOST_INVALID");
  }
  return async entry => {
    if (signal?.aborted) return "stopped";
    const { route } = router.restoreQueued(entry);
    if (!route || !Number.isSafeInteger(entry.updateId) || entry.updateId < 0) return "blocked";
    const text = nativeTelegramText(entry.message);
    if (text === undefined) return "unsupported";

    let client;
    let phase = "preflight";
    try {
      if (await authorize(structuredClone(entry.message)) !== true) return "blocked";
      if (signal?.aborted) return "stopped";
      const threadId = route.sessionId;
      client = makeClient(endpoint);
      const read = await client.request("thread/read", { threadId, includeTurns: false });
      const thread = read?.result?.thread;
      if (thread?.id !== threadId) return "unavailable";
      if (thread.status?.type === "active" || thread.status?.type === "notLoaded") return "waiting";
      if (thread.status?.type !== "idle") return "unavailable";
      if (signal?.aborted) return "stopped";

      const claim = { updateId: entry.updateId, threadId };
      phase = "store";
      const result = await receiptStore.reserve(claim);
      if (result === false) return "already-reserved";
      if (result !== true) throw fail("TELEGRAM_QUEUE_RECEIPT_UNCONFIRMED");
      phase = "start";
      // An interrupted start cannot be distinguished from an accepted turn whose response was lost.
      if (signal?.aborted) return "unconfirmed";
      const response = await client.request("turn/start", {
        threadId, input: [{ type: "text", text, text_elements: [] }]
      }, { requireConnected: true });
      const turn = response?.result?.turn;
      if (!isNativeTelegramTurnId(turn?.id) || !turnStatuses.has(turn.status)) {
        return "unconfirmed";
      }
      phase = "store";
      if (await receiptStore.complete({ ...claim, turnId: turn.id }) !== true) {
        throw fail("TELEGRAM_QUEUE_RECEIPT_UNCONFIRMED");
      }
      return "submitted";
    } catch (error) {
      if (phase === "store") {
        throw fail(knownStoreErrors.has(error?.code) ? error.code : "TELEGRAM_QUEUE_RECEIPT_WRITE_FAILED");
      }
      return phase === "start" ? "unconfirmed" : "unavailable";
    } finally {
      try { await client?.close(); } catch { /* Do not retry a submitted turn on shutdown errors. */ }
    }
  };
}
