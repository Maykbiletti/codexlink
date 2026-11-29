import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildPrompt, buildTurnInput } from "../telegram-plugin/lib/codex.js";
import {
  buildCleanVisiblePrompt,
  buildHiddenTurnContext,
  consumeTurnContextHandoff,
  handoffKey,
  inspectCleanTuiHookStatus,
  writeTurnContextHandoff
} from "../telegram-plugin/lib/prompt-handoff.js";

const hookScript = resolve(import.meta.dirname, "..", "telegram-plugin", "hooks", "telegram-context-hook.mjs");

const groupMessage = {
  text: "Bitte kurzen Status zur Auslieferung",
  user: "Operator",
  chatId: "-1001234567890",
  messageId: "44001",
  chatType: "supergroup",
  groupTitle: "Team Group",
  telegramThreadId: "root",
  attachments: [],
  mnemoContextBlock: "[Mnemo Runtime Turn]\nstatus: ok\n[/Mnemo Runtime Turn]"
};

const dmMessage = {
  text: "Wie ist der aktuelle Stand?",
  user: "Owner",
  chatId: "123456789",
  messageId: "2743",
  chatType: "private",
  attachments: [],
  mnemoContextBlock: "[Mnemo Runtime Turn]\nowner: true\n[/Mnemo Runtime Turn]"
};

test("clean visible prompt hides raw tg/mnemo framing while preserving readable sender and message", () => {
  const cfg = { cleanTuiHookEnabled: true, agentName: "assistant" };
  const dmVisible = buildCleanVisiblePrompt(cfg, dmMessage);
  const groupVisible = buildCleanVisiblePrompt(cfg, groupMessage);
  const tagOnlyVisible = buildCleanVisiblePrompt({ ...cfg, cleanTuiTagOnly: true }, dmMessage);

  assert.equal(dmVisible, "[Telegram · Owner] Wie ist der aktuelle Stand?");
  assert.equal(groupVisible, "[Telegram · Team Group · Operator] Bitte kurzen Status zur Auslieferung");
  assert.equal(tagOnlyVisible, "[Telegram] Wie ist der aktuelle Stand?");

  for (const visible of [dmVisible, groupVisible, tagOnlyVisible]) {
    assert.doesNotMatch(visible, /\[tg (?:dm|group|delivery)\b/);
    assert.doesNotMatch(visible, /chat_id=/);
    assert.doesNotMatch(visible, /\[Mnemo Runtime/);
  }
});

test("hidden turn context preserves full routing scope, message id, sender, Mnemo and buffered context", () => {
  const cfg = { cleanTuiHookEnabled: true, agentName: "assistant" };
  const withBuffered = {
    ...groupMessage,
    agentGroupContextBlock: "[Recent agent group catch-up]\n@otto: Release 9.1.700 live.\n[/Recent agent group catch-up]",
    bufferedContext: [{
      chatId: "-1001234567890",
      messageId: "44000",
      chatType: "supergroup",
      groupTitle: "Team Group",
      user: "Reviewer",
      text: "Vorheriger Kontext"
    }],
    attachments: [{
      originalName: "report.pdf",
      localPath: "C:\\tmp\\report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 2048,
      isImage: false
    }]
  };

  const hidden = buildHiddenTurnContext(cfg, withBuffered);
  assert.match(hidden, /\[tg group chat_id=-1001234567890 title="Team Group" topic=root\]/);
  assert.match(hidden, /message_id=44001/);
  assert.match(hidden, /Operator/);
  assert.match(hidden, /\[Mnemo Runtime Turn\]/);
  assert.match(hidden, /\[Recent agent group catch-up\]/);
  assert.match(hidden, /Release 9\.1\.700 live/);
  assert.match(hidden, /Buffered Telegram context/);
  assert.match(hidden, /Vorheriger Kontext/);
  assert.match(hidden, /C:\\tmp\\report\.pdf/);
});

test("single-use handoff delivers hidden context once, rejects cross-thread/prompt mismatch, and expires stale entries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexlink-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handoffDir = join(dir, "turn-context");
  const threadA = "0194b1a0-1234-7000-8000-000000000001";
  const threadB = "0194b1a0-1234-7000-8000-000000000002";
  const prompt = buildCleanVisiblePrompt({ cleanTuiHookEnabled: true }, dmMessage);
  const hidden = buildHiddenTurnContext({ cleanTuiHookEnabled: true }, dmMessage);

  const now = 1_700_000_000_000;
  writeTurnContextHandoff(handoffDir, { threadId: threadA, promptText: prompt, hiddenContext: hidden, nowMs: now, ttlMs: 60_000 });

  assert.equal(consumeTurnContextHandoff(handoffDir, { threadId: threadB, promptText: prompt, nowMs: now + 1000 }), null);
  assert.equal(consumeTurnContextHandoff(handoffDir, { threadId: threadA, promptText: "[Telegram · Owner] anderer Text", nowMs: now + 1000 }), null);
  assert.equal(consumeTurnContextHandoff(handoffDir, { threadId: threadA, promptText: prompt, nowMs: now + 1000 }), hidden);
  assert.equal(consumeTurnContextHandoff(handoffDir, { threadId: threadA, promptText: prompt, nowMs: now + 1001 }), null);
  assert.deepEqual(readdirSync(handoffDir), []);

  writeTurnContextHandoff(handoffDir, { threadId: threadA, promptText: prompt, hiddenContext: hidden, nowMs: now, ttlMs: 5_000 });
  assert.equal(consumeTurnContextHandoff(handoffDir, { threadId: threadA, promptText: prompt, nowMs: now + 10_000 }), null);
  assert.deepEqual(readdirSync(handoffDir), []);

  assert.throws(() => handoffKey("../escape", prompt));
});

test("UserPromptSubmit hook CLI returns additionalContext for Telegram prompt and no-op for direct human prompts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexlink-hook-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handoffDir = join(dir, "turn-context");
  const threadId = "0194b1a0-1234-7000-8000-000000000009";
  const prompt = "[Telegram · Owner] Hallo";
  const hidden = "[tg dm chat_id=123456789]\nmessage_id=10\nAbsender: Owner";

  writeTurnContextHandoff(handoffDir, { threadId, promptText: prompt, hiddenContext: hidden });

  const humanOut = execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify({ session_id: threadId, prompt: "Normal human question" }),
    env: { ...process.env, BLUN_TELEGRAM_TURN_CONTEXT_DIR: handoffDir },
    encoding: "utf8"
  });
  assert.deepEqual(JSON.parse(humanOut), {});

  const tgOut = execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify({ session_id: threadId, prompt }),
    env: { ...process.env, BLUN_TELEGRAM_TURN_CONTEXT_DIR: handoffDir },
    encoding: "utf8"
  });
  assert.deepEqual(JSON.parse(tgOut), {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: hidden
    }
  });

  const replayOut = execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify({ session_id: threadId, prompt }),
    env: { ...process.env, BLUN_TELEGRAM_TURN_CONTEXT_DIR: handoffDir },
    encoding: "utf8"
  });
  assert.deepEqual(JSON.parse(replayOut), {});
});

