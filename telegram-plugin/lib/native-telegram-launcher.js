import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { validateNativeTelegramDispatchEndpoint } from "./native-telegram-dispatch.js";
import { createNativeTelegramGuardDelivery } from "./native-telegram-guard-service.js";
import { replyToNativeTelegramStoredTurn, runNativeTelegramQueue } from "./native-telegram-queue.js";
import { createNativeTelegramRouter } from "./native-telegram-routing.js";
import { validateNativeTelegramReplyPolicy } from "./native-telegram-send.js";

const fail = code => Object.assign(new Error(code), { code });

function retirementCheck(codexHome, token) {
  const digest = createHash("sha256").update(token).digest("hex");
  const marker = join(codexHome, "channels", "telegram-poller-locks", digest + ".native-only");
  let first;
  return () => {
    try {
      const current = lstatSync(marker, { bigint: true });
      if (!current.isFile() || current.nlink !== 1n || current.size !== 0n ||
          relative(marker, realpathSync.native(marker)) !== "") throw fail("TELEGRAM_NATIVE_RETIREMENT_REQUIRED");
      if (first && (current.ino !== first.ino || current.dev !== first.dev || current.birthtimeNs !== first.birthtimeNs)) {
        throw fail("TELEGRAM_NATIVE_RETIREMENT_REQUIRED");
      }
      first ??= current;
    } catch { throw fail("TELEGRAM_NATIVE_RETIREMENT_REQUIRED"); }
  };
}

async function withManagedNativeTelegram({
  codexHome, token, dispatchEndpoint, bindings, retiredSessionIds, initialOffset, signal, authorize, guard
}, dependencies, use) {
  if (typeof codexHome !== "string" || !isAbsolute(codexHome) ||
      typeof token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(token) || typeof authorize !== "function" ||
      !Array.isArray(bindings) || !bindings.length) throw fail("TELEGRAM_NATIVE_LAUNCH_CONFIG_INVALID");
  validateNativeTelegramDispatchEndpoint(dispatchEndpoint);
  const routes = structuredClone(bindings);
  const retired = structuredClone(retiredSessionIds);
  createNativeTelegramRouter(routes, { retiredSessionIds: retired });
  if (signal?.aborted) throw fail("TELEGRAM_NATIVE_LAUNCH_STOPPED");

  const retirement = retirementCheck(codexHome, token);
  retirement();
  const stop = new AbortController();
  const shutdown = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let retirementLost = false;
  function requireRetirement() {
    try { retirement(); }
    catch (error) {
      retirementLost = true;
      stop.abort();
      throw error;
    }
  }
  const guardedFetch = fetcher => (url, init) => {
    requireRetirement();
    shutdown.throwIfAborted();
    return fetcher(url, init);
  };
  const release = createNativeTelegramGuardDelivery({ ...guard, botToken: token });
  validateNativeTelegramReplyPolicy(release.policy);
  await release.checkReady(shutdown);
  requireRetirement();
  try {
    return await use({
      codexHome, token, dispatchEndpoint, bindings: routes, retiredSessionIds: retired, initialOffset, signal: shutdown,
      replyPolicy: release.policy, fetcher: guardedFetch(dependencies?.pollFetcher ?? globalThis.fetch),
      authorize(message) {
        requireRetirement();
        return authorize(message);
      }
    }, { makeClient: dependencies?.makeClient, sendFetcher: guardedFetch(dependencies?.sendFetcher ?? globalThis.fetch) });
  } finally {
    stop.abort();
    if (retirementLost) throw fail("TELEGRAM_NATIVE_RETIREMENT_REQUIRED");
  }
}

// Trusted host entry points. They do not provision sessions, create the retirement marker,
// stop a legacy process, or accept a caller-supplied release policy.
export function launchManagedNativeTelegram(options, dependencies) {
  return withManagedNativeTelegram(options, dependencies, runNativeTelegramQueue);
}

export function replyManagedNativeTelegram(options, request, dependencies) {
  return withManagedNativeTelegram(options, dependencies, (runtime, calls) => replyToNativeTelegramStoredTurn(runtime, request, calls));
}

export function checkManagedNativeTelegram(options) {
  return withManagedNativeTelegram(options, undefined, () => "ready");
}
