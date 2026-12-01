import { setTimeout as sleep } from "node:timers/promises";
import { withNativeTelegramPoller } from "./native-telegram-poller.js";
import { createNativeTelegramRouter } from "./native-telegram-routing.js";

const fail = code => Object.assign(new Error(code), { code });
const waitFor = (ms, signal) => sleep(ms, undefined, { signal });
const dispatchRetryMs = 1000;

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
  readOffset, authorize, commitUpdate, dispatchPending
}, { wait = waitFor, waitForDispatch = waitFor, closeStore = () => {} } = {}) {
  if ([readOffset, authorize, commitUpdate, wait, waitForDispatch, closeStore].some(fn => typeof fn !== "function") ||
      (dispatchPending !== undefined && typeof dispatchPending !== "function")) {
    throw fail("TELEGRAM_INGRESS_HOST_INVALID");
  }
  const router = createNativeTelegramRouter(bindings, { retiredSessionIds });
  if (signal?.aborted) return;

  const stop = dispatchPending ? new AbortController() : undefined;
  const shutdown = stop ? AbortSignal.any(signal ? [signal, stop.signal] : [stop.signal]) : signal;
  let dispatchWake;
  let dispatchRequested = false;
  const notifyDispatch = () => {
    dispatchRequested = true;
    dispatchWake?.abort();
  };
  const consume = async (poll, offset) => {
    let transportBackoffMs = 1000;
    while (!shutdown?.aborted) {
      let updates;
      try {
        updates = await poll(offset);
      } catch (error) {
        if (shutdown?.aborted && error.code === "TELEGRAM_POLLER_CLOSED") return;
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
          await wait(delayMs, shutdown);
        } catch {
          if (shutdown?.aborted) return;
          throw fail("TELEGRAM_INGRESS_WAIT_FAILED");
        }
        continue;
      }
      transportBackoffMs = 1000;

      for (const update of updates) {
        if (shutdown?.aborted) return;
        const entry = await buildEntry(update, authorize, router);
        if (shutdown?.aborted) return;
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
      if (dispatchPending && updates.length) notifyDispatch();
    }
  };
  const dispatch = async () => {
    while (!shutdown.aborted) {
      if (!dispatchRequested) {
        const wake = new AbortController();
        dispatchWake = wake;
        try {
          await waitForDispatch(dispatchRetryMs, AbortSignal.any([wake.signal, shutdown]));
        } catch {
          if (!wake.signal.aborted && !shutdown.aborted) throw fail("TELEGRAM_INGRESS_DISPATCH_WAIT_FAILED");
        } finally {
          dispatchWake = undefined;
        }
      }
      if (shutdown.aborted) break;
      dispatchRequested = false;
      await dispatchPending(router, shutdown);
    }
  };
  const run = async poll => {
    let offset;
    try {
      offset = await readOffset();
    } catch {
      throw fail("TELEGRAM_INGRESS_OFFSET_READ_FAILED");
    }
    if (!Number.isSafeInteger(offset) || offset < 0) throw fail("TELEGRAM_INGRESS_OFFSET_INVALID");
    if (!dispatchPending) return consume(poll, offset);

    await dispatchPending(router, shutdown);
    // Both workers share the lease: a hard failure stops its peer before the store can close.
    let firstFailure;
    const join = worker => worker.catch(error => {
      firstFailure ??= { error };
    }).finally(() => stop.abort());
    await Promise.all([join(consume(poll, offset)), join(dispatch())]);
    if (firstFailure) throw firstFailure.error;
  };
  await withNativeTelegramPoller({ codexHome, token, signal: shutdown, fetcher, deadline }, poll => run(poll).finally(closeStore));
}
