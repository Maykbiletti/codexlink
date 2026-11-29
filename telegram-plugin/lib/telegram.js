import { TELEGRAM_MAX_CAPTION_CHARS, TELEGRAM_MAX_MESSAGE_CHARS } from "./attachments.js";

const DEFAULT_API_BASE_URL = "https://api.telegram.org";
const DEFAULT_REQUEST_TIMEOUT_MS = 25000;
const DEFAULT_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;

function requireToken(config) {
  if (!config.botToken) {
    throw new Error(`BLUN_TELEGRAM_BOT_TOKEN is missing in ${config.paths?.envFile || ".env"}`);
  }
}

function resolveApiBaseUrl(config) {
  const configured = String(config?.apiBaseUrl || process.env.BLUN_TELEGRAM_API_BASE_URL || "").trim();
  if (!configured) {
    return DEFAULT_API_BASE_URL;
  }
  const url = new URL(configured);
  const isOfficial = url.protocol === "https:" && url.hostname === "api.telegram.org";
  const isLoopback = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (!isOfficial && !isLoopback) {
    throw new Error("BLUN_TELEGRAM_API_BASE_URL must be https://api.telegram.org or a local loopback fixture.");
  }
  return url.origin;
}

function createTimeoutSignal(timeoutMs) {
  const safeTimeout = Math.max(Number(timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS) || DEFAULT_REQUEST_TIMEOUT_MS, 500);
  return AbortSignal.timeout(safeTimeout);
}

function classifyNetworkError(method, error) {
  const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError" || /timed?\s*out|aborted/i.test(String(error?.message || ""));
  const wrapped = new Error(`Telegram ${method} ${isTimeout ? "timed out (delivery status uncertain; do not blindly retry)" : `network error: ${error?.message || error}`}`);
  wrapped.code = isTimeout ? "TELEGRAM_UNCERTAIN_TIMEOUT" : "TELEGRAM_NETWORK_ERROR";
  wrapped.uncertain = true;
  wrapped.cause = error;
  return wrapped;
}

async function parseTelegramResponse(method, response) {
  let json;
  try {
    json = await response.json();
  } catch (error) {
    const wrapped = new Error(`Telegram ${method} returned non-JSON response (HTTP ${response.status}).`);
    wrapped.code = "TELEGRAM_INVALID_RESPONSE";
    wrapped.status = response.status;
    wrapped.cause = error;
    throw wrapped;
  }
  if (!response.ok || !json?.ok) {
    const wrapped = new Error(`Telegram ${method} failed: ${json?.description || response.status}`);
    wrapped.code = "TELEGRAM_API_ERROR";
    wrapped.status = Number(json?.error_code || response.status || 0);
    wrapped.retryAfterSeconds = Number(json?.parameters?.retry_after || 0) || undefined;
    throw wrapped;
  }
  return json.result;
}