test("default-off preserves legacy buildPrompt verbatim and inspectCleanTuiHookStatus reports readiness honestly", (t) => {
  const legacyPrompt = buildPrompt({ agentName: "assistant" }, dmMessage);
  assert.match(legacyPrompt, /Owner schrieb:/);

  const dir = mkdtempSync(join(tmpdir(), "codexlink-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const codexHome = join(dir, ".codex");
  mkdirSync(codexHome, { recursive: true });

  const notConfigured = inspectCleanTuiHookStatus({ cleanTuiHookEnabled: true, paths: { codexHome } });
  assert.equal(notConfigured.enabled, true);
  assert.equal(notConfigured.scriptExists, true);
  assert.equal(notConfigured.hooksJsonRegistered, false);

  writeFileSync(join(codexHome, "hooks.json"), JSON.stringify({
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: `node "${hookScript}"` }] }]
    }
  }), "utf8");
  const configured = inspectCleanTuiHookStatus({ cleanTuiHookEnabled: true, paths: { codexHome } });
  assert.equal(configured.hooksJsonRegistered, true);
  assert.equal(existsSync(configured.scriptPath), true);
});

test("buildTurnInput splits visible prompt and hidden context when cleanTuiHookEnabled is true while keeping image attachments", () => {
  const msgWithImage = {
    ...groupMessage,
    attachments: [{
      originalName: "screen.png",
      localPath: "C:\\tmp\\screen.png",
      mimeType: "image/png",
      sizeBytes: 1234,
      isImage: true
    }]
  };

  const clean = buildTurnInput(
    { cleanTuiHookEnabled: true, agentName: "assistant", paths: { turnContextDir: "C:\\tmp\\tc" } },
    msgWithImage
  );
  assert.equal(clean.useCleanHook, true);
  assert.equal(clean.prompt, "[Telegram · Team Group · Operator] Bitte kurzen Status zur Auslieferung");
  assert.equal(clean.input[0].text, clean.prompt);
  assert.deepEqual(clean.input[1], { type: "localImage", path: "C:\\tmp\\screen.png" });
  assert.match(clean.hiddenContext, /\[tg group chat_id=-1001234567890/);
  assert.match(clean.hiddenContext, /\[Mnemo Runtime Turn\]/);

  const legacy = buildTurnInput(
    { cleanTuiHookEnabled: false, agentName: "assistant", paths: { turnContextDir: "C:\\tmp\\tc" } },
    msgWithImage
  );
  assert.equal(legacy.useCleanHook, false);
  assert.equal(legacy.hiddenContext, "");
  assert.match(legacy.prompt, /Operator @ Team Group schrieb:/);
});
