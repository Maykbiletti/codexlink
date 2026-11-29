import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startQueuedTextTurnOverWs } from "./app-server-client.js";
import { runMnemoRuntimeSync } from "./mnemo-policy.js";
import {
  buildCleanVisiblePrompt,
  buildHiddenTurnContext,
  deleteTurnContextHandoff,
  writeTurnContextHandoff
} from "./prompt-handoff.js";

const here = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = join(here, "..", "..");

function repairMojibake(value) {
  const input = String(value || "");
  if (!input || !/[ÃÂâð]/.test(input)) {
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

function compactInboundLabel(message) {
  const user = repairMojibake(String(message.user || "Unbekannt")).trim() || "Unbekannt";
  const group = repairMojibake(String(message.groupTitle || "")).trim();
  const chatType = String(message.chatType || "").trim();

  if (group || chatType === "group" || chatType === "supergroup") {
    return `${user} @ ${group || "Gruppe"} schrieb:`;
  }

  return `${user} schrieb:`;
}

function normalizeWhitespace(text) {
  return repairMojibake(String(text || ""))
    .replace(/\r/g, " ")
    .replace(/\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstMeaningfulLine(lines) {
  for (const raw of lines) {
    const line = String(raw || "").trim();
    if (!line) {
      continue;
    }
    if (/^---\s*BRIEF/i.test(line) || /^---\s*BRIEF END/i.test(line)) {
      continue;
    }
    if (/^##\s*(Title|Project|Request|Constraints|Acceptance|Report Back)\s*$/i.test(line)) {
      continue;
    }
    return line;
  }
  return "";
}

function summarizeBrief(text) {
  const raw = String(text || "");
  const lines = raw.split(/\r?\n/);
  const briefHeader = lines.find((line) => /^---\s*BRIEF\b/i.test(String(line || "").trim())) || "";
  const idMatch = briefHeader.match(/\bid=(\d+)/i);
  const fromMatch = briefHeader.match(/\bfrom=([^\s]+)/i);
  const titleIndex = lines.findIndex((line) => /^##\s*Title\s*$/i.test(String(line || "").trim()));
  const titleLine = titleIndex >= 0 ? firstMeaningfulLine(lines.slice(titleIndex + 1, titleIndex + 4)) : "";
  const firstLine = firstMeaningfulLine(lines);
  let detail = titleLine || firstLine || "Neuer Brief";
  detail = detail.replace(/^\[IDLE-CYCLE\]\s*/i, "IDLE-CYCLE: ");
  detail = normalizeWhitespace(detail);
  const from = fromMatch ? fromMatch[1] : "Brief";
  const idPart = idMatch ? ` #${idMatch[1]}` : "";
  if (from === "mnemo-idle-loop") {
    const compactIdle = detail
      .replace(/^IDLE-CYCLE:\s*/i, "")
      .replace(/^Pull project_state,\s*/i, "")
      .replace(/generate proposals via mem_propose,\s*/i, "proposals, ")
      .replace(/ship if ship_eligible\.?/i, "ship-check")
      .replace(/Mode:\s*autonomous\.?/i, "auto")
      .trim();
    return `Mnemo Idle${idPart}: ${compactIdle || "IDLE-CYCLE"}`;
  }
  return `Brief von ${from}${idPart}: ${detail}`;
}

function compactInboundText(message) {
  const text = String(message.text || "").trim();
  if (!text) {
    if (Array.isArray(message.attachments) && message.attachments.length > 0) {
      return "hat eine Datei per Telegram gesendet.";
    }
    return "";
  }
  if (/^---\s*BRIEF\b/i.test(text)) {
    return summarizeBrief(text);
  }
  return text;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) {
    return "";
  }
  if (value < 1024) {
    return `${Math.round(value)} B`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAttachmentInstructions(message) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (attachments.length === 0) {
    return [];
  }

  const lines = [
    "",
    "Telegram-Anhang:"
  ];

  for (const attachment of attachments) {
    if (attachment?.error) {
      lines.push(`- ${attachment.kind || "Datei"} konnte nicht geladen werden: ${attachment.error}`);
      continue;
    }
    const label = attachment.isImage ? "Bild/Screenshot" : (attachment.kind || "Datei");
    const meta = [
      attachment.mimeType,
      formatBytes(attachment.sizeBytes)
    ].filter(Boolean).join(", ");
    const name = attachment.originalName || attachment.safeName || "telegram-file";
    lines.push(`- ${label}: ${name}${meta ? ` (${meta})` : ""}`);
    lines.push(`  Lokaler Pfad: ${attachment.localPath}`);
  }

  if (attachments.some((attachment) => attachment?.isImage && attachment?.localPath)) {
    lines.push("Die Bilddatei wurde als lokaler Bild-Input an diesen Turn angehaengt. Nutze sie direkt fuer Screenshot-/UI-Analyse.");
  } else {
    lines.push("Nutze die lokalen Pfade, wenn du den Inhalt der Datei pruefen oder weiterverarbeiten sollst.");
  }

  return lines;
}

function normalizeAddressText(value) {
  return repairMojibake(String(value || ""))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isAddressOnlyPing(config, text) {
  const normalizedText = normalizeAddressText(text);
  if (!normalizedText || normalizedText.includes(" ")) {
    return false;
  }

  const names = [
    ...(Array.isArray(config.mentionNames) ? config.mentionNames : []),
    config.agentName
  ]
    .map((value) => normalizeAddressText(value))
    .filter((value) => value && value !== "default");

  return names.includes(normalizedText);
}

function buildAgentRuntimeContext(config) {
  const name = repairMojibake(String(config.displayName || config.agentName || "CodexLink")).trim() || "CodexLink";
  const lane = repairMojibake(String(config.lane || "")).trim();
  const customPrompt = repairMojibake(String(config.agentPrompt || "")).trim();
  const lines = [
    `[CodexLink Agent Context: You are ${name}.`,
    lane ? `Assigned lane: ${lane}. Stay inside this lane unless the user explicitly redirects you.` : "Stay inside your assigned profile scope.",
    "Treat short greetings or name-only pings as reachability checks, not translation/correction tasks.",
    "For a greeting, reply briefly and naturally as this agent. Do not ask whether to translate, correct, or rewrite unless the user asks for that.",
    "When writing to humans, be short, concrete, and natural. Avoid AI filler, long acknowledgements, corporate phrasing, and repeating the user's wording."
  ];
  if (customPrompt) {
    lines.push(customPrompt);
  }
  lines[lines.length - 1] = `${lines[lines.length - 1]}]`;
  return lines.join("\n");
}

export function buildPrompt(config, message) {
  const compactText = compactInboundText(message);
  const isBriefSummary = compactText.startsWith("Brief von ") || compactText.startsWith("Mnemo Idle");
  const label = isBriefSummary ? "" : compactInboundLabel(message);
  const header = [];

  if (label) {
    header.push(label);
  }
  header.push(compactText);
  const agentGroupContextBlock = String(message.agentGroupContextBlock || "").trim();
  if (agentGroupContextBlock) {
    header.push("", agentGroupContextBlock);
  }
  header.push(...formatAttachmentInstructions(message));
  return header.join("\n");

  if (message.intent === "continue_nudge") {
    header.push(
      "",
      "[Weiter-Signal: kein bloßes Ack senden. Nur antworten, wenn jetzt ein konkretes Ergebnis, Blocker oder eine Entscheidung sichtbar gemacht werden muss.]"
    );
  }

  if (String(message.relevance || "").toLowerCase() === "observe") {
    header.push(
      "",
      "[Kontext: still mitlesen. Nur handeln bei direkter Frage, eigener Zustaendigkeit oder klarem Risiko.]"
    );
  }

  if (isAddressOnlyPing(config, compactText)) {
    header.push(
      "",
      "[Ping: Der User prueft nur, ob du erreichbar bist. Antworte kurz, dass du da bist. Starte keine Suche und keinen Tool-Lauf.]"
    );
  }

  return header.join("\n");
}

function buildVisibleConsoleText(config, message) {
  const compactText = compactInboundText(message);
  const isBriefSummary = compactText.startsWith("Brief von ") || compactText.startsWith("Mnemo Idle");
  const parts = [];
  if (!isBriefSummary) {
    parts.push(compactInboundLabel(message));
  }
  parts.push(compactText);
  if (message.mnemoContextBlock) {
    parts.push(message.mnemoContextBlock.trim());
  }
  if (message.agentGroupContextBlock) {
    parts.push(String(message.agentGroupContextBlock).trim());
  }
  parts.push(...formatAttachmentInstructions(message));
  if (message.intent === "continue_nudge") {
    parts.push("Weiter-Signal: Bitte den laufenden Arbeitsfluss fortsetzen und nur antworten, wenn es ein konkretes Ergebnis, einen Blocker oder eine Entscheidung gibt.");
  }
  return parts
    .join("\n")
    .replace(/\s+\n/g, "\n")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function readRuntime(config) {
  try {
    if (!config?.paths?.currentRuntimeFile || !existsSync(config.paths.currentRuntimeFile)) {
      return null;
    }
    return JSON.parse(readFileSync(config.paths.currentRuntimeFile, "utf8"));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const parsed = Number.parseInt(String(pid || "0"), 10);
  if (!parsed || parsed <= 0) {
    return false;
  }
  try {
    process.kill(parsed, 0);
    return true;
  } catch {
    return false;
  }
}

function getVisibleConsoleSkipReason(config, message) {
  if (process.platform !== "win32") {
    return "not_windows";
  }
  if (!config.appServerWsUrl) {
    return "no_app_server";
  }
  const visibleConsoleMode = String(config.visibleConsoleInject || process.env.BLUN_TELEGRAM_VISIBLE_CONSOLE_INJECT || "0").trim().toLowerCase();
  if (visibleConsoleMode !== "force") {
    return "env_disabled";
  }
  if (
    config.visibleConsoleSkipAttachments
    && Array.isArray(message.attachments)
    && message.attachments.some((attachment) => attachment?.isImage && attachment?.localPath && !attachment.error)
  ) {
    return "image_attachment";
  }
  return "";
}

function visibleConsoleSubmitDelayMs(config, visibleText) {
  const text = String(visibleText || "");
  const configuredMin = Number.parseInt(String(config.visibleConsoleSubmitDelayMs || "260"), 10) || 260;
  const configuredMax = Number.parseInt(String(config.visibleConsoleSubmitMaxDelayMs || "12000"), 10) || 12000;
  const safeMax = Math.max(configuredMin, Math.min(30000, configuredMax));
  const chars = text.length;
  const lines = (text.match(/\n/g) || []).length;
  // The console input writer queues keystrokes faster than the Codex TUI can
  // consume long messages. Enter must wait for the TUI buffer, not just for
  // WriteConsoleInputW to return.
  const lengthDelay = Math.ceil(chars / 1.2);
  const lineDelay = lines * 120;
  return Math.min(safeMax, Math.max(configuredMin, 700, lengthDelay + lineDelay));
}

function injectVisibleConsole(config, message, options = {}) {
  const skipReason = getVisibleConsoleSkipReason(config, message);
  if (skipReason) {
    return { ok: false, skipped: true, reason: skipReason };
  }

  const runtime = readRuntime(config);
  const frontendPid = Number.parseInt(String(runtime?.frontend_host_pid || "0"), 10) || 0;
  if (!isPidAlive(frontendPid)) {
    return { ok: false, skipped: true, reason: "frontend_offline" };
  }

  const scriptPath = join(runtimeRoot, "telegram-console-input.ps1");
  if (!existsSync(scriptPath)) {
    return { ok: false, skipped: true, reason: "script_missing" };
  }

  const visibleText = buildVisibleConsoleText(config, message);
  if (!visibleText) {
    return { ok: false, skipped: true, reason: "empty" };
  }
  const submit = options.submit !== false;
  const submitDelayMs = visibleConsoleSubmitDelayMs(config, visibleText);

  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-TargetPid",
    String(frontendPid),
    "-Text",
    visibleText,
    "-ClearBefore"
  ];
  if (submit) {
    args.push(
      "-Submit",
      "-SubmitDelayMs",
      String(submitDelayMs)
    );
  }

  const result = spawnSync("powershell.exe", args, {
    cwd: runtimeRoot,
    encoding: "utf8",
    windowsHide: true,
    timeout: Math.max(20000, submitDelayMs + 15000)
  });

  if (result.status === 0) {
    return {
      ok: true,
      frontendPid,
      visibleText,
      submitDelayMs,
      submit
    };
  }

  return {
    ok: false,
    skipped: false,
    reason: "script_failed",
    stderr: String(result.stderr || result.error || "").trim(),
    stdout: String(result.stdout || "").trim()
  };
}

export function buildTurnInput(config, message) {
  const useCleanHook = config?.cleanTuiHookEnabled === true && Boolean(config?.paths?.turnContextDir);
  const prompt = useCleanHook ? buildCleanVisiblePrompt(config, message) : buildPrompt(config, message);
  const hiddenContext = useCleanHook ? buildHiddenTurnContext(config, message) : "";
  const input = [
    {
      type: "text",
      text: prompt,
      text_elements: []
    }
  ];

  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  for (const attachment of attachments) {
    if (!attachment?.isImage || !attachment.localPath || attachment.error) {
      continue;
    }
    input.push({
      type: "localImage",
      path: attachment.localPath
    });
  }

  return {
    prompt,
    hiddenContext,
    useCleanHook,
    input
  };
}

function isEnabledValue(value) {
  return value === true || /^(1|true|yes|on)$/i.test(String(value || ""));
}

function shouldHardBlockMnemoInject(config) {
  return isEnabledValue(config?.mnemoHardBlockInject)
    || isEnabledValue(config?.mnemoRuntimeEnforcement)
    || isEnabledValue(process.env.BLUN_MNEMO_HARD_BLOCK_INJECT)
    || isEnabledValue(process.env.BLUN_MNEMO_RUNTIME_ENFORCEMENT);
}

function shouldHardBlockMnemoSyncFailure(config) {
  return isEnabledValue(config?.mnemoHardBlockSyncFailure)
    || isEnabledValue(config?.mnemoRuntimeEnforcement)
    || isEnabledValue(process.env.BLUN_MNEMO_HARD_BLOCK_SYNC_FAILURE)
    || isEnabledValue(process.env.BLUN_MNEMO_RUNTIME_ENFORCEMENT);
}

function isMnemoSyncFailure(sync) {
  const status = String(sync?.status || "").trim().toLowerCase();
  return status === "timeout"
    || status === "error"
    || Boolean(sync?.error)
    || /Policy status:\s*(timeout|error)/i.test(String(sync?.promptBlock || ""));
}

function buildMnemoHardBlockInjectResult(sync, reason) {
  const status = sync?.status || (sync?.blocked ? "block" : "unknown");
  const auditId = sync?.auditId || "-";
  const detail = String(sync?.error || "").replace(/\s+/g, " ").slice(0, 300);
  return {
    ok: false,
    busy: false,
    code: null,
    signal: null,
    responseText: "",
    stdout: "",
    stderr: [
      "mnemo_runtime_hard_block",
      `reason=${reason || "policy"}`,
      `audit_id=${auditId}`,
      `status=${status}`,
      detail ? `detail=${detail}` : ""
    ].filter(Boolean).join(" ")
  };
}

function resolveMnemoPromptTimeoutMs(config) {
  const configured = Number.parseInt(String(config?.mnemoPromptTimeoutMs || process.env.BLUN_MNEMO_PROMPT_TIMEOUT_MS || "0"), 10);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return 12000;
}

function buildMnemoPromptTimeoutResult(timeoutMs) {
  return {
    promptBlock: `\n[Mnemo Runtime Sync]\nPolicy status: timeout\nSync error: mnemo_sync_timeout_after_${timeoutMs}ms\n[/Mnemo Runtime Sync]`,
    status: "timeout",
    blocked: false
  };
}

async function runMnemoRuntimeSyncForPrompt(config, message, threadId) {
  const timeoutMs = resolveMnemoPromptTimeoutMs(config);
  let timer = null;
  try {
    return await Promise.race([
      runMnemoRuntimeSync(config, message, threadId),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(buildMnemoPromptTimeoutResult(timeoutMs)), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function injectIntoThread(config, message, threadId) {
  const promptMessage = Object.assign({}, message, { mnemoContextBlock: message.mnemoContextBlock || "" });
  const turnInput = buildTurnInput(config, promptMessage);
  if (config.appServerWsUrl) {
    let handoffWritten = false;
    if (turnInput.useCleanHook && turnInput.hiddenContext) {
      writeTurnContextHandoff(config.paths.turnContextDir, {
        threadId,
        promptText: turnInput.prompt,
        hiddenContext: turnInput.hiddenContext
      });
      handoffWritten = true;
    }
    const result = await startQueuedTextTurnOverWs({
      wsUrl: config.appServerWsUrl,
      threadId,
      text: turnInput.prompt,
      input: turnInput.input,
      model: config.model || null,
      effort: config.reasoningEffort || null,
      personality: config.personality || null,
      timeoutMs: config.resumeTimeoutMs
    });

    if (handoffWritten && !result.ok) {
      deleteTurnContextHandoff(config.paths.turnContextDir, {
        threadId,
        promptText: turnInput.prompt
      });
    }

    if (result.ok) {
      const action = result.steered ? "turn_steered" : "turn_queued";
      return {
        ok: true,
        busy: result.busy,
        turnId: result.turnId || "",
        code: 0,
        signal: null,
        responseText: `${action} thread=${threadId} console_skip=ws_only${result.queuedBehindActiveTurn ? " behind_active_turn=1" : ""}`,
        stdout: "",
        stderr: "",
        queuedBehindActiveTurn: Boolean(result.queuedBehindActiveTurn),
        activeTurnId: result.activeTurnId || ""
      };
    }

    return {
      ok: false,
      busy: result.busy,
      turnId: result.turnId || "",
      code: null,
      signal: null,
      responseText: "",
      stdout: "",
      stderr: result.error ? String(result.error.message || result.error) : ""
    };
  }

  const safeKey = `${message.chatId}_${message.messageId}`.replace(/[^0-9A-Za-z_-]/g, "_");
  const promptFile = `${config.paths.promptsDir}\\${safeKey}.md`;
  const responseFile = `${config.paths.responsesDir}\\${safeKey}.txt`;
  writeFileSync(promptFile, turnInput.prompt, "utf8");

  return await new Promise((resolve) => {
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let settled = false;
    const command = resolveCodexCommand(config.codexBin);
    const child = spawn(
      command.file,
      command.args.concat([
        "exec",
        "resume",
        "--skip-git-repo-check",
        "-o",
        responseFile,
        threadId,
        "-"
      ]),
      command.options
    );

    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    child.on("error", (error) => {
      finish({
        ok: false,
        busy: false,
        code: null,
        signal: null,
        responseText: "",
        stdout: stdout.trim(),
        stderr: `${stderr}\n${error}`.trim()
      });
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const hardKill = setTimeout(() => {
        child.kill("SIGKILL");
      }, 3000);
      hardKill.unref?.();
    }, config.resumeTimeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.stdin.write(readFileSync(promptFile, "utf8"));
    child.stdin.end();

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const responseText = existsSync(responseFile) ? readFileSync(responseFile, "utf8").trim() : "";
      if (timedOut) {
        finish({
          ok: false,
          busy: true,
          code,
          signal,
          responseText,
          stdout: stdout.trim(),
          stderr: stderr.trim()
        });
        return;
      }
      finish({
        ok: code === 0,
        busy: false,
        code,
        signal,
        responseText,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}

function resolveCodexCommand(rawCodexBin) {
  const requested = (rawCodexBin || "codex").trim();
  if (process.platform !== "win32") {
    return {
      file: requested,
      args: [],
      options: {}
    };
  }

  const appData = process.env.APPDATA || "";
  const preferredCandidates = [
    requested,
    requested.endsWith(".cmd") ? requested : `${requested}.cmd`,
    appData ? join(appData, "npm", "codex.cmd") : "",
    appData ? join(appData, "npm", "codex") : ""
  ].filter(Boolean);

  for (const candidate of preferredCandidates) {
    if (candidate === requested || existsSync(candidate)) {
      if (candidate.toLowerCase().endsWith(".cmd")) {
        return {
          file: process.env.ComSpec || "cmd.exe",
          args: ["/d", "/s", "/c", candidate],
          options: { windowsHide: true }
        };
      }
      return {
        file: candidate,
        args: [],
        options: { windowsHide: true }
      };
    }
  }

  return {
    file: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", requested],
    options: { windowsHide: true }
  };
}
