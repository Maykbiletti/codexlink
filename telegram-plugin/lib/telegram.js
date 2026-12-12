import https from "node:https";

function requireToken(config) {
  if (!config.botToken) {
    throw new Error(`BLUN_TELEGRAM_BOT_TOKEN is missing in ${config.paths.envFile}`);
  }
}

async function telegramRequest(config, method, body) {
  requireToken(config);
  const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json; charset=utf-8" } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await response.json();
  if (!json.ok) {
    throw new Error(`Telegram ${method} failed: ${json.description || response.status}`);
  }
  return json.result;
}

export async function verifyMenuBot(config) {
  const bot = await telegramRequest(config, "getMe", {});
  if (bot?.is_bot !== true || String(bot.id) !== config.botToken.split(":")[0] ||
      typeof bot.username !== "string" || !/^[a-zA-Z0-9_]+$/.test(bot.username)) {
    throw new Error("Telegram did not confirm the configured bot.");
  }
  return bot.username.toLowerCase();
}

export async function getUpdates(config, offset) {
  const timeout = Math.max(Number.parseInt(process.env.BLUN_TELEGRAM_GETUPDATES_TIMEOUT || "0", 10) || 0, 0);
  const rawAllowedUpdates = String(
    process.env.BLUN_TELEGRAM_ALLOWED_UPDATES
    || "message,edited_message,channel_post,edited_channel_post"
  ).trim();
  const allowedUpdates = rawAllowedUpdates
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const body = { offset, timeout };
  if (allowedUpdates.length > 0 && rawAllowedUpdates.toLowerCase() !== "all") {
    body.allowed_updates = allowedUpdates;
  }
  return telegramRequest(config, "getUpdates", body);
}

export async function getFileInfo(config, fileId) {
  return telegramRequest(config, "getFile", {
    file_id: fileId
  });
}

export async function downloadFileBuffer(config, filePath) {
  requireToken(config);
  const response = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${filePath}`);
  if (!response.ok) {
    throw new Error(`Telegram file download failed: ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

// Do not reuse a polling socket for a non-idempotent write. Once the payload
// has been submitted, a lost response does not imply a failed delivery.
function postReply(config, body, current) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    let submitted = false;
    let settled = false;
    function fail(kind = submitted ? "unknown" : "not_sent", retryAfter) {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("Telegram reply: " + kind), { delivery: kind, retryAfter }));
    }
    const req = https.request({
      hostname: "api.telegram.org", path: "/bot" + config.botToken + "/sendMessage",
      method: "POST", agent: false, signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length }
    }, res => {
      const chunks = [];
      let size = 0;
      res.on("error", () => fail());
      res.once("aborted", () => fail());
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          fail();
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.once("end", () => {
        if (settled) return;
        let json;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return fail(); }
        if (json?.ok === false && json.error_code === res.statusCode && res.statusCode >= 400 && res.statusCode < 500) {
          return fail(res.statusCode === 429 ? "rate_limited" : "rejected", json.parameters?.retry_after);
        }
        const result = json?.result;
        if (res.statusCode !== 200 || json?.ok !== true ||
            !Number.isSafeInteger(result?.message_id) || result.message_id <= 0 ||
            String(result.chat?.id) !== String(body.chat_id)) return fail();
        settled = true;
        resolve(result);
      });
    });
    req.on("error", () => fail());
    req.once("close", () => fail());
    req.once("socket", socket => socket.once("secureConnect", () => {
      if (settled || req.destroyed) return;
      try {
        if (!current()) {
          fail("revoked");
          req.destroy();
          return;
        }
        submitted = true;
        req.end(payload);
      } catch {
        fail();
        req.destroy();
      }
    }));
  });
}

export async function sendMessage(config, { chatId, text, replyToMessageId, telegramThreadId, current = () => true }) {
  requireToken(config);
  const body = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(replyToMessageId ? { reply_to_message_id: Number(replyToMessageId), allow_sending_without_reply: true } : {}),
    ...(telegramThreadId ? { message_thread_id: Number(telegramThreadId) } : {})
  };
  try { return await postReply(config, body, current); }
  catch (error) {
    if (error.delivery !== "not_sent") throw error;
    return postReply(config, body, current);
  }
}

export async function sendChatAction(config, { chatId, telegramThreadId, action = "typing" }) {
  return telegramRequest(config, "sendChatAction", {
    chat_id: chatId,
    action,
    ...(telegramThreadId ? { message_thread_id: Number(telegramThreadId) } : {})
  });
}
