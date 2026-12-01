import { createHash, createHmac, randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { isNativeTelegramTurnId } from "./native-telegram-dispatch.js";

const fail = code => Object.assign(new Error(code), { code });
// The upstream client uses 10 seconds for local operations, 75 for isolated response review.
const localTimeoutMs = 10000;
const reviewTimeoutMs = 75000;
const maxFrameBytes = 8 * 1024 * 1024;
const emptySourceDigest = createHash("sha256").update("").digest("hex");
const channel = "codexlink-telegram";

function guardRequestConfig({ endpoint, serviceToken }) {
  const match = typeof endpoint === "string" && /^tcp:(127\.0\.0\.1|::1):([1-9]\d{0,4})$/.exec(endpoint);
  if (!match || match[0] !== endpoint || Number(match[2]) > 65535 ||
      typeof serviceToken !== "string" || !serviceToken.trim() || serviceToken.trim() !== serviceToken) {
    throw fail("TELEGRAM_GUARD_CONFIG_INVALID");
  }
  return { host: match[1], port: Number(match[2]) };
}

function connectGuard(config) {
  const address = guardRequestConfig(config);
  return (fields, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail("TELEGRAM_GUARD_STOPPED"));
    const request = Buffer.from(JSON.stringify({ ...fields, service_token: config.serviceToken }) + "\n");
    if (request.length > maxFrameBytes) return reject(fail("TELEGRAM_GUARD_FRAME_INVALID"));
    const socket = createConnection(address);
    const timer = setTimeout(() => settle(fail("TELEGRAM_GUARD_TIMEOUT")),
      fields.operation === "release" ? reviewTimeoutMs : localTimeoutMs);
    const stop = () => settle(fail("TELEGRAM_GUARD_STOPPED"));
    let done = false;
    let size = 0;
    const chunks = [];
    function settle(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    socket.once("connect", () => { if (!done) socket.write(request); });
    socket.once("error", () => settle(fail("TELEGRAM_GUARD_UNAVAILABLE")));
    socket.once("close", () => settle(fail("TELEGRAM_GUARD_FRAME_INVALID")));
    socket.on("data", chunk => {
      const end = chunk.indexOf(10);
      const data = end === -1 ? chunk : chunk.subarray(0, end);
      size += data.length;
      if (size >= maxFrameBytes || (end !== -1 && end !== chunk.length - 1)) {
        return settle(fail("TELEGRAM_GUARD_FRAME_INVALID"));
      }
      chunks.push(data);
      if (end === -1) return;
      try {
        const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
        if (!result || Object.getPrototypeOf(result) !== Object.prototype) throw fail("TELEGRAM_GUARD_FRAME_INVALID");
        settle(undefined, result);
      } catch {
        settle(fail("TELEGRAM_GUARD_FRAME_INVALID"));
      }
    });
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

export function createNativeTelegramGuardDelivery({ endpoint, serviceToken, botToken, language, agentId, classifyResponse }) {
  if (typeof botToken !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(botToken) ||
      typeof agentId !== "string" || !agentId.trim() || agentId.trim() !== agentId ||
      typeof classifyResponse !== "function") throw fail("TELEGRAM_GUARD_CONFIG_INVALID");
  const call = connectGuard({ endpoint, serviceToken });
  let busy = false;
  const pass = value => value?.status === "PASS";
  const proof = value => typeof value === "string" && value.length > 0;
  return Object.freeze({
    async checkReady(signal) {
      const status = await call({ operation: "health" }, signal);
      if (status?.status !== "ok" || status.service !== "blun-language-guard" || status.isolated_key !== true ||
          status.self_test?.response_review_configured !== true) throw fail("TELEGRAM_GUARD_NOT_READY");
    },
    policy: Object.freeze({
      language,
      async prepareDelivery(exact, claim, signal) {
        if (busy || signal?.aborted || exact?.language !== language || exact.content_type !== "prose" ||
            typeof exact.target_text !== "string" || !exact.target_text.isWellFormed() || !exact.target_text.trim() ||
            !isNativeTelegramTurnId(claim?.threadId) || !isNativeTelegramTurnId(claim?.turnId) ||
            !Number.isSafeInteger(claim?.updateId) || claim.updateId < 0) return;
        busy = true;
        let handedOff = false, close;
        try {
          // Classification is required from the host, never from a model-supplied label.
          if (await classifyResponse(exact, claim, signal) !== "response" || signal?.aborted) return;
          const identity = {
            session_id: createHmac("sha256", botToken).update(`codexlink-telegram-delivery-v1:${claim.threadId}`).digest("hex"),
            session_epoch: randomBytes(32).toString("hex")
          };
          const fields = { task_kind: "response", target_text: exact.target_text, language, content_type: "prose",
            ...identity, agent_id: agentId, channel };
          let closed = false, spent = false;
          close = async () => {
            if (closed) return;
            closed = true;
            try { await call({ operation: "retire_session_epoch", ...identity }); }
            catch { /* No retry; the next candidate never uses the same epoch. */ }
            finally { busy = false; }
          };
          const registered = await call({ operation: "register_session_epoch", ...identity }, signal);
          if (!pass(registered) || registered.registered !== true) return;
          const prepared = await call({ operation: "prepare_response_review", ...fields }, signal);
          if (!pass(prepared) || !proof(prepared.review_context_token)) return;
          const released = await call({ operation: "release", ...fields, source_text: "",
            review_context_token: prepared.review_context_token }, signal);
          if (!pass(released) || released.release_allowed !== true || !proof(released.release_token) ||
              !/^[0-9a-f]{64}$/.test(released.response_review_sha256 ?? "")) return;
          const grant = await call({ operation: "authorize_delivery", ...fields, source_text: "",
            release_token: released.release_token }, signal);
          if (!pass(grant) || grant.valid !== true || !proof(grant.delivery_grant) || signal?.aborted) return;
          handedOff = true;
          return Object.freeze({
            async consume() {
              if (closed || spent || signal?.aborted) return false;
              spent = true;
              try {
                const result = await call({ operation: "consume_delivery", ...fields, source_sha256: emptySourceDigest,
                  delivery_grant: grant.delivery_grant }, signal);
                return pass(result) && result.valid === true && !closed && !signal?.aborted;
              } catch { return false; }
            },
            close
          });
        } catch {
          return undefined;
        } finally {
          if (!handedOff) {
            if (close) await close();
            else busy = false;
          }
        }
      }
    })
  });
}
