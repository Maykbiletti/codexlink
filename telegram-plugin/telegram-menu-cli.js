#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  createLocalOperatorConsentChallenge,
  editMessage,
  listQueue,
  ownerDmConsentStatus,
  sendFile,
  sendOwnerDm,
  setOwnerDmConsent,
  telegramMenuSummary
} from "./lib/bridge.js";

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--photo") {
      flags.kind = "photo";
      continue;
    }
    if (token === "--document") {
      flags.kind = "document";
      continue;
    }
    if (token === "--auto") {
      flags.kind = "auto";
      continue;
    }
    if (token === "--plain") {
      flags.plainText = true;
      continue;
    }
    if (token === "--json") {
      flags.json = true;
      continue;
    }
    if (token === "--allow-private-to-group") {
      flags.allowPrivateToGroup = true;
      continue;
    }
    if (token === "--confirm-group-broadcast") {
      flags.confirmGroupBroadcast = true;
      continue;
    }
    if (["--chat", "--reply-to", "--thread", "--caption", "--limit", "--kind", "--verified-message-id"].includes(token)) {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error(`${token} erfordert einen Wert.`);
      }
      flags[token.slice(2)] = value;
      i += 1;
      continue;
    }
    positional.push(token);
  }
  return { flags, positional };
}

function formatSummary(summary) {
  const lines = [
    "BLUN Telegram-Menü (CodexLink)",
    "────────────────────────────────────────────",
    `Agent:          ${summary.displayName} (${summary.agentName})`,
    `Bot-Token:      ${summary.botTokenConfigured ? "konfiguriert (verborgen)" : "NICHT konfiguriert"}`,
    `Thread:         ${summary.currentThreadId || "(nicht gebunden)"}`,
    `Gruppenmodus:   ${summary.groupDeliveryMode}`,
    `Freigegeben:    ${summary.allowedChatIds.length ? summary.allowedChatIds.join(", ") : "(keine Chat-IDs)"}`,
    `Warteschlange:  ${summary.queueCount} gesamt (${summary.queuedCount} wartend)`,
    `Proaktive DM:   ${summary.ownerDmOptIn.enabled ? "AN (widerrufbar mit owner-dm off)" : "AUS (DSGVO-Standard)"}${summary.ownerChatConfigured ? " · Owner-Chat gesetzt" : " · Owner-Chat fehlt"}`,
    `Clean-TUI-Hook: ${summary.cleanTuiHook?.enabled ? (summary.cleanTuiHook.hooksJsonRegistered ? "AN (aktiv in hooks.json)" : "AN (hooks.json fehlt noch)") : "AUS (Standard)"}`,
    `Letzter Eingang: ${summary.lastInbound ? `${summary.lastInbound.chatId} #${summary.lastInbound.messageId} (${summary.lastInbound.ts || "-"})` : "-"}`,
    `Letzter Ausgang: ${summary.lastOutbound ? `${summary.lastOutbound.chatId} #${summary.lastOutbound.messageId} [${summary.lastOutbound.status || "confirmed"}]` : "-"}`
  ];
  return lines.join("\n");
}

function formatHelp() {
  return [
    "Verwendung: blun-codex telegram [befehl] [optionen]",
    "",
    "Befehle:",
    "  menu                         Interaktives /telegram-Menü öffnen (Standard im Terminal)",
    "  status [--json]              Status, freigegebene Chats und Warteschlange anzeigen",
    "  send-file <pfad> [optionen]  Lokale Datei oder Foto sicher über Telegram senden",
    "                               Optionen: --chat <id> --reply-to <id> --thread <id>",
    "                                         --caption <text> --photo|--document|--auto --plain",
    "  edit <msgId> <text>          Bestehende Bot-Nachricht aktualisieren (--chat <id>)",
    "  receipts [--limit <n>]       Letzte Zustellquittungen aus outbox.jsonl anzeigen",
    "  queue [--limit <n>]          Aktuelle Warteschlange anzeigen",
    "  owner-dm <status|on|off|send <text>>",
    "                               Proaktive Status-DM prüfen, ein-/ausschalten oder senden",
    "  help                         Diese Übersicht anzeigen"
  ].join("\n");
}

