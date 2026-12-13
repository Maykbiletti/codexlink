<div align="center">

<img src="docs/assets/codexlink-hero.jpg" alt="CodexLink — Your local agent in your pocket, with native /telegram menu" width="100%" />

# CodexLink

**Your local Codex agent in your pocket — connected to Telegram without hidden shadow sessions.**

[![MIT License](https://img.shields.io/badge/license-MIT-2563EB.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/node-20%2B-10B981.svg)](package.json)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows-0EA5E9.svg)](#requirements)
[![Powered by BLUN](https://img.shields.io/badge/Powered%20by-BLUN-22D3EE.svg)](https://blun.ai)

**English** · [Deutsch](README.de.md) · [Telegram Plugin Reference](telegram-plugin/README.md)

</div>

---

## Why CodexLink?

**CodexLink** is the open-source BLUN launcher that wraps **one real, visible local Codex CLI session** with an optional, serial Telegram bridge.

Instead of spinning up a hidden autonomous reply bot or pushing your workspace to a third-party cloud, CodexLink keeps everything on your machine:

- **One visible session:** Telegram messages flow into the same live local thread you see in your terminal.
- **Native `/telegram` menu right inside the terminal:** Configure your bot token, allow or remove direct chats and groups, reconnect, or restart the bridge without leaving Codex.
- **Serial local queue by default:** Active work is never cut off mid-turn; inbound messages wait cleanly until the foreground session is quiet (with escalation support when urgent).
- **Local-first security:** Bot tokens entered through the native menu are protected with Windows DPAPI for the current Windows user (`telegram-menu.json`) and never passed as slash arguments or echoed into chat history.
- **Multi-operator ready:** Run isolated private profiles (`--profile <name>`) and optional Team Relay channels for multi-agent setups.

---

## Architecture Overview

```mermaid
flowchart LR
    TG["Telegram App\n(Direct Chat / Allowed Group)"] <-->|"Bot API\n(allowlist-gated)"| SIDECARS["Local Sidecars\npoller · dispatcher · responder"]
    SIDECARS <-->|"Serial JSONL Queue\n(.codex/channels/)"| BRIDGE["Local App-Server\nws://127.0.0.1:<port>"]
    BRIDGE <-->|"Single Visible Session"| TUI["CodexLink TUI\n(codexlink-tui.exe / codex)"]
    TUI -->|"/telegram picker\n(local only)"| HELPER["codexlink-telegram.ps1\nDPAPI token + telegram-menu.json"]
    HELPER -.->|"Verify & restart"| SIDECARS
```

> **What CodexLink intentionally does NOT do:** no hidden second shadow session, no autonomous cloud bot inventing replies behind your back, and no internal company presets shipped in the public package.

---

## Table of Contents

- [Quick Start: Native `/telegram` Menu (Recommended)](#quick-start-native-telegram-menu-recommended)
- [Inside the `/telegram` Menu](#inside-the-telegram-menu)
- [Installation](#installation)
- [Classic CLI Setup (Without Source Build)](#classic-cli-setup-without-source-build)
- [Command Reference](#command-reference)
- [Queue Behavior & Delivery Modes](#queue-behavior--delivery-modes)
- [Group Delivery & Team Relay](#group-delivery--team-relay)
- [Private Local Profiles (Multi-Operator)](#private-local-profiles-multi-operator)
- [Security, Privacy & Data Handling](#security-privacy--data-handling)
- [Troubleshooting & Self-Healing](#troubleshooting--self-healing)
- [Requirements & License](#requirements--license)

---

## Quick Start: Native `/telegram` Menu (Recommended)

The optional Windows frontend adds a native **`/telegram`** command directly inside the Codex command picker. Because CodexLink ships source patches rather than a prebuilt binary, you build the local frontend (`bin/codexlink-tui.exe`) **once** against the pinned upstream Codex release (`rust-v0.172.0`):

### 1. Build the local frontend (once)

Requires Git, Node.js 20+, an installed `codex` CLI, Rust toolchain `1.99.1`, MSVC Build Tools, and the Windows SDK.

```powershell
# 1. Clone the pinned upstream Codex source (read-only base)
git clone --depth 1 --branch rust-v0.172.0 https://github.com/openai/codex.git ..\codex-0172
rustup toolchain install 1.99.1 --profile minimal

# 2. Install CodexLink dependencies and verify the menu and delivery tests
npm ci --ignore-scripts
node --test tests/telegram-menu.test.mjs tests/telegram-delivery.test.mjs

# 3. Verify the patch and build bin/codexlink-tui.exe (isolated worktree, leaves your stock codex binary untouched)
.\build-telegram-tui.ps1 -Source ..\codex-0172 -CheckOnly
.\build-telegram-tui.ps1 -Source ..\codex-0172

# 4. Launch CodexLink
node bin/blun-codex.js
```

> **Installed globally from GitHub?** Use the built-in wrapper instead of calling the script directly:
> ```powershell
> codexlink build-telegram ..\codex-0172 --check-only
> codexlink build-telegram ..\codex-0172
> codexlink
> ```
> **Windows tip:** Use a short Cargo cache path (for example near a drive root) to avoid Windows path-length limits in deep V8 submodule trees. Keep `bin/codexlink-telegram.ps1` next to `bin/codexlink-tui.exe`. Rebuild after upgrading or reinstalling CodexLink.

### 2. Connect your bot in 60 seconds

1. Start CodexLink (`codexlink` or `codexlink --profile <name>`).
2. Type **`/telegram`** in the terminal (use arrow keys + `Enter`, or `Esc` to cancel).
3. Select **1. Set or replace bot token** and enter your BotFather token at the masked local prompt (never paste tokens into chat!).
4. Select **2. Manage direct chats** (positive user chat ID) and/or **3. Add group** (negative group chat ID).
5. Select **6. Restart Telegram bridge** — done! You do **not** need to restart Codex after changing menu settings.

On future launches — including `codexlink resume` and `codexlink resume --last` — CodexLink automatically checks your configured profile and ensures the bridge is running. Pass `--telegram off` whenever you want to launch without Telegram.

---

## Inside the `/telegram` Menu

```text
Telegram

  1. Set or replace bot token
> 2. Manage direct chats
  3. Add group
  4. Remove group
  5. Reconnect
  6. Restart Telegram bridge

enter select · esc back
```

| # | Action | What it does |
|---|---|---|
| **1** | **Set or replace bot token** | Opens a masked local PowerShell prompt (`Read-Host -AsSecureString`), validates the Telegram token format, and saves it encrypted for the current Windows user (DPAPI) in `telegram-menu.json`. Replacing the token is restricted to the same bot ID (use a new `--profile` for a different bot). |
| **2** | **Manage direct chats** | Displays currently allowed direct chat IDs (positive integers). Enter a new ID to allow it, or enter an existing ID to confirm removal. An empty allowlist denies all chats. |
| **3** | **Add group** | Adds a negative Telegram group/supergroup chat ID (for example `-1001234567890`) to the profile allowlist after explicit confirmation. |
| **4** | **Remove group** | Removes a negative group chat ID from the allowlist. Stops future delivery without erasing existing local transcripts. |
| **5** | **Reconnect** | Validates the configured bot with Telegram and starts any missing sidecar components (`poller`, `dispatcher`, `responder`). |
| **6** | **Restart Telegram bridge** | Performs an ownership-verified restart of the profile's bridge sidecars so token or allowlist changes take effect immediately without closing Codex. |

### Menu Language (English & German)

The native `/telegram` picker resolves its UI language once per launch in this order:

1. `ui_locale` in `$BLUN_HOME/tui.toml` (default `~/.blun/tui.toml`) — unless unset or `auto`
2. `CODEXLINK_LANGUAGE` environment variable
3. Windows user display language (`GetUserDefaultUILanguage`)
4. Fallback: **English** (currently supports **German** and **English**; the companion PowerShell prompt text is currently English).

### Defaults for Menu-Managed Profiles

Profiles configured via `/telegram` (`telegram-menu.json`, `CODEXLINK_MENU=1`) intentionally enforce strict, predictable defaults:

- **Group delivery:** `mentions` only (strictly ignores unrelated group chatter).
- **Team Relay:** `off` (no cross-profile relay sharing unless configured in a classic profile).
- **Mnemo sync / capture:** `off` (`BLUN_MNEMO_SYNC_ENABLED=0`, `BLUN_MNEMO_TELEGRAM_CAPTURE_ENABLED=0`).
- **Legacy profile isolation:** Profiles that already have a plaintext bot token in `.env` are kept separate and are not silently migrated. Create a fresh `--profile` when switching to the native menu.

### Safe Reply Isolation & Delivery Receipts

Menu-managed profiles verify every reply before sending it back to Telegram:

- **Restart and resume:** The bridge waits for the launcher to identify the active profile and thread and for the editor to become idle. An older interrupted turn cannot block a newer completed turn. If the console changes before submission, the message stays queued. Pending replies wait for their original thread.
- **Turn-ID & input verification:** Replies are matched by their Codex turn ID (random opaque turn marker, never a chat ID or message text) and cross-checked against the original input ID on the local app server.
- **No mixed-turn leaks:** Pressing `Enter` locally while a Telegram turn is running queues the local draft for a separate turn; if local and Telegram inputs ever share a turn, the answer stays local. A temporary lookup failure waits instead of guessing the destination.
- **No blind resends:** The sender re-checks chat authorization right before writing. Connection errors before sending can retry, while a missing or mismatched Telegram receipt after a write is marked `unconfirmed` instead of blindly resending (check the target chat before manually repeating, and inspect counts with `codexlink telegram-doctor`). Removing a chat blocks delivery immediately; switching profiles never transfers pending messages.

---

## Installation

From GitHub:

```powershell
npm install -g github:Maykbiletti/codexlink
```

Local development:

```powershell
git clone https://github.com/Maykbiletti/codexlink.git
cd codexlink
npm ci --ignore-scripts
npm link
```

---

## Classic CLI Setup (Without Source Build)

If you use the standard installed `codex` binary without building the optional native `/telegram` frontend, CodexLink provides a guided CLI setup:

```powershell
# Guided setup + start Telegram mode (asks for token if missing, detects first message automatically)
blun-codex telegram-plugin

# Re-run setup to pair another chat or group
blun-codex telegram-setup

# One-command install + self-heal + start for a named profile
blun-codex install --profile reviewer

# Health check
blun-codex telegram-doctor
```

> Both `codexlink` and `blun-codex` are identical aliases pointing to `bin/blun-codex.js`.

---

## Command Reference

| Command | Description |
|---|---|
| `codexlink` / `blun-codex` | Start CodexLink on the default profile (automatically enables native `/telegram` menu if `bin/codexlink-tui.exe` is built). |
| `codexlink --profile <name>` | Launch with a dedicated private local profile. |
| `codexlink --workspace <path>` | Override the workspace directory for this launch. |
| `codexlink --telegram off` | Launch Codex locally without starting Telegram sidecars or menu integration. |
| `codexlink resume [--last \| <thread-id>]` | Resume a session (native frontend checks configured Telegram profile on resume). |
| `codexlink build-telegram <codex-src> [--check-only]` | Verify patches or build `bin/codexlink-tui.exe` from the pinned Codex `rust-v0.172.0` checkout. |
| `codexlink telegram-plugin` | Start classic Telegram plugin mode (legacy alias: `--telegram plugin`). |
| `codexlink telegram-setup` | Run the interactive CLI setup flow (`.env`-based classic profiles). |
| `codexlink telegram-status` | Inspect current queue depth, bound thread, and sidecar status. |
| `codexlink telegram-doctor [--json \| --fix]` | Run diagnostics, output JSON, or repair stale runtime state. |
| `codexlink install [--profile <name>]` | Setup, run `telegram-doctor --fix`, verify health, and start Telegram mode. |
| `codexlink repair [--profile <name>]` | Repair stale runtime files, thread bindings, and sidecars without opening a new CLI window. |
| `codexlink telegram-relay-server` | Start the optional multi-machine HTTP Team Relay server. |
| `codexlink telegram-plugin --print-only` | Dry run: print resolved profile paths, environment, and launch arguments without starting. |

---

## Queue Behavior & Delivery Modes

Telegram delivery is **serial (`deferred`) by default**:

- Inbound messages land in a local queue first (`.codex/channels/telegram-<profile>/`).
- **Optional active steering (native menu profiles):** Set `BLUN_TELEGRAM_STEER_SENDER_IDS` in the launch environment to a comma-separated list of trusted numeric Telegram user or bot IDs. Leave it unset to keep the default queue. These senders can redirect ongoing work in the linked console, including work started locally. Enable this only for people and bots you trust with that authority. Existing chat and mention checks still apply. Remove the setting and restart the bridge to turn it off.
- Steering targets the current turn by ID. A missing or mismatched receipt is not retried automatically. A completed turn containing only verified messages from one private chat can answer its last message once. If a local input, another chat or a group shares the turn, the answer stays in the console.
- Active foreground runs are **not** interrupted; direct messages wait until the visible session is quiet.
- Pending messages stay visible in the window title and via `codexlink telegram-status`.
- Escalation-style messages can jump the queue when needed.
- Stale pending replies time out automatically (`BLUN_TELEGRAM_PENDING_REPLY_TIMEOUT_MS`, default 30 min) so the queue can never deadlock.

### Progress & Console Notices

By default, Telegram receives final replies plus a neutral status notice for longer runs (internal commentary is not mirrored as a second answer), and inbound arrivals are mirrored cleanly into the visible console:

```text
BLUN_TELEGRAM_PROGRESS_RELAY=status      # default (options: status | commentary | off)
BLUN_TELEGRAM_CONSOLE_UI_NOTICES=on      # default (options: on | off | all)
BLUN_TELEGRAM_DISPATCH_MODE=deferred     # default (options: deferred | legacy)
```

### Visible Console Injection (Optional)

By default, CodexLink injects messages through the local `app-server` WebSocket into the active thread. Enable Windows keyboard injection only if inbound Telegram messages must land visibly inside the raw terminal input box:

```text
BLUN_TELEGRAM_VISIBLE_CONSOLE_INJECT=force
BLUN_TELEGRAM_VISIBLE_CONSOLE_SUBMIT_DELAY_MS=260
BLUN_TELEGRAM_VISIBLE_CONSOLE_SKIP_ATTACHMENTS=1   # optional: send attachments via app-server instead
BLUN_TELEGRAM_PING_ACK_ONLY=1                      # optional: restore ack-only replies for short pings
```

---

## Group Delivery & Team Relay

| Mode (`BLUN_TELEGRAM_GROUP_DELIVERY`) | Behavior | Best for |
|---|---|---|
| `mentions` | Delivers directly only when the agent is explicitly mentioned or triggered; other messages stay ambient. | **Default for `/telegram` menu profiles** and strict multi-agent groups. |
| `observe` | Injects non-addressed group messages as quiet context (no automatic Telegram reply); replies only on direct mentions or explicit need. | Collaborative multi-agent teams sharing a group chat. |
| `all` | Accepts every message from allowed chats (human or bot) into the active thread. | Classic single-operator / broad intake bridges. |

Configure mention matching when sharing a group across multiple agents:

```text
BLUN_TELEGRAM_MENTION_NAMES=assistant,codex
BLUN_TELEGRAM_OTHER_AGENT_NAMES=designer,reviewer,ops
```

### Optional Team Relay (Agent-to-Agent in Groups)

Telegram's Bot API does not deliver bot messages in groups as raw updates to other bots. For multi-agent teams in classic profiles, CodexLink includes an optional local JSONL relay or shared HTTP relay:

**Single Windows machine (shared file):**

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_FILE=%ProgramData%\Blun\codexlink\blun-team-relay.jsonl
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

**Multiple machines (HTTP relay server):**

```powershell
$env:BLUN_TELEGRAM_TEAM_RELAY_HOST = "0.0.0.0"
$env:BLUN_TELEGRAM_TEAM_RELAY_PORT = "28787"
$env:BLUN_TELEGRAM_TEAM_RELAY_SECRET = "change-me"
codexlink telegram-relay-server
```

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_URL=http://SERVER-IP:28787/events
BLUN_TELEGRAM_TEAM_RELAY_SECRET=change-me
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
BLUN_TELEGRAM_TEAM_RELAY_TIMEOUT_MS=1200
```

> **DM privacy guard:** Private direct messages stay private (`BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0` by default). Broadcasting private-DM context into a group via manual bridge replies requires both `allow_private_to_group=true` and `confirm_group_broadcast=true`.

See [telegram-plugin/README.md](telegram-plugin/README.md) for the complete environment variable list, relay JSON schema, and MCP bridge tools.

---

## Private Local Profiles (Multi-Operator)

Running a single operator requires no custom profile. If you run **multiple operators on the same machine**, always give each one a dedicated private local profile so they never collide on the shared `default` runtime slot:

```powershell
codexlink --profile reviewer
```

CodexLink resolves local private profiles from:

```text
%USERPROFILE%\.codex\profiles\codexlink\<name>.json
```

Each profile isolates its own `agent_name`, launch record (`.codex/runtimes/<name>/`), Telegram state directory (`.codex/channels/telegram-<name>/`), bot token, allowlist, and optional Mnemo binding. Keep private profiles local and never commit internal agent profiles to a public repository.

---

## Security, Privacy & Data Handling

CodexLink is built for transparent, local-first operation:

- **Token protection:** In native `/telegram` menu profiles, bot tokens are encrypted via Windows DPAPI (`ConvertFrom-SecureString`) bound to the current Windows user inside `<stateDir>/telegram-menu.json`, passed only at runtime to the local bridge, and never stored as slash-command arguments.
- **Explicit allowlist (fail-closed):** An empty `chats` allowlist blocks all Telegram chats. Invalid settings files, symlinks/reparse points on `telegram-menu.json`, or token-revision mismatches fail closed.
- **Strict data boundaries:**
  - Data leaves your machine **only** to Telegram's Bot API (when Telegram is enabled and configured by you) and your configured Codex model provider.
  - Menu profiles keep Team Relay and Mnemo sync **off** by default.
  - One bot token must only be polled by one active session (otherwise Telegram returns `Conflict: terminated by other getUpdates request`).
- **Ownership-gated process control:** Sidecars write `.meta.json` alongside `.pid` files; restarts verify PID, script path, agent name, and state directory before stopping any process so unrelated local processes are never terminated.
- **Transparent local state & deletion:**
  - Launch metadata: `%USERPROFILE%\.codex\runtimes\<profile>\`
  - Telegram config, queue & logs: `%USERPROFILE%\.codex\channels\telegram-<profile>\` (`telegram-menu.json`, `state.json`, `inbox.jsonl`, `outbox.jsonl`, `activity.log`)
  - Removing a chat ID in `/telegram` immediately stops delivery for that chat without silently erasing existing logs; to erase local transcripts or settings completely, delete the profile's local state directory under `%USERPROFILE%\.codex\channels\telegram-<profile>\`.

---

## Troubleshooting & Self-Healing

| Symptom | Fix |
|---|---|
| `Conflict: terminated by other getUpdates request` | Close any older CodexLink / Telegram poller windows using the same bot token and run exactly one active session per bot. |
| `This profile already has an open window` | Use `/telegram` inside the already open window for that profile, or close it before launching again. |
| `This profile uses legacy Telegram settings` | Profiles with a bot token in `.env` are kept separate from `telegram-menu.json`. Launch with a fresh `--profile <name>` to use the native `/telegram` menu. |
| Stale runtime state or stopped sidecars | Run `codexlink repair --profile <name>` (or `codexlink telegram-doctor --fix`), or choose **6. Restart Telegram bridge** inside `/telegram`. |
| Agent does not see another bot's group messages | Check `activity.log`, `inbox.jsonl`, and the shared Team Relay file/URL. Remember Telegram does not deliver raw bot-to-bot group updates without a shared relay. |

---

## Requirements & License

- **OS:** Windows 10 / 11 with Windows PowerShell
- **Runtime:** Node.js 20+ and a working `codex` CLI in `PATH`
- **Optional (only for building the native `/telegram` TUI frontend):** Git, Rust `1.99.1`, MSVC Build Tools, Windows SDK, and a clean checkout of upstream Codex `rust-v0.172.0`
- **Telegram:** A bot token from `@BotFather` (only when Telegram mode is used)

Licensed under the [MIT License](LICENSE). Retain upstream Codex licenses and notices when distributing any derived binaries built from source patches.
