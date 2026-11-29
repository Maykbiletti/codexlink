import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";

export const TELEGRAM_MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
export const TELEGRAM_MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const TELEGRAM_DEFAULT_SEND_MAX_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_MAX_CAPTION_CHARS = 1024;
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;

export const MIME_BY_EXT = Object.freeze({
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".tsv": "text/tab-separated-values",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".log": "text/plain"
});

const PHOTO_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

export function guessMime(filePath, fallback = "application/octet-stream") {
  const ext = extname(String(filePath || "")).toLowerCase();
  return MIME_BY_EXT[ext] || fallback;
}

export function sanitizeFileName(name, fallback = "attachment") {
  const raw = basename(String(name || "")).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_").trim();
  const cleaned = raw.replace(/\s+/g, "_").replace(/^\.+/, "");
  return cleaned || fallback;
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Validate an explicitly chosen local file before reading it into memory.
 * Rejects symlinks, directories, empty files, and oversized payloads fail-closed.
 */
export function validateLocalFileForSend(filePath, options = {}) {
  const raw = String(filePath || "").trim();
  if (!raw) {
    throw new Error("An explicit file_path is required.");
  }
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);
  let lstat;
  try {
    lstat = lstatSync(resolved);
  } catch (error) {
    throw new Error(`File cannot be accessed: ${error?.code || error?.message || error}`);
  }
  if (lstat.isSymbolicLink()) {
    throw new Error("Refusing to send symbolic link.");
  }
  if (!lstat.isFile()) {
    throw new Error("Target path must be a regular file.");
  }
  const canonical = realpathSync.native(resolved);
  if (canonical.toLowerCase() !== resolved.toLowerCase()) {
    throw new Error("Refusing to send file through symlinked parent directory.");
  }
  if (lstat.size <= 0) {
    throw new Error("Refusing to send an empty file (0 bytes).");
  }

  const requestedKind = String(options.kind || "document").trim().toLowerCase();
  if (!["document", "photo", "auto"].includes(requestedKind)) {
    throw new Error(`Unsupported file send kind: ${requestedKind}`);
  }

  const ext = extname(canonical).toLowerCase();
  const effectiveKind = requestedKind === "auto"
    ? (PHOTO_EXTENSIONS.has(ext) && lstat.size <= TELEGRAM_MAX_PHOTO_BYTES ? "photo" : "document")
    : requestedKind;

  const protocolLimit = effectiveKind === "photo" ? TELEGRAM_MAX_PHOTO_BYTES : TELEGRAM_MAX_DOCUMENT_BYTES;
  const configuredLimit = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Number(options.maxBytes)
    : TELEGRAM_DEFAULT_SEND_MAX_BYTES;
  const maxBytes = Math.min(configuredLimit, protocolLimit);

  if (lstat.size > maxBytes) {
    throw new Error(`File exceeds size limit (${lstat.size} bytes > ${maxBytes} bytes).`);
  }

  const fileBuffer = readFileSync(canonical);
  if (fileBuffer.byteLength <= 0 || fileBuffer.byteLength > maxBytes) {
    throw new Error(`File size changed outside allowed bounds (${fileBuffer.byteLength} bytes).`);
  }

  const fileName = sanitizeFileName(options.fileName || basename(canonical), effectiveKind === "photo" ? "photo.jpg" : "document.bin");
  const mimeType = String(options.mimeType || "").trim() || guessMime(fileName);
  const sha256 = sha256Hex(fileBuffer);

  return {
    canonicalPath: canonical,
    kind: effectiveKind,
    fileName,
    mimeType,
    sizeBytes: fileBuffer.byteLength,
    sha256,
    fileBuffer
  };
}

/**
 * Convert technical Markdown output into clean, human-readable Telegram plain text.
 * Preserves real German umlauts (ä, ö, ü, ß) and strips raw **bold**, `code`, and local file links.
 */
export function formatPlainTelegramText(input) {
  let text = String(input || "").replace(/\r\n/g, "\n");
  // Convert markdown links pointing to local paths like [label](<C:/...>) to just the label.
  text = text.replace(/\[([^\]]+)\]\(<?(?:[A-Za-z]:[\\/]|file:\/\/\/)[^>)]+>?\)/g, "$1");
  // Convert web markdown links [label](https://...) to "label (https://...)".
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)");
  // Strip fenced code block markers while keeping their readable inner text.
  text = text.replace(/```[a-zA-Z0-9_-]*\n?/g, "");
  // Strip bold/italic/inline-code wrappers.
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  text = text.replace(/__([^_\n]+)__/g, "$1");
  text = text.replace(/`([^`\n]+)`/g, "$1");
  // Strip leading markdown heading hashes.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}
