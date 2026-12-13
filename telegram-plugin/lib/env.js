import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { ensureStateLayout, getPaths } from "./paths.js";

function readDotEnvFile(path) {
  const values = {};
  try {
    const text = readFileSync(path, "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.trim().startsWith("#") || !line.includes("=")) {
        continue;
      }
      const [rawKey, ...rest] = line.split("=");
      values[rawKey.trim()] = rest.join("=").trim();
    }
  } catch {
    return values;
  }
  return values;
}

function parseAllowedChatIds(rawValue) {
  return String(rawValue || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseMentionNames(rawValue) {
  return Array.from(new Set(
    String(rawValue || "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
  ));
}

const defaultOtherAgentNames = [
  "angel",
  "angeliathebot",
  "angelia",
  "otto",
  "ottomayksbot",
  "dieter",
  "dieterthe_bot",
  "fredrik",
  "fredrikblunbot",
  "kimi",
  "gemma"
];

function parseGroupDeliveryMode(rawValue) {
  const value = String(rawValue || "").trim().toLowerCase();
  if (["mention", "mentions", "addressed", "strict"].includes(value)) {
    return "mentions";
  }
  if (["observe", "observer", "listen", "context", "all-context", "all_context"].includes(value)) {
    return "observe";
  }
  if (["ambient", "queue", "park"].includes(value)) {
    return "ambient";
  }
  return "all";
}

function defaultTeamRelayFile(paths) {
  if (process.platform === "win32") {
    const programData = process.env.ProgramData?.trim() || "C:\\ProgramData";
    return join(programData, "Blun", "codexlink", "blun-team-relay.jsonl");
  }
  return join(paths.codexHome, "channels", "blun-team-relay.jsonl");
}

function samePath(left, right) {
  const normalizedLeft = normalize(resolve(String(left || ""))).toLowerCase();
  const normalizedRight = normalize(resolve(String(right || ""))).toLowerCase();
  return normalizedLeft === normalizedRight;
}

function menuProfile(root) {
  const file = join(root, "telegram-menu.json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !process.env.CODEXLINK_TELEGRAM_REVISION && process.env.CODEXLINK_MENU !== "1") return null;
  const closed = { chats: [], token: "" };
  if (!stat?.isFile()) return closed;
  let settings;
  try { settings = JSON.parse(readFileSync(file, "utf8")); } catch { return closed; }
  if (settings?.version !== 1 || !settings.profile || settings.profile !== process.env.BLUN_TELEGRAM_AGENT_NAME ||
      typeof settings.protectedToken !== "string" || !settings.protectedToken ||
      !Array.isArray(settings.chats) || !settings.chats.every(id =>
        typeof id === "string" && /^-?[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)))) return closed;
  const revision = createHash("sha256").update(settings.protectedToken).digest("hex");
  if (revision !== process.env.CODEXLINK_TELEGRAM_REVISION?.toLowerCase()) return closed;
  return { chats: settings.chats, token: process.env.BLUN_TELEGRAM_BOT_TOKEN || "" };
}

export function loadConfig() {
  ensureStateLayout();
  const paths = getPaths();
  const fileEnv = readDotEnvFile(paths.envFile);
  const menu = menuProfile(paths.root);
  const legacyEnv = menu ? {} : readDotEnvFile(`${paths.legacyRoot}\\.env`);
  const fallbackEnv = { ...legacyEnv };
  delete fallbackEnv.BLUN_TELEGRAM_AGENT_NAME;
  delete fallbackEnv.BLUN_TELEGRAM_STATE_DIR;
  delete fallbackEnv.BLUN_TELEGRAM_THREAD_ID;
  const env = { ...fallbackEnv, ...process.env, ...fileEnv };
  if (menu) Object.assign(env, {
    BLUN_TELEGRAM_AGENT_NAME: process.env.BLUN_TELEGRAM_AGENT_NAME,
    BLUN_TELEGRAM_MENTION_NAMES: process.env.BLUN_TELEGRAM_MENTION_NAMES,
    BLUN_TELEGRAM_SIDECAR_FORCE_RESTART: process.env.BLUN_TELEGRAM_SIDECAR_FORCE_RESTART,
    BLUN_TELEGRAM_PLUGIN_MODE: "plugin",
    BLUN_TELEGRAM_GROUP_DELIVERY: "mentions",
    BLUN_TELEGRAM_TEAM_RELAY_MODE: "off",
    BLUN_TELEGRAM_TEAM_RELAY_URL: "",
    BLUN_TELEGRAM_TEAM_RELAY_SECRET: "",
    BLUN_MNEMO_SYNC_ENABLED: "0",
    BLUN_MNEMO_TELEGRAM_CAPTURE_ENABLED: "0"
  });
  const defaultRelayFile = defaultTeamRelayFile(paths);
  const legacyDefaultRelayFile = join(paths.codexHome, "channels", "blun-team-relay.jsonl");
  const teamRelayUrl = env.BLUN_TELEGRAM_TEAM_RELAY_URL?.trim() || "";
  const configuredTeamRelayFile = env.BLUN_TELEGRAM_TEAM_RELAY_FILE?.trim() || "";
  const teamRelayFile = configuredTeamRelayFile && !samePath(configuredTeamRelayFile, legacyDefaultRelayFile)
    ? configuredTeamRelayFile
    : (teamRelayUrl ? "" : defaultRelayFile);
  const teamRelayMode = env.BLUN_TELEGRAM_TEAM_RELAY_MODE?.trim().toLowerCase() || "both";
  const allowedChatIds = menu ? menu.chats : parseAllowedChatIds(env.BLUN_TELEGRAM_ALLOWED_CHAT_ID || env.TELEGRAM_ALLOWED_CHAT_ID || "");
  const mentionNames = parseMentionNames(
    env.BLUN_TELEGRAM_MENTION_NAMES
    || env.BLUN_CODEX_AGENT
    || env.TELEGRAM_AGENT_NAME
    || env.BLUN_TELEGRAM_AGENT_NAME
    || ""
  );
  const configuredOtherAgentNames = parseMentionNames(
    env.BLUN_TELEGRAM_OTHER_AGENT_NAMES
    || env.BLUN_CODEX_OTHER_AGENTS
    || ""
  );
  const otherAgentNames = configuredOtherAgentNames.length
    ? configuredOtherAgentNames
    : defaultOtherAgentNames;
  const trustedBotSenders = parseMentionNames(
    env.BLUN_TELEGRAM_TRUSTED_BOT_SENDERS
    || env.BLUN_TELEGRAM_TRUSTED_BOTS
    || ""
  );
  return {
    paths,
    agentName: env.BLUN_TELEGRAM_AGENT_NAME?.trim() || env.TELEGRAM_AGENT_NAME?.trim() || "default",
    displayName: env.BLUN_CODEX_DISPLAY_NAME?.trim() || env.BLUN_TELEGRAM_AGENT_NAME?.trim() || env.TELEGRAM_AGENT_NAME?.trim() || "CodexLink",
    lane: env.BLUN_CODEX_LANE?.trim() || "",
    agentPrompt: env.BLUN_CODEX_AGENT_PROMPT?.trim() || "",
    menuManaged: Boolean(menu),
    steerSenderIds: menu ? (process.env.BLUN_TELEGRAM_STEER_SENDER_IDS || "").split(",")
      .map(value => value.trim()).filter(value => /^[1-9]\d*$/.test(value)) : [],
    botToken: menu ? (menu.chats.length ? menu.token : "") : env.BLUN_TELEGRAM_BOT_TOKEN?.trim() || env.TELEGRAM_BOT_TOKEN?.trim() || "",
    allowedUpdates: env.BLUN_TELEGRAM_ALLOWED_UPDATES?.trim() || "",
    allowedChatId: allowedChatIds[0] || "",
    allowedChatIds,
    mentionNames,
    otherAgentNames: menu ? [] : otherAgentNames,
    trustedBotSenders,
    codexBin: env.BLUN_TELEGRAM_CODEX_BIN?.trim() || "codex",
    appServerWsUrl: env.BLUN_TELEGRAM_APP_SERVER_WS_URL?.trim() || "",
    currentThreadId: env.BLUN_TELEGRAM_THREAD_ID?.trim() || process.env.CODEX_THREAD_ID?.trim() || "",
    resumeTimeoutMs: Number.parseInt(env.BLUN_TELEGRAM_RESUME_TIMEOUT_MS || "15000", 10) || 15000,
    pollIntervalMs: Number.parseInt(env.BLUN_TELEGRAM_POLL_INTERVAL_MS || "700", 10) || 700,
    injectIntervalMs: Number.parseInt(env.BLUN_TELEGRAM_INJECT_INTERVAL_MS || "700", 10) || 700,
    getUpdatesTimeout: Number.parseInt(env.BLUN_TELEGRAM_GETUPDATES_TIMEOUT || "0", 10) || 0,
    activeTurnRetryMs: Number.parseInt(env.BLUN_TELEGRAM_ACTIVE_TURN_RETRY_MS || "750", 10) || 750,
    idleCooldownMs: Number.parseInt(env.BLUN_TELEGRAM_IDLE_COOLDOWN_MS || "3000", 10) || 3000,
    ambientQueueTtlMs: Number.parseInt(env.BLUN_TELEGRAM_AMBIENT_QUEUE_TTL_MS || "600000", 10) || 600000,
    pendingReplyTimeoutMs: Number.parseInt(env.BLUN_TELEGRAM_PENDING_REPLY_TIMEOUT_MS || "1800000", 10) || 1800000,
    attachmentMaxBytes: Number.parseInt(env.BLUN_TELEGRAM_ATTACHMENT_MAX_BYTES || "52428800", 10) || 52428800,
    progressFallbackMs: Number.parseInt(env.BLUN_TELEGRAM_PROGRESS_FALLBACK_MS || "20000", 10) || 20000,
    progressRelayMode: env.BLUN_TELEGRAM_PROGRESS_RELAY?.trim().toLowerCase() || "status",
    teamRelayMode,
    teamRelayFile,
    teamRelayUrl,
    teamRelaySecret: env.BLUN_TELEGRAM_TEAM_RELAY_SECRET?.trim() || "",
    teamRelayHost: env.BLUN_TELEGRAM_TEAM_RELAY_HOST?.trim() || "",
    teamRelayPort: Number.parseInt(env.BLUN_TELEGRAM_TEAM_RELAY_PORT || "28787", 10) || 28787,
    teamRelayPrivate: env.BLUN_TELEGRAM_TEAM_RELAY_PRIVATE?.trim() || "0",
    teamRelayStart: env.BLUN_TELEGRAM_TEAM_RELAY_START?.trim().toLowerCase() || "tail",
    teamRelayTimeoutMs: Number.parseInt(env.BLUN_TELEGRAM_TEAM_RELAY_TIMEOUT_MS || "750", 10) || 750,
    visibleConsoleInject: env.BLUN_TELEGRAM_VISIBLE_CONSOLE_INJECT?.trim().toLowerCase() || "",
    visibleConsoleSubmitDelayMs: Number.parseInt(env.BLUN_TELEGRAM_VISIBLE_CONSOLE_SUBMIT_DELAY_MS || "260", 10) || 260,
    visibleConsoleSubmitMaxDelayMs: Number.parseInt(env.BLUN_TELEGRAM_VISIBLE_CONSOLE_SUBMIT_MAX_DELAY_MS || "12000", 10) || 12000,
    visibleConsoleSkipAttachments: /^(1|true|yes|on)$/i.test(env.BLUN_TELEGRAM_VISIBLE_CONSOLE_SKIP_ATTACHMENTS || ""),
    queueNoticeEnabled: /^(1|true|yes|on)$/i.test(env.BLUN_TELEGRAM_QUEUE_NOTICE || ""),
    dispatchMode: env.BLUN_TELEGRAM_DISPATCH_MODE?.trim() || "deferred",
    groupDeliveryMode: parseGroupDeliveryMode(
      env.BLUN_TELEGRAM_GROUP_DELIVERY
      || env.TELEGRAM_GROUP_DELIVERY
      || env.BLUN_TELEGRAM_RELEVANCE_MODE
      || "all"
    ),
    privateDmGroupGuard: !/^(0|false|no|off)$/i.test(String(env.BLUN_TELEGRAM_PRIVATE_DM_GROUP_GUARD || "1")),
    privateReplyMode: env.BLUN_TELEGRAM_PRIVATE_REPLY_MODE?.trim().toLowerCase() || "auto",
    pluginMode: env.BLUN_TELEGRAM_PLUGIN_MODE?.trim() || "inherit",
    sidecarForceRestart: /^(1|true|yes|on)$/i.test(env.BLUN_TELEGRAM_SIDECAR_FORCE_RESTART || ""),
    model: env.BLUN_CODEX_MODEL?.trim() || "",
    reasoningEffort: env.BLUN_CODEX_REASONING_EFFORT?.trim() || "",
    personality: env.BLUN_CODEX_PERSONALITY?.trim() || "",
    mnemoSyncEnabled: env.BLUN_MNEMO_SYNC_ENABLED !== "0",
    mnemoHubUrl: env.BLUN_MNEMO_HUB_URL?.trim() || env.MNEMO_HUB_URL?.trim() || "https://listing.blun.ai/mnemo",
    mnemoProject: env.BLUN_MNEMO_PROJECT?.trim() || env.BLUN_PROJECT?.trim() || "",
    mnemoHardBlockInject: /^(1|true|yes|on)$/i.test(env.BLUN_MNEMO_HARD_BLOCK_INJECT || ""),
    mnemoHardBlockSyncFailure: /^(1|true|yes|on)$/i.test(env.BLUN_MNEMO_HARD_BLOCK_SYNC_FAILURE || ""),
    mnemoRuntimeEnforcement: /^(1|true|yes|on)$/i.test(env.BLUN_MNEMO_RUNTIME_ENFORCEMENT || ""),
    mnemoPromptTimeoutMs: Number.parseInt(env.BLUN_MNEMO_PROMPT_TIMEOUT_MS || "0", 10) || 0,
    mnemoSyncTimeoutMs: Number.parseInt(env.BLUN_MNEMO_SYNC_TIMEOUT_MS || "15000", 10) || 15000,
    mnemoSyncRetryAttempts: Number.parseInt(env.BLUN_MNEMO_SYNC_RETRY_ATTEMPTS || "3", 10) || 3,
    mnemoTelegramCaptureEnabled: !/^(0|false|no|off)$/i.test(env.BLUN_MNEMO_TELEGRAM_CAPTURE_ENABLED || "1")
  };
}