async function telegramRequest(config, method, body, timeoutMs = config?.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS) {
  requireToken(config);
  const baseUrl = resolveApiBaseUrl(config);
  let response;
  try {
    response = await fetch(`${baseUrl}/bot${config.botToken}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json; charset=utf-8" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: createTimeoutSignal(timeoutMs)
    });
  } catch (error) {
    throw classifyNetworkError(method, error);
  }
  return parseTelegramResponse(method, response);
}

async function telegramMultipartRequest(config, method, formData, timeoutMs = config?.uploadTimeoutMs || 60000) {
  requireToken(config);
  const baseUrl = resolveApiBaseUrl(config);
  let response;
  try {
    response = await fetch(`${baseUrl}/bot${config.botToken}/${method}`, {
      method: "POST",
      body: formData,
      redirect: "error",
      signal: createTimeoutSignal(timeoutMs)
    });
  } catch (error) {
    throw classifyNetworkError(method, error);
  }
  return parseTelegramResponse(method, response);
}

export async function getUpdates(config, offset) {
  const timeout = Math.max(Number.parseInt(process.env.BLUN_TELEGRAM_GETUPDATES_TIMEOUT || String(config?.getUpdatesTimeout ?? 0), 10) || 0, 0);
  const rawAllowedUpdates = String(
    process.env.BLUN_TELEGRAM_ALLOWED_UPDATES
    || config?.allowedUpdates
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
  const requestTimeoutMs = Math.max((timeout + 15) * 1000, Number(config?.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS));
  return telegramRequest(config, "getUpdates", body, requestTimeoutMs);
}

export async function getFileInfo(config, fileId) {
  return telegramRequest(config, "getFile", {
    file_id: fileId
  });
}

export async function downloadFileBuffer(config, filePath, options = {}) {
  requireToken(config);
  const baseUrl = resolveApiBaseUrl(config);
  const maxBytes = Math.max(Number(options.maxBytes || config?.attachmentMaxBytes || DEFAULT_DOWNLOAD_MAX_BYTES), 1);
  const timeoutMs = Number(options.timeoutMs || config?.downloadTimeoutMs || 30000);
  let response;
  try {
    response = await fetch(`${baseUrl}/file/bot${config.botToken}/${filePath}`, {
      redirect: "error",
      signal: createTimeoutSignal(timeoutMs)
    });
  } catch (error) {
    throw classifyNetworkError("downloadFile", error);
  }
  if (!response.ok) {
    throw new Error(`Telegram file download failed: ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Telegram file exceeds download limit (${contentLength} bytes > ${maxBytes} bytes).`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Telegram file exceeds download limit (${buffer.byteLength} bytes > ${maxBytes} bytes).`);
    }
    return buffer;
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Telegram file exceeds download limit (${total} bytes > ${maxBytes} bytes).`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function sendMessage(config, { chatId, text, replyToMessageId, telegramThreadId, allowSendingWithoutReply = true }) {
  const result = await telegramRequest(config, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(replyToMessageId ? { reply_to_message_id: Number(replyToMessageId), allow_sending_without_reply: allowSendingWithoutReply } : {}),
    ...(telegramThreadId ? { message_thread_id: Number(telegramThreadId) } : {})
  });
  if (!Number.isSafeInteger(Number(result?.message_id))) {
    throw new Error("Telegram sendMessage returned no confirmed message_id.");
  }
  return result;
}

export async function editMessageText(config, { chatId, messageId, text }) {
  const cleanText = String(text || "").trim();
  if (!cleanText) {
    throw new Error("Edited Telegram text cannot be empty.");
  }
  if (cleanText.length > TELEGRAM_MAX_MESSAGE_CHARS) {
    throw new Error(`Edited Telegram text exceeds ${TELEGRAM_MAX_MESSAGE_CHARS} characters.`);
  }
  const numericMessageId = Number(messageId);
  if (!Number.isSafeInteger(numericMessageId) || numericMessageId <= 0) {
    throw new Error("A valid numeric message_id is required to edit a Telegram message.");
  }
  const result = await telegramRequest(config, "editMessageText", {
    chat_id: chatId,
    message_id: numericMessageId,
    text: cleanText,
    disable_web_page_preview: true
  });
  return result;
}

function buildFileFormData({ fieldName, chatId, fileBuffer, fileName, mimeType, caption, replyToMessageId, telegramThreadId, allowSendingWithoutReply }) {
  const cleanCaption = String(caption || "").trim();
  if (cleanCaption.length > TELEGRAM_MAX_CAPTION_CHARS) {
    throw new Error(`Telegram caption exceeds ${TELEGRAM_MAX_CAPTION_CHARS} characters (${cleanCaption.length}); refusing silent truncation.`);
  }
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set(fieldName, new Blob([fileBuffer], { type: mimeType || "application/octet-stream" }), fileName);
  if (cleanCaption) {
    form.set("caption", cleanCaption);
  }
  if (replyToMessageId) {
    const numericReplyId = Number(replyToMessageId);
    if (!Number.isSafeInteger(numericReplyId) || numericReplyId <= 0) {
      throw new Error("reply_to_message_id must be a positive integer.");
    }
    form.set("reply_to_message_id", String(numericReplyId));
    form.set("allow_sending_without_reply", allowSendingWithoutReply ? "true" : "false");
  }
  if (telegramThreadId) {
    const numericThreadId = Number(telegramThreadId);
    if (!Number.isSafeInteger(numericThreadId) || numericThreadId <= 0) {
      throw new Error("telegram_thread_id must be a positive integer.");
    }
    form.set("message_thread_id", String(numericThreadId));
  }
  return form;
}

export async function sendDocument(config, options) {
  const form = buildFileFormData({
    fieldName: "document",
    allowSendingWithoutReply: options.allowSendingWithoutReply === true,
    ...options
  });
  const result = await telegramMultipartRequest(config, "sendDocument", form);
  if (!Number.isSafeInteger(Number(result?.message_id))) {
    throw new Error("Telegram sendDocument returned no confirmed message_id.");
  }
  return result;
}

export async function sendPhoto(config, options) {
  const form = buildFileFormData({
    fieldName: "photo",
    allowSendingWithoutReply: options.allowSendingWithoutReply === true,
    ...options
  });
  const result = await telegramMultipartRequest(config, "sendPhoto", form);
  if (!Number.isSafeInteger(Number(result?.message_id))) {
    throw new Error("Telegram sendPhoto returned no confirmed message_id.");
  }
  return result;
}

export async function sendChatAction(config, { chatId, telegramThreadId, action = "typing" }) {
  return telegramRequest(config, "sendChatAction", {
    chat_id: chatId,
    action,
    ...(telegramThreadId ? { message_thread_id: Number(telegramThreadId) } : {})
  });
}
