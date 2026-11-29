import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT_PATH = resolve(here, "..", "hooks", "telegram-context-hook.mjs");
const THREAD_ID_RE = /^[0-9A-Za-z._-]{1,128}$/u;
const HANDOFF_FILE_RE = /^[a-f0-9]{64}\.json$/u;
const DEFAULT_TTL_MS = 300_000;
const MAX_HANDOFF_BYTES = 256 * 1024;
const MAX_PRUNE_SCAN = 128;

function repairMojibake(value) {
  const input = String(value || "");
  if (!input || !/[ÃÂâð]/u.test(input)) {
    return input;
  }
  try {
    const repaired = Buffer.from(input, "latin1").toString("utf8");
    if (!repaired || repaired.includes("\uFFFD")) {
      return input;
    }
    return repaired;
  } catch {
    return input;
  }
}

function normalizeWhitespace(text) {
  return repairMojibake(String(text || ""))
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function buildTelegramChatScope(message) {
  const chatType = String(message?.chatType || "").trim().toLowerCase();
  const chatId = normalizeWhitespace(message?.chatId || "")
    .replace(/[\[\]]/gu, "")
    .slice(0, 48) || "unknown";
  if (chatType === "private") {
    return `[tg dm chat_id=${chatId}]`;
  }
  const groupTitle = normalizeWhitespace(message?.groupTitle || "")
    .replace(/[\[\]"\\]/gu, "'")
    .slice(0, 80)
    .trim();
  const title = groupTitle ? ` title="${groupTitle}"` : "";
  const telegramThreadId = normalizeWhitespace(message?.telegramThreadId || "")
    .replace(/[\[\]]/gu, "")
    .slice(0, 48) || "root";
  const scope = ["group", "supergroup"].includes(chatType) ? "group" : (chatType || "unknown");
  return `[tg ${scope} chat_id=${chatId}${title} topic=${telegramThreadId}]`;
}

function formatAttachmentInstructions(message) {
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  if (attachments.length === 0) return [];
  const lines = ["Telegram-Anhang:"];
  for (const attachment of attachments) {
    if (attachment?.error) {
      lines.push(`- ${attachment.kind || "Datei"} konnte nicht geladen werden: ${attachment.error}`);
      continue;
    }
    const label = attachment.isImage ? "Bild/Screenshot" : (attachment.kind || "Datei");
    const meta = [attachment.mimeType, formatBytes(attachment.sizeBytes)].filter(Boolean).join(", ");
    const name = attachment.originalName || attachment.safeName || "telegram-file";
    lines.push(`- ${label}: ${name}${meta ? ` (${meta})` : ""}`);
    if (attachment.localPath) {
      lines.push(`  Lokaler Pfad: ${attachment.localPath}`);
    }
  }
  return lines;
}

function formatBufferedConversationContext(message) {
  const buffered = Array.isArray(message?.bufferedContext) ? message.bufferedContext : [];
  if (buffered.length === 0) return [];
  const lines = ["[Buffered Telegram context from this same conversation, oldest first:]"];
  for (const entry of buffered) {
    const user = normalizeWhitespace(entry?.user || "Unbekannt") || "Unbekannt";
    const group = normalizeWhitespace(entry?.groupTitle || "");
    const chatType = String(entry?.chatType || "").trim();
    const label = (group || chatType === "group" || chatType === "supergroup")
      ? `${user} @ ${group || "Gruppe"} schrieb:`
      : `${user} schrieb:`;
    const body = repairMojibake(String(entry?.text || "")).trim()
      || (Array.isArray(entry?.attachments) && entry.attachments.length > 0 ? "hat eine Datei per Telegram gesendet." : "");
    if (!body) continue;
    lines.push(label, body);
    lines.push(...formatAttachmentInstructions(entry));
  }
  lines.push("[/Buffered Telegram context]");
  return lines;
}

export function buildCleanVisiblePrompt(config, message) {
  const user = normalizeWhitespace(message?.user || "Unbekannt") || "Unbekannt";
  const group = normalizeWhitespace(message?.groupTitle || "");
  const chatType = String(message?.chatType || "").trim().toLowerCase();
  const isGroup = Boolean(group) || chatType === "group" || chatType === "supergroup";

  let text = repairMojibake(String(message?.text || "")).trim();
  if (!text) {
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    const firstName = attachments[0]?.originalName || attachments[0]?.safeName || "";
    text = firstName ? `Datei gesendet: ${firstName}` : "hat eine Datei per Telegram gesendet.";
  }

  let badge = "[Telegram]";
  if (config?.cleanTuiTagOnly !== true) {
    badge = isGroup
      ? `[Telegram · ${group || "Gruppe"} · ${user}]`
      : `[Telegram · ${user}]`;
  }
  return `${badge} ${text}`;
}

export function buildHiddenTurnContext(config, message) {
  const sections = [];
  if (config?.agentRuntimeContextEnabled !== false) {
    sections.push(buildTelegramChatScope(message));
  }
  const user = normalizeWhitespace(message?.user || "Unbekannt") || "Unbekannt";
  const group = normalizeWhitespace(message?.groupTitle || "");
  const messageId = normalizeWhitespace(message?.messageId || "");
  const metaParts = [`Absender: ${user}`];
  if (group) metaParts.push(`Gruppe: ${group}`);
  if (messageId) metaParts.push(`message_id=${messageId}`);
  sections.push(metaParts.join(" | "));

  if (config?.mnemoPromptContextEnabled !== false && message?.mnemoContextBlock) {
    sections.push(String(message.mnemoContextBlock).trim());
  }

  const agentGroupContextBlock = String(message?.agentGroupContextBlock || "").trim();
  if (agentGroupContextBlock) {
    sections.push(agentGroupContextBlock);
  }

  const buffered = formatBufferedConversationContext(message);
  if (buffered.length > 0) {
    sections.push(buffered.join("\n"));
  }

  const attachments = formatAttachmentInstructions(message);
  if (attachments.length > 0) {
    sections.push(attachments.join("\n"));
  }

  if (message?.intent === "continue_nudge") {
    sections.push("[Weiter-Signal: kein bloßes Ack senden. Nur antworten, wenn jetzt ein konkretes Ergebnis, Blocker oder eine Entscheidung sichtbar gemacht werden muss.]");
  }
  if (String(message?.relevance || "").toLowerCase() === "observe") {
    sections.push("[Kontext: still mitlesen. Nur handeln bei direkter Frage, eigener Zuständigkeit oder klarem Risiko.]");
  }

  return sections.filter(Boolean).join("\n\n");
}

export function handoffKey(threadId, promptText) {
  const tid = String(threadId || "").trim();
  if (!THREAD_ID_RE.test(tid) || tid.includes("..")) {
    throw new Error("Invalid threadId for turn context handoff");
  }
  return sha256Hex(`${tid}\0${String(promptText || "")}`);
}

function assertSafeDirectory(dirPath) {
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  const info = lstatSync(resolved);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(resolved).toLowerCase() !== resolved.toLowerCase()) {
    throw new Error("Unsafe turn context handoff directory");
  }
  return resolved;
}

function pruneExpiredHandoffs(dirPath, nowMs) {
  let entries;
  try {
    entries = readdirSync(dirPath).filter((name) => HANDOFF_FILE_RE.test(name)).slice(0, MAX_PRUNE_SCAN);
  } catch {
    return;
  }
  for (const name of entries) {
    const file = join(dirPath, name);
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_HANDOFF_BYTES) continue;
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed?.expiresAtMs !== "number" || parsed.expiresAtMs <= nowMs) {
        unlinkSync(file);
      }
    } catch {
      try { unlinkSync(file); } catch {}
    }
  }
}