async function runInteractiveMenu() {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    for (;;) {
      const summary = telegramMenuSummary({ receiptLimit: 5 });
      console.log("");
      console.log(formatSummary(summary));
      console.log("");
      console.log("1) Datei oder Foto senden");
      console.log("2) Letzte Zustellquittungen anzeigen");
      console.log("3) Warteschlange anzeigen");
      console.log(`4) Proaktive Status-DM ${summary.ownerDmOptIn.enabled ? "ausschalten (widerrufen)" : "einschalten (Opt-in)"}`);
      console.log("5) Hilfe / Befehlsübersicht");
      console.log("0) Beenden");
      const choice = (await rl.question("\nAuswahl (0–5): ")).trim();
      if (choice === "0" || choice === "" || choice.toLowerCase() === "q") {
        break;
      }
      if (choice === "1") {
        const filePath = (await rl.question("Dateipfad: ")).trim();
        if (!filePath) continue;
        const chatId = (await rl.question(`Chat-ID [${summary.lastInbound?.chatId || summary.allowedChatIds[0] || ""}]: `)).trim();
        const replyTo = (await rl.question("Antwort auf Nachrichten-ID (optional): ")).trim();
        const threadId = (await rl.question("Themen-ID / Thread (optional): ")).trim();
        const caption = (await rl.question("Begleittext (optional, max. 1024 Zeichen): ")).trim();
        const kindRaw = (await rl.question("Art [document/photo/auto] (Standard: document): ")).trim().toLowerCase();
        try {
          const result = await sendFile(filePath, {
            chatId: chatId || undefined,
            replyToMessageId: replyTo || undefined,
            telegramThreadId: threadId || undefined,
            caption,
            kind: ["document", "photo", "auto"].includes(kindRaw) ? kindRaw : "document"
          });
          console.log(`Gesendet: Nachricht #${result.messageId} · Datei ${result.fileName} (${result.sizeBytes} B, SHA-256 ${result.sha256.slice(0, 12)}…)`);
        } catch (error) {
          console.error(`Fehler beim Senden: ${error?.message || error}`);
        }
      } else if (choice === "2") {
        const latest = telegramMenuSummary({ receiptLimit: 10 }).recentReceipts;
        if (!latest.length) {
          console.log("Keine Zustellquittungen vorhanden.");
        } else {
          for (const item of latest) {
            console.log(`- ${item.ts || "-"} | chat=${item.chatId} | msg=${item.messageId || "-"} | ${item.kind || "text"} | ${item.status || "confirmed"}${item.fileName ? ` | ${item.fileName}` : ""}`);
          }
        }
      } else if (choice === "3") {
        const items = listQueue(10);
        if (!items.length) {
          console.log("Warteschlange ist leer.");
        } else {
          for (const item of items) {
            console.log(`- [${item.status}] chat=${item.chatId} msg=${item.messageId} ${item.user || ""}: ${String(item.text || "").slice(0, 80)}`);
          }
        }
      } else if (choice === "4") {
        const next = !summary.ownerDmOptIn.enabled;
        if (next) {
          const challenge = createLocalOperatorConsentChallenge();
          console.log(`DSGVO Art. 7 Einwilligung: Zum Aktivieren der proaktiven Status-DM bitte genau folgenden Code eingeben: ${challenge.code}`);
          const typed = (await rl.question("Bestätigungscode (leer zum Abbrechen): ")).trim();
          if (!typed) {
            console.log("Abgebrochen — Status-DM bleibt AUS.");
            continue;
          }
          try {
            const updated = setOwnerDmConsent(true, {
              source: "local_operator_cli",
              verification: { kind: "local_operator_cli", challengeId: challenge.challengeId, responseCode: typed }
            });
            console.log(updated.enabled
              ? "Proaktive Status-DM ist jetzt AN (jederzeit mit „owner-dm off“ widerrufbar)."
              : "Status-DM bleibt AUS.");
          } catch (error) {
            console.error(`Aktivierung abgelehnt: ${error?.message || error}`);
          }
        } else {
          setOwnerDmConsent(false, { source: "cli_menu_revoke" });
          console.log("Proaktive Status-DM wurde sofort AUS geschaltet (Widerruf gespeichert).");
        }
      } else if (choice === "5") {
        console.log(formatHelp());
      } else {
        console.log("Unbekannte Auswahl.");
      }
    }
  } finally {
    rl.close();
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const subcommand = (rawArgs[0] || (stdin.isTTY ? "menu" : "status")).trim().toLowerCase();
  const { flags, positional } = parseFlags(rawArgs.slice(rawArgs[0] ? 1 : 0));

  switch (subcommand) {
    case "help":
    case "-h":
    case "--help":
      console.log(formatHelp());
      return;
    case "menu":
      if (!stdin.isTTY) {
        const summary = telegramMenuSummary({ receiptLimit: 5 });
        console.log(flags.json ? JSON.stringify(summary, null, 2) : formatSummary(summary));
        return;
      }
      await runInteractiveMenu();
      return;
    case "status": {
      const summary = telegramMenuSummary({ receiptLimit: Number(flags.limit || 5) });
      console.log(flags.json ? JSON.stringify(summary, null, 2) : formatSummary(summary));
      return;
    }
    case "receipts": {
      const summary = telegramMenuSummary({ receiptLimit: Number(flags.limit || 10) });
      if (flags.json) {
        console.log(JSON.stringify(summary.recentReceipts, null, 2));
        return;
      }
      if (!summary.recentReceipts.length) {
        console.log("Keine Zustellquittungen vorhanden.");
        return;
      }
      for (const item of summary.recentReceipts) {
        console.log(`${item.ts || "-"} | chat=${item.chatId} | msg=${item.messageId || "-"} | ${item.kind || "text"} | ${item.status || "confirmed"}${item.fileName ? ` | ${item.fileName} (${item.sizeBytes} B)` : ""}`);
      }
      return;
    }
    case "queue": {
      const items = listQueue(Number(flags.limit || 10));
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    case "owner-dm": {
      const mode = (positional[0] || "status").trim().toLowerCase();
      if (mode === "status") {
        const consent = ownerDmConsentStatus();
        console.log(flags.json ? JSON.stringify(consent, null, 2) : `Proaktive Status-DM: ${consent.enabled ? "AN" : "AUS"} (Stand: ${consent.updatedAt || "Standard"})`);
        return;
      }
      if (mode === "off") {
        const updated = setOwnerDmConsent(false, { source: "cli_revoke" });
        console.log(flags.json ? JSON.stringify(updated, null, 2) : `Proaktive Status-DM: ${updated.enabled ? "AN" : "AUS"}`);
        return;
      }
      if (mode === "on") {
        if (flags["verified-message-id"]) {
          const updated = setOwnerDmConsent(true, {
            source: "verified_owner_dm",
            verification: { kind: "verified_owner_dm", messageId: flags["verified-message-id"] }
          });
          console.log(flags.json ? JSON.stringify(updated, null, 2) : `Proaktive Status-DM: ${updated.enabled ? "AN" : "AUS"}`);
          return;
        }
        if (!stdin.isTTY) {
          throw new Error("Proaktive Status-DM kann nicht ohne Bestätigung aktiviert werden: entweder interaktiv im lokalen Terminal starten oder --verified-message-id <id> einer frischen '/owner-dm on'-Privatnachricht angeben.");
        }
        const rl = createInterface({ input: stdin, output: stdout });
        try {
          const challenge = createLocalOperatorConsentChallenge();
          console.log(`DSGVO Art. 7 Einwilligung: Zum Aktivieren bitte genau folgenden Einmal-Code eingeben: ${challenge.code}`);
          const typed = (await rl.question("Bestätigungscode: ")).trim();
          const updated = setOwnerDmConsent(true, {
            source: "local_operator_cli",
            verification: { kind: "local_operator_cli", challengeId: challenge.challengeId, responseCode: typed }
          });
          console.log(flags.json ? JSON.stringify(updated, null, 2) : `Proaktive Status-DM: ${updated.enabled ? "AN" : "AUS"}`);
          return;
        } finally {
          rl.close();
        }
      }
      if (mode === "send") {
        const dmText = positional.slice(1).join(" ").trim();
        if (!dmText) {
          throw new Error("Verwendung: blun-codex telegram owner-dm send <text> [--reply-to <id>]");
        }
        const result = await sendOwnerDm(dmText, {
          replyToMessageId: flags["reply-to"] || ""
        });
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      throw new Error("Verwendung: blun-codex telegram owner-dm <status|on|off|send <text>>");
    }
    case "send-file": {
      const filePath = positional[0];
      if (!filePath) {
        throw new Error("Verwendung: blun-codex telegram send-file <pfad> [--chat <id>] [--reply-to <id>] [--thread <id>] [--caption <text>] [--photo|--document|--auto] [--plain]");
      }
      const result = await sendFile(filePath, {
        chatId: flags.chat || undefined,
        replyToMessageId: flags["reply-to"] || undefined,
        telegramThreadId: flags.thread || undefined,
        caption: flags.caption || "",
        kind: flags.kind || "document",
        plainText: flags.plainText === true,
        allowPrivateToGroup: flags.allowPrivateToGroup === true,
        confirmGroupBroadcast: flags.confirmGroupBroadcast === true
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case "edit": {
      const messageId = positional[0];
      const text = positional.slice(1).join(" ").trim();
      if (!messageId || !text) {
        throw new Error("Verwendung: blun-codex telegram edit <message_id> <text> [--chat <id>] [--plain]");
      }
      const result = await editMessage(messageId, text, {
        chatId: flags.chat || "",
        plainText: flags.plainText === true,
        allowPrivateToGroup: flags.allowPrivateToGroup === true,
        confirmGroupBroadcast: flags.confirmGroupBroadcast === true
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    default:
      throw new Error(`Unbekannter Telegram-Unterbefehl: ${subcommand}\n\n${formatHelp()}`);
  }
}

main().catch((error) => {
  console.error(error?.message || String(error));
  process.exit(1);
});
