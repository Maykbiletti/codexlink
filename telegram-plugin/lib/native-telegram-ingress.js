import { setTimeout as sleep } from "node:timers/promises";
import { withNativeTelegramPoller } from "./native-telegram-poller.js";
import { createNativeTelegramRouter } from "./native-telegram-routing.js";

const fail = code => Object.assign(new Error(code), { code });

async function buildEntry(update, authorize, router) {
  if (!Object.hasOwn(update, "message")) return undefined;
  const message = update.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) throw fail("TELEGRAM_INGRESS_MESSAGE_INVALID");
  let allowed;
  try {
    allowed = await authorize(structuredClone(message));
  } catch {
    throw fail("TELEGRAM_INGRESS_AUTHORIZATION_FAILED");
  }
  if (allowed === false) return undefined;
  if (allowed !== true) throw fail("TELEGRAM_INGRESS_AUTHORIZATION_UNCONFIRMED");

  const { route, reason } = router.resolve(message);
  const base = { updateId: update.update_id, message: structuredClone(message) };
  // The stored route records where the item belongs, not permission to send.
  return route ? { ...base, state: "queued", route } : { ...base, state: "blocked", reason };
}

export async function runNativeTelegramIngress({
  codexHome, token, signal, fetcher, deadline, bindings, retiredSessionIds,
  readOffset, authorize, commitUpdate, dispatchPending = () => {}
}, { wait = (ms, signal) => sleep(ms, undefined, { signal }), closeStore = () => {} } = {}) {
  if ([readOffset, authorize, commitUpdate, dispatchPending, wait, closeStore].some(fn => typeof fn !== "function")) {
    throw fail("TELEGRAM_INGRESS_HOST_INVALID");
  }
  const router = createNativeTelegramRouter(bindings, { retiredSessionIds });
  if (signal?.aborted) return;

  const consume = async poll => {
    let offset;
    try {
      offset = await readOffset();
    } catch {
      throw fail("TELEGRAM_INGRESS_OFFSET_READ_FAILED");
    }
    if (!Number.isSafeInteger(offset) || offset < 0) throw fail("TELEGRAM_INGRESS_OFFSET_INVALID");
    let transportBackoffMs = 1000;
    while (!signal?.aborted) {
      await dispatchPending(router);
      if (signal?.aborted) return;
      let updates;
      try {
        updates = await poll(offset);
      } catch (error) {
        if (signal?.aborted && error.code === "TELEGRAM_POLLER_CLOSED") return;
        let delayMs;
        if (error.code === "TELEGRAM_POLL_RATE_LIMITED" && error.retryAfter !== undefined) {
          delayMs = error.retryAfter * 1000;
        } else if (error.code === "TELEGRAM_POLL_TIMEOUT" || error.code === "TELEGRAM_POLL_TRANSPORT_FAILED") {
          delayMs = transportBackoffMs;
          transportBackoffMs = Math.min(transportBackoffMs * 2, 25000);
        } else {
          throw error;
        }
        try {
          await wait(delayMs, signal);
        } catch {
          if (signal?.aborted) return;
          throw fail("TELEGRAM_INGRESS_WAIT_FAILED");
        }
        continue;
      }
      transportBackoffMs = 1000;

      for (const update of updates) {
        if (signal?.aborted) return;
        const entry = await buildEntry(update, authorize, router);
        if (signal?.aborted) return;
        const nextOffset = update.update_id + 1;
        let persisted;
        try {
          // The host commits the queue item and cursor in the same durable transaction.
          persisted = await commitUpdate({ expectedOffset: offset, nextOffset, entry });
        } catch {
          throw fail("TELEGRAM_INGRESS_COMMIT_FAILED");
        }
        if (persisted !== nextOffset) throw fail("TELEGRAM_INGRESS_COMMIT_UNCONFIRMED");
        offset = persisted;
      }
    }
  };
  await withNativeTelegramPoller({ codexHome, token, signal, fetcher, deadline }, poll => consume(poll).finally(closeStore));
}