export function writeTurnContextHandoff(turnContextDir, { threadId, promptText, hiddenContext, nowMs = Date.now(), ttlMs = DEFAULT_TTL_MS }) {
  if (!hiddenContext || !String(hiddenContext).trim()) {
    return null;
  }
  const dir = assertSafeDirectory(turnContextDir);
  pruneExpiredHandoffs(dir, nowMs);

  const key = handoffKey(threadId, promptText);
  const target = join(dir, `${key}.json`);
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  const record = {
    version: 1,
    threadId: String(threadId).trim(),
    promptSha256: sha256Hex(promptText),
    hiddenContext: String(hiddenContext),
    createdAtMs: nowMs,
    expiresAtMs: nowMs + Math.max(1_000, Number(ttlMs) || DEFAULT_TTL_MS)
  };
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, "utf8") > MAX_HANDOFF_BYTES) {
    throw new Error("Turn context handoff exceeds maximum size");
  }
  try {
    writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, target);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
  return { key, path: target };
}

export function deleteTurnContextHandoff(turnContextDir, { threadId, promptText }) {
  try {
    const key = handoffKey(threadId, promptText);
    const file = join(resolve(turnContextDir), `${key}.json`);
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function consumeTurnContextHandoff(turnContextDir, { threadId, promptText, nowMs = Date.now() }) {
  let key;
  try {
    key = handoffKey(threadId, promptText);
  } catch {
    return null;
  }
  const dir = resolve(turnContextDir);
  if (!existsSync(dir)) return null;
  try {
    const dirInfo = lstatSync(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || realpathSync.native(dir).toLowerCase() !== dir.toLowerCase()) return null;
  } catch {
    return null;
  }

  const file = join(dir, `${key}.json`);
  if (!existsSync(file)) return null;

  let record;
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size < 2 || info.size > MAX_HANDOFF_BYTES) {
      return null;
    }
    if (realpathSync.native(file).toLowerCase() !== file.toLowerCase()) return null;
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  } finally {
    try { unlinkSync(file); } catch {}
  }

  if (
    record?.version !== 1
    || record?.threadId !== String(threadId).trim()
    || record?.promptSha256 !== sha256Hex(promptText)
    || typeof record?.hiddenContext !== "string"
    || typeof record?.expiresAtMs !== "number"
    || record.expiresAtMs <= nowMs
  ) {
    return null;
  }

  return record.hiddenContext;
}

export function inspectCleanTuiHookStatus(config) {
  const codexHome = config?.paths?.codexHome || "";
  const hooksJsonPath = codexHome ? join(codexHome, "hooks.json") : "";
  const scriptExists = existsSync(HOOK_SCRIPT_PATH);
  let hooksJsonRegistered = false;

  if (hooksJsonPath && existsSync(hooksJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(hooksJsonPath, "utf8").replace(/^\uFEFF/u, ""));
      const entries = Array.isArray(parsed?.hooks?.UserPromptSubmit) ? parsed.hooks.UserPromptSubmit : [];
      const normalizedScript = HOOK_SCRIPT_PATH.toLowerCase().replace(/\\/gu, "/");
      for (const group of entries) {
        const list = Array.isArray(group?.hooks) ? group.hooks : [];
        for (const item of list) {
          const cmd = String(item?.command || "").toLowerCase().replace(/\\/gu, "/");
          if (cmd.includes("telegram-context-hook.mjs") || cmd.includes(normalizedScript)) {
            hooksJsonRegistered = true;
          }
        }
      }
    } catch {
      hooksJsonRegistered = false;
    }
  }

  return {
    enabled: config?.cleanTuiHookEnabled === true,
    tagOnly: config?.cleanTuiTagOnly === true,
    scriptPath: HOOK_SCRIPT_PATH,
    scriptExists,
    hooksJsonPath,
    hooksJsonRegistered
  };
}
