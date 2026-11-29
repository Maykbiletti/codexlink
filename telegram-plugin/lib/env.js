import { readFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { parseAllowedSendRoots } from "./attachments.js";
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

export function loadConfig() {
  ensureStateLayout();
  const paths = getPaths();
  const fileEnv = readDotEnvFile(paths.envFile);
  const legacyEnv = readDotEnvFile(`${paths.legacyRoot}\\.env`);
  const fallbackEnv = { ...legacyEnv };
  delete fallbackEnv.BLUN_TELEGRAM_AGENT_NAME;
  delete fallbackEnv.BLUN_TELEGRAM_STATE_DIR;
  delete fallbackEnv.BLUN_TELEGRAM_THREAD_ID;
  const env = { ...fallbackEnv, ...process.env, ...fileEnv };
  const defaultRelayFile = defaultTeamRelayFile(paths);
  const legacyDefaultRelayFile = join(paths.codexHome, "channels", "blun-team-relay.jsonl");
  const teamRelayUrl = env.BLUN_TELEGRAM_TEAM_RELAY_URL?.trim() || "";
  const configuredTeamRelayFile = env.BLUN_TELEGRAM_TEAM_RELAY_FILE?.trim() || "";
  const teamRelayFile = configuredTeamRelayFile && !samePath(configuredTeamRelayFile, legacyDefaultRelayFile)
    ? configuredTeamRelayFile
    : (teamRelayUrl ? "" : defaultRelayFile);
  const teamRelayMode = env.BLUN_TELEGRAM_TEAM_RELAY_MODE?.trim().toLowerCase() || "both";
  const allowedChatIds = parseAllowedChatIds(env.BLUN_TELEGRAM_ALLOWED_CHAT_ID || env.TELEGRAM_ALLOWED_CHAT_ID || "");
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
    botToken: env.BLUN_TELEGRAM_BOT_TOKEN?.trim() || env.TELEGRAM_BOT_TOKEN?.trim() || "",
    apiBaseUrl: env.BLUN_TELEGRAM_API_BASE_URL?.trim() || "",
    requestTimeoutMs: Number.parseInt(env.BLUN_TELEGRAM_REQUEST_TIMEOUT_MS || "25000", 10) || 25000,
    uploadTimeoutMs: Number.parseInt(env.BLUN_TELEGRAM_UPLOAD_TIMEOUT_MS || "60000", 10) || 60000,
    downloadTimeoutMs: Number.parseInt(env.BLUN_TELEGRAM_DOWNLOAD_TIMEOUT_MS || "30000", 10) || 30000,
    plainTextMode: /^(1|true|yes|on)$/i.test(env.BLUN_TELEGRAM_PLAIN_TEXT || ""),
    ownerChatId: env.BLUN_TELEGRAM_OWNER_CHAT_ID?.trim() || "",
    cleanTuiHookEnabled: /^(1|true|yes|on)$/i.test(env.BLUN_TELEGRAM_CLEAN_TUI_HOOK || ""),
    cleanTuiTagOnly: /^(1|true|yes|on)$/i.test(env.BLUN_TELEGRAM_CLEAN_TUI_TAG_ONLY || ""),
    allowedUpdates: env.BLUN_TELEGRAM_ALLOWED_UPDATES?.trim() || "",
    allowedChatId: allowedChatIds[0] || "",
    allowedChatIds,
    mentionNames,
    otherAgentNames,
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
    allowedSendRoots: parseAllowedSendRoots(env.BLUN_TELEGRAM_ALLOWED_SEND_ROOTS || ""),
    exchangeDir: env.BLUN_TELEGRAM_EXCHANGE_DIR?.trim() || paths.attachmentsDir,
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
