import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const TELEGRAM_MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
export const TELEGRAM_MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const TELEGRAM_DEFAULT_SEND_MAX_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_MAX_CAPTION_CHARS = 1024;
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;

const BLOCKED_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker"
]);

const BLOCKED_DIR_PAIRS = [
  [".config", "gh"]
];

const BLOCKED_BASENAME_PATTERNS = [
  { label: ".env*", re: /^\.env(?:$|\.|_|-)/i },
  { label: "*.pem", re: /\.pem$/i },
  { label: "*.key", re: /\.key$/i },
  { label: "*.p12/*.pfx/*.jks/*.kdbx", re: /\.(?:p12|pfx|jks|kdbx)$/i },
  { label: "id_*", re: /^id_/i },
  { label: "credentials*", re: /^credentials(?:$|[._-])/i },
  { label: ".git-credentials/.netrc/.npmrc/.pypirc", re: /^\.(?:git-credentials|netrc|npmrc|pypirc)$/i },
  { label: "access.json", re: /^access\.json$/i },
  { label: "signing.key", re: /^signing\.key$/i },
  { label: "*.sqlite*", re: /\.sqlite/i }
];

function createPolicyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function pathsEqual(left, right, platform = process.platform) {
  const a = String(left || "");
  const b = String(right || "");
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isPathWithinDir(candidatePath, rootDir, platform = process.platform) {
  const a = platform === "win32" ? String(candidatePath || "").toLowerCase() : String(candidatePath || "");
  const b = platform === "win32" ? String(rootDir || "").toLowerCase() : String(rootDir || "");
  if (!a || !b) return false;
  const rel = relative(b, a);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function canonicalizeDirectory(dirPath) {
  const raw = String(dirPath || "").trim();
  if (!raw) return "";
  const resolvedDir = resolve(raw);
  if (existsSync(resolvedDir)) {
    try {
      return realpathSync.native(resolvedDir);
    } catch {
      return resolvedDir;
    }
  }
  return resolvedDir;
}

export function parseAllowedSendRoots(rawValue, platform = process.platform) {
  const raw = String(rawValue || "").trim();
  if (!raw) return [];
  const sepChar = platform === "win32" ? ";" : ":";
  return raw
    .split(sepChar)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function splitNormalizedSegments(canonicalPath) {
  return String(canonicalPath || "")
    .split(/[\\/]+/u)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

/**
 * Fail-closed check blocking secrets, key material, cloud/CLI credential dirs,
 * databases, and the plugin's own state directory (except its explicit inbound folder).
 *
 * Mirrors and extends Claude Code's official Telegram plugin guard
 * (`claude-plugins-official/telegram` 0.0.7 `server.ts:172-182`, `assertSendable`).
 */
export function assertNotSensitiveOrStateFile(canonicalPath, options = {}) {
  const platform = options.platform || process.platform;
  const segments = splitNormalizedSegments(canonicalPath);
  const fileBase = basename(canonicalPath);

  for (const segment of segments.slice(0, -1)) {
    if (BLOCKED_DIR_SEGMENTS.has(segment)) {
      throw createPolicyError(
        "FILE_SEND_BLOCKED_SECRET_DIR",
        `Refusing to send file from sensitive directory (${segment}).`
      );
    }
  }
  for (let i = 0; i < segments.length - 2; i += 1) {
    for (const [first, second] of BLOCKED_DIR_PAIRS) {
      if (segments[i] === first && segments[i + 1] === second) {
        throw createPolicyError(
          "FILE_SEND_BLOCKED_SECRET_DIR",
          `Refusing to send file from sensitive directory (${first}/${second}).`
        );
      }
    }
  }

  for (const rule of BLOCKED_BASENAME_PATTERNS) {
    if (rule.re.test(fileBase)) {
      throw createPolicyError(
        "FILE_SEND_BLOCKED_SECRET_NAME",
        `Refusing to send sensitive file matching blocked pattern (${rule.label}).`
      );
    }
  }

  const stateDirs = (Array.isArray(options.stateDirs) ? options.stateDirs : [options.stateDir])
    .filter(Boolean)
    .map(canonicalizeDirectory)
    .filter(Boolean);

  const inboundDirs = (Array.isArray(options.stateInboundDirs) ? options.stateInboundDirs : [options.stateInboundDir])
    .filter(Boolean)
    .map(canonicalizeDirectory)
    .filter(Boolean);

  for (const stateRoot of stateDirs) {
    if (isPathWithinDir(canonicalPath, stateRoot, platform)) {
      const insideInbound = inboundDirs.some((inboundRoot) =>
        isPathWithinDir(canonicalPath, inboundRoot, platform)
      );
      if (!insideInbound) {
        throw createPolicyError(
          "FILE_SEND_BLOCKED_PLUGIN_STATE",
          `Refusing to send plugin state file outside inbound attachments (${stateRoot}${sep}...).`
        );
      }
    }
  }
}

export function resolveAllowedSendRoots(options = {}) {
  const explicit = Array.isArray(options.allowedRoots)
    ? options.allowedRoots.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];

  if (explicit.length > 0) {
    const resolved = [];
    for (const entry of explicit) {
      const canonicalRoot = canonicalizeDirectory(entry);
      if (canonicalRoot && existsSync(canonicalRoot)) {
        resolved.push(canonicalRoot);
      }
    }
    if (resolved.length === 0) {
      throw createPolicyError(
        "FILE_SEND_NO_VALID_ALLOWED_ROOTS",
        "Configured allowed send roots contain no existing directory; refusing file send."
      );
    }
    return Array.from(new Set(resolved));
  }

  const defaults = [
    options.workingDir || process.cwd(),
    options.exchangeDir || ""
  ]
    .map((entry) => String(entry || "").trim())
    .filter(Boolean)
    .map(canonicalizeDirectory)
    .filter((entry) => entry && existsSync(entry));

  if (defaults.length === 0) {
    throw createPolicyError(
      "FILE_SEND_NO_VALID_ALLOWED_ROOTS",
      "No valid default allowed send root is available; refusing file send."
    );
  }
  return Array.from(new Set(defaults));
}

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
 * Rejects symlinks, directories, sensitive/state paths, paths outside allowed roots,
 * empty files, and oversized payloads fail-closed.
 */
export function validateLocalFileForSend(filePath, options = {}) {
  const platform = options.platform || process.platform;
  const raw = String(filePath || "").trim();
  if (!raw) {
    throw createPolicyError("FILE_SEND_PATH_REQUIRED", "An explicit file_path is required.");
  }
  const baseCwd = options.workingDir || process.cwd();
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(baseCwd, raw);
  let lstat;
  try {
    lstat = lstatSync(resolved);
  } catch (error) {
    throw createPolicyError("FILE_SEND_NOT_ACCESSIBLE", `File cannot be accessed: ${error?.code || error?.message || error}`);
  }
  if (lstat.isSymbolicLink()) {
    throw createPolicyError("FILE_SEND_SYMLINK", "Refusing to send symbolic link.");
  }
  if (!lstat.isFile()) {
    throw createPolicyError("FILE_SEND_NOT_REGULAR", "Target path must be a regular file.");
  }
  const canonical = realpathSync.native(resolved);
  if (!pathsEqual(canonical, resolved, platform)) {
    throw createPolicyError("FILE_SEND_SYMLINK_PARENT", "Refusing to send file through symlinked parent directory.");
  }

  assertNotSensitiveOrStateFile(canonical, { ...options, platform });

  const allowedRoots = resolveAllowedSendRoots(options);
  const insideAllowedRoot = allowedRoots.some((rootDir) => isPathWithinDir(canonical, rootDir, platform));
  if (!insideAllowedRoot) {
    throw createPolicyError(
      "FILE_SEND_OUTSIDE_ALLOWED_ROOTS",
      "Refusing to send file outside allowed working/exchange directories."
    );
  }

  if (lstat.size <= 0) {
    throw createPolicyError("FILE_SEND_EMPTY", "Refusing to send an empty file (0 bytes).");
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
