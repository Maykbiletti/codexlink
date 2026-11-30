import { createHash } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const pollSeconds = 25;
const httpDeadlineMs = 35000;
// Node treats timer delays above 2^31 - 1 ms as a 1 ms delay.
const maxRetrySeconds = Math.floor((2 ** 31 - 1) / 1000);
const fail = code => Object.assign(new Error(code), { code });

function acquireLease(codexHome, token) {
  if (typeof codexHome !== "string" || !isAbsolute(codexHome)) throw fail("TELEGRAM_POLLER_LOCK_HOME_INVALID");
  const home = realpathSync.native(codexHome);
  const channels = join(home, "channels");
  const root = join(channels, "telegram-poller-locks");
  mkdirSync(channels, { recursive: true, mode: 0o700 });
  checkDirectory(channels);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDirectory(root);
  const digest = createHash("sha256").update(token).digest("hex");
  const pathname = join(root, `${digest}.native.lock`);
  let fd;
  try {
    fd = openSync(pathname, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") throw fail("TELEGRAM_POLLER_LOCKED");
    throw fail("TELEGRAM_POLLER_LOCK_OPEN_FAILED");
  }
  const release = () => {
    try {
      checkDirectory(root);
      const { dev, ino } = fstatSync(fd, { bigint: true });
      const actual = lstatSync(pathname, { bigint: true });
      if (!actual.isFile() || actual.nlink !== 1n || actual.dev !== dev || actual.ino !== ino) {
        throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
      }
      unlinkSync(pathname);
    } finally {
      closeSync(fd);
    }
  };
  try {
    writeFileSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
  } catch {
    release();
    throw fail("TELEGRAM_POLLER_LOCK_WRITE_FAILED");
  }
  return release;
}

function checkDirectory(pathname) {
  const info = lstatSync(pathname);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(pathname, realpathSync.native(pathname)) !== "") {
    throw fail("TELEGRAM_POLLER_LOCK_PATH_UNSAFE");
  }
}

async function requestUpdates({ token, offset, shutdown, deadline, fetcher }) {
  const timeout = deadline(httpDeadlineMs);
  const transport = new AbortController();
  const cancel = () => transport.abort();
  let response;
  let payload;
  let invalidBody = false;
  let upstreamFailure = false;
  try {
    for (const signal of [shutdown, timeout]) {
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    }
    transport.signal.throwIfAborted();
    response = await fetcher(`https://api.telegram.org/bot${token}/getUpdates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ offset, timeout: pollSeconds, limit: 100, allowed_updates: ["message"] }),
      signal: transport.signal
    });
    upstreamFailure = [502, 503, 504].includes(response.status);
    const discardBody = response.status === 401 || response.status === 409 || upstreamFailure;
    if (!discardBody) {
      try {
        payload = await response.json();
      } catch (error) {
        if (response.status !== 429 && !(error instanceof SyntaxError)) throw error;
        invalidBody = true;
      }
    }
    transport.signal.throwIfAborted();
    if (discardBody) cancel();
  } catch {
    if (shutdown.aborted) throw fail("TELEGRAM_POLLER_CLOSED");
    if (timeout.aborted) throw fail("TELEGRAM_POLL_TIMEOUT");
    throw fail("TELEGRAM_POLL_TRANSPORT_FAILED");
  } finally {
    shutdown.removeEventListener("abort", cancel);
    timeout.removeEventListener("abort", cancel);
  }

  if (response.status === 401 || payload?.error_code === 401) throw fail("TELEGRAM_POLL_UNAUTHORIZED");
  if (response.status === 409 || payload?.error_code === 409) throw fail("TELEGRAM_POLLER_CONFLICT");
  if (upstreamFailure) throw fail("TELEGRAM_POLL_UPSTREAM_REJECTED");
  if (response.status === 429 || payload?.error_code === 429) {
    const error = fail("TELEGRAM_POLL_RATE_LIMITED");
    const seconds = payload?.parameters?.retry_after;
    if (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= maxRetrySeconds) error.retryAfter = seconds;
    throw error;
  }
  if (invalidBody) throw fail("TELEGRAM_POLL_RESULT_INVALID");
  if (!response.ok || payload?.ok !== true) throw fail("TELEGRAM_POLL_REJECTED");
  if (!Array.isArray(payload.result) || payload.result.some((update, index, entries) =>
    !Number.isSafeInteger(update?.update_id) || update.update_id < offset || update.update_id === Number.MAX_SAFE_INTEGER ||
    index > 0 && update.update_id <= entries[index - 1].update_id)) {
    throw fail("TELEGRAM_POLL_RESULT_INVALID");
  }
  return payload.result;
}

// Only the native runner may own this capability. It does not confirm offsets:
// the caller supplies the next offset only after committing its accepted updates.
export async function withNativeTelegramPoller({ codexHome, token, signal, fetcher = globalThis.fetch, deadline = AbortSignal.timeout }, run) {
  if (typeof token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw fail("TELEGRAM_POLL_TOKEN_INVALID");
  if (signal?.aborted) throw fail("TELEGRAM_POLLER_CLOSED");
  const release = acquireLease(codexHome, token);
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  let inFlight;
  const poll = async offset => {
    if (controller.signal.aborted) throw fail("TELEGRAM_POLLER_CLOSED");
    if (inFlight) throw fail("TELEGRAM_POLL_IN_PROGRESS");
    if (!Number.isSafeInteger(offset) || offset < 0) throw fail("TELEGRAM_POLL_OFFSET_INVALID");
    const request = requestUpdates({ token, offset, shutdown: controller.signal, deadline, fetcher });
    inFlight = request;
    try {
      return await request;
    } catch (error) {
      if (error.code === "TELEGRAM_POLLER_CONFLICT" || error.code === "TELEGRAM_POLL_UNAUTHORIZED") stop();
      throw error;
    } finally {
      inFlight = undefined;
    }
  };
  try {
    return await run(poll);
  } finally {
    stop();
    signal?.removeEventListener("abort", stop);
    await inFlight?.catch(() => {});
    release();
  }
}
