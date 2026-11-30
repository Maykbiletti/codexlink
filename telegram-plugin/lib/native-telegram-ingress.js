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
  readOffset, authorize, commitUpdate
}, { wait = (ms, signal) => sleep(ms, undefined, { signal }) } = {}) {
  if ([readOffset, authorize, commitUpdate, wait].some(fn => typeof fn !== "function")) {
    throw fail("TELEGRAM_INGRESS_HOST_INVALID");
  }
  const router = createNativeTelegramRouter(bindings, { retiredSessionIds });
  if (signal?.aborted) return;

  await withNativeTelegramPoller({ codexHome, token, signal, fetcher, deadline }, async poll => {
    let offset;
    try {
      offset = await readOffset();
    } catch {
      throw fail("TELEGRAM_INGRESS_OFFSET_READ_FAILED");
    }
    if (!Number.isSafeInteger(offset) || offset < 0) throw fail("TELEGRAM_INGRESS_OFFSET_INVALID");
    while (!signal?.aborted) {
      let updates;
      try {
        updates = await poll(offset);
      } catch (error) {
        if (signal?.aborted && error.code === "TELEGRAM_POLLER_CLOSED") return;
        if (error.code !== "TELEGRAM_POLL_RATE_LIMITED" || error.retryAfter === undefined) throw error;
        try {
          await wait(error.retryAfter * 1000, signal);
        } catch {
          if (signal?.aborted) return;
          throw fail("TELEGRAM_INGRESS_WAIT_FAILED");
        }
        continue;
      }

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
  });
}
