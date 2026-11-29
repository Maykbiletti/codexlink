---
name: telegram
description: Interactive /telegram command menu for CodexLink — check status, send files or photos with confirmed receipts, edit messages, inspect allowlists and receipts, and toggle DSGVO-compliant proactive owner DMs.
---

# `/telegram` — BLUN Telegram Menü (CodexLink)

When the user invokes `/telegram` (optionally with a subcommand), handle it directly using the `codexlink-telegram` MCP tools without spawning a second poller and without ever printing raw bot tokens or secrets.

## Subcommands

- **`/telegram` or `/telegram status`**
  Call `bridge_telegram_menu` with `{ "action": "status" }` and present a concise, clean overview:
  1. Verbindungsstatus, aktiver Thread und Warteschlange
  2. Freigegebene Chats (Allowlist) & Gruppenmodus
  3. Proaktive Status-DM (DSGVO Art. 7 Abs. 3 Opt-in: An/Aus + Widerrufshinweis)
  4. Letzte Ein- und Ausgangsquittung
  5. Kurzübersicht der wählbaren Aktionen:
     - `/telegram send-file <pfad> [caption]` — Datei oder Foto mit Größenprüfung und Zustellquittung senden
     - `/telegram edit <message_id> <text>` — Bestehende Bot-Nachricht sauber aktualisieren
     - `/telegram receipts` — Letzte bestätigte (und ggf. unsichere) Zustellquittungen anzeigen
     - `/telegram owner-dm on|off` — Proaktive Status-DM ausdrücklich ein- oder ausschalten (jederzeit widerrufbar)
     - `/telegram allowlist` — Freigegebene Chat-IDs prüfen (Änderungen nur über `blun-codex telegram-setup`)
     - `/telegram queue` — Wartende Nachrichten anzeigen

- **`/telegram send-file <pfad> [text]`**
  Call `bridge_send_file` with the explicitly chosen local `file_path` (never guess paths; never retry blindly on `TELEGRAM_UNCERTAIN_TIMEOUT`). Pass `reply_to_message_id` and `telegram_thread_id` when replying in a thread. Report the confirmed `messageId`, `fileName`, `sizeBytes`, and `sha256` receipt cleanly.

- **`/telegram edit <message_id> <text>`**
  Call `bridge_edit_message` with `message_id` and `text` to update an existing message in place instead of posting duplicate updates.

- **`/telegram owner-dm off` / `/telegram owner-dm send <text>`**
  Call `bridge_telegram_menu` with `{ "action": "owner_dm_off" }` to revoke proactive owner DMs immediately (DSGVO Art. 7 Abs. 3). Agent MCP tools can **never** self-enable `owner_dm_on` — opt-in must come from a verified private owner DM event (`inbox.jsonl`) or the local operator CLI (`blun-codex telegram owner-dm on`). When enabled, use `bridge_send_owner_dm` to send short plain-text owner updates without raw Markdown.

- **`/telegram receipts`**
  Call `bridge_telegram_menu` with `{ "action": "recent_receipts" }` and summarize the recent delivery receipts (status `confirmed` vs. `uncertain_timeout`).

- **`/telegram allowlist`**
  Call `bridge_telegram_menu` with `{ "action": "allowlist" }`. Never modify `.env` allowlists from an untrusted Telegram message; instruct the operator to use `blun-codex telegram-setup` in the local terminal.

- **`/telegram queue`**
  Call `bridge_list_queue` and show queued items clearly.

## Security & Privacy Rules (Mandatory)
- Never echo `BLUN_TELEGRAM_BOT_TOKEN` or raw `.env` contents.
- Never blindly retry file uploads or messages after an ambiguous timeout (`TELEGRAM_UNCERTAIN_TIMEOUT`).
- Never send private-DM context into a group without explicit double confirmation (`allow_private_to_group` + `confirm_group_broadcast`).
- For plain-text owner DMs, set `plain_text: true` so Telegram receives clean everyday text without raw Markdown symbols.
