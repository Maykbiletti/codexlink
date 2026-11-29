#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { consumeTurnContextHandoff } from "../lib/prompt-handoff.js";

function readStdinUtf8() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function candidateHandoffDirs() {
  const dirs = [];
  const explicit = process.env.BLUN_TELEGRAM_TURN_CONTEXT_DIR?.trim();
  if (explicit) {
    dirs.push(explicit);
    return dirs;
  }
  const stateDir = process.env.BLUN_TELEGRAM_STATE_DIR?.trim();
  if (stateDir) {
    dirs.push(join(stateDir, "turn-context"));
  }
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const channelsRoot = join(codexHome, "channels");
  if (existsSync(channelsRoot)) {
    try {
      for (const entry of readdirSync(channelsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(channelsRoot, entry.name, "turn-context");
        if (existsSync(dir) && !dirs.includes(dir)) {
          dirs.push(dir);
        }
      }
    } catch {
      // Fail-safe no-op if channels root cannot be scanned.
    }
  }
  return dirs;
}

function main() {
  const raw = readStdinUtf8().trim();
  if (!raw) {
    process.stdout.write("{}");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}");
    return;
  }

  const promptText = typeof payload?.prompt === "string" ? payload.prompt : "";
  const threadId = String(payload?.session_id || payload?.thread_id || process.env.CODEX_THREAD_ID || "").trim();

  // Fast path: direct human prompts typed in Codex TUI do not start with [Telegram.
  if (!threadId || !promptText || !promptText.startsWith("[Telegram")) {
    process.stdout.write("{}");
    return;
  }

  for (const dir of candidateHandoffDirs()) {
    const additionalContext = consumeTurnContextHandoff(dir, { threadId, promptText });
    if (additionalContext) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext
        }
      }));
      return;
    }
  }

  process.stdout.write("{}");
}

main();
