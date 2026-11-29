#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  bindCurrentThread,
  bridgeStatus,
  consumeTeamRelayOnce,
  editMessage,
  injectNext,
  listQueue,
  pollOnce,
  relayRepliesOnce,
  reply,
  sendFile,
  sendOwnerDm,
  setOwnerDmConsent,
  tailActivity,
  telegramMenuSummary
} from "./lib/bridge.js";
import { loadConfig } from "./lib/env.js";
import { ensureStateLayout } from "./lib/paths.js";
import { ensureBackgroundSidecars } from "./lib/sidecars.js";

ensureStateLayout();
ensureBackgroundSidecars(loadConfig());

function textResult(value) {
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2)
      }
    ]
  };
}

const server = new Server(
  {
    name: "codexlink-telegram",
    version: "0.2.0"
  },
  {
    capabilities: {
      tools: {}
    }
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "bridge_status",
      description: "Show BLUN Telegram bridge status, bound thread, queue depth, and recent activity pointers.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "bridge_bind_current_thread",
      description: "Bind the real Codex thread id that queued Telegram messages should inject into. If omitted, CODEX_THREAD_ID is used.",
      inputSchema: {
        type: "object",
        properties: {
          thread_id: { type: "string", description: "Explicit Codex thread UUID to bind." }
        }
      }
    },
    {
      name: "bridge_poll_once",
      description: "Poll Telegram one time and append any allowed inbound messages to the BLUN queue.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "bridge_list_queue",
      description: "List the most recent queued or processed bridge messages.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "How many queue items to return. Default 10." }
        }
      }
    },
    {
      name: "bridge_inject_next",
      description: "Inject the next queued Telegram message into the bound real Codex thread. If that thread is busy, the message remains queued.",
      inputSchema: {
        type: "object",
        properties: {
          thread_id: { type: "string", description: "Optional explicit thread id override for this injection." }
        }
      }
    },
    {
      name: "bridge_reply",
      description: "Send an explicit manual Telegram reply from the real operator/CLI.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "Reply text to send." },
          chat_id: { type: "string", description: "Optional chat id override. Defaults to the latest inbound chat." },
          reply_to_message_id: { type: "string", description: "Optional Telegram message id to reply under." },
          telegram_thread_id: { type: "string", description: "Optional Telegram topic/thread id for forum-style group topics." },
          plain_text: { type: "boolean", description: "Optional clean plain-text formatting stripping raw Markdown and local file paths." },
          allow_private_to_group: { type: "boolean", description: "First confirmation for sending a private-DM-context reply into another chat." },
          confirm_group_broadcast: { type: "boolean", description: "Second confirmation that the user explicitly requested a group broadcast from private context." }
        },
        required: ["text"]
      }
    },
    {
      name: "bridge_send_file",
      description: "Send an explicitly chosen local file or photo over Telegram with size/symlink validation, confirmed receipt, and zero blind retry.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Explicit path to a local regular file (no symlinks)." },
          caption: { type: "string", description: "Optional caption (max 1024 characters; never silently truncated)." },
          kind: { type: "string", enum: ["document", "photo", "auto"], description: "Upload mode: document (default, lossless), photo (<=10 MB), or auto." },
          chat_id: { type: "string", description: "Optional target chat id override. Defaults to latest inbound chat." },
          reply_to_message_id: { type: "string", description: "Optional Telegram message id to reply under." },
          telegram_thread_id: { type: "string", description: "Optional Telegram forum topic/thread id." },
          plain_text: { type: "boolean", description: "Optional clean plain-text formatting for caption." },
          allow_sending_without_reply: { type: "boolean", description: "If false (default), fails cleanly when reply target was deleted." },
          allow_private_to_group: { type: "boolean", description: "First confirmation for sending from private-DM context into another chat." },
          confirm_group_broadcast: { type: "boolean", description: "Second confirmation that a group send from private context was explicitly requested." }
        },
        required: ["file_path"]
      }
    },
    {
      name: "bridge_edit_message",
      description: "Edit a previously sent bot Telegram message in place (enforces allowlist and private-DM-to-group guard).",
      inputSchema: {
        type: "object",
        properties: {
          message_id: { type: "string", description: "Numeric Telegram message id to edit." },
          text: { type: "string", description: "Updated message text (max 4096 characters)." },
          chat_id: { type: "string", description: "Optional target chat id override." },
          plain_text: { type: "boolean", description: "Optional clean plain-text formatting." },
          allow_private_to_group: { type: "boolean", description: "First confirmation when editing a group message from private-DM context." },
          confirm_group_broadcast: { type: "boolean", description: "Second confirmation when editing a group message from private-DM context." },
          origin_chat_id: { type: "string", description: "Optional explicit originating conversation chat id." },
          origin_message_id: { type: "string", description: "Optional explicit originating inbound message id." }
        },
        required: ["message_id", "text"]
      }
    },
    {
      name: "bridge_send_owner_dm",
      description: "Send a proactive plain-text status DM to the configured owner chat (requires explicit DSGVO Art. 7 owner-DM opt-in bound to a verified owner event and allowlisted private BLUN_TELEGRAM_OWNER_CHAT_ID).",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "Short plain-text status update for the owner." },
          reply_to_message_id: { type: "string", description: "Optional owner DM message id to reply under." },
          plain_text: { type: "boolean", description: "Defaults to true so owner DMs have zero raw Markdown artifacts." }
        },
        required: ["text"]
      }
    },
    {
      name: "bridge_telegram_menu",
      description: "Power the interactive /telegram menu: redacted status, allowlist view, delivery receipts, and instant DSGVO Art. 7(3) owner-DM revocation (opt-in cannot be self-granted by agent tool calls).",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "allowlist", "recent_receipts", "owner_dm_off"],
            description: "Menu action to execute (agent tools may inspect or revoke owner DMs, never self-enable them)."
          },
          limit: { type: "number", description: "Optional receipt limit (default 5, max 50)." }
        }
      }
    },
    {
      name: "bridge_relay_once",
      description: "Read the active Codex session file and relay any completed Telegram-originated final answers back to Telegram.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "bridge_team_relay_once",
      description: "Consume the shared team relay file once and queue relevant group messages that this bot did not receive raw from Telegram.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "bridge_tail_activity",
      description: "Read the last lines from the local BLUN Telegram bridge activity log.",
      inputSchema: {
        type: "object",
        properties: {
          lines: { type: "number", description: "Number of lines to read. Default 20." }
        }
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = request.params.arguments || {};
  switch (request.params.name) {
    case "bridge_status":
      return textResult(bridgeStatus());
    case "bridge_bind_current_thread":
      return textResult(bindCurrentThread(args.thread_id || ""));
    case "bridge_poll_once":
      return textResult(await pollOnce());
    case "bridge_list_queue":
      return textResult(listQueue(Number(args.limit || 10)));
    case "bridge_inject_next":
      return textResult(await injectNext(args.thread_id || ""));
    case "bridge_reply":
      return textResult(
        await reply(String(args.text || ""), {
          chatId: args.chat_id || "",
          replyToMessageId: args.reply_to_message_id || "",
          telegramThreadId: args.telegram_thread_id || "",
          plainText: args.plain_text === true,
          allowPrivateToGroup: args.allow_private_to_group === true,
          confirmGroupBroadcast: args.confirm_group_broadcast === true
        })
      );
    case "bridge_send_file":
      return textResult(
        await sendFile(String(args.file_path || ""), {
          caption: String(args.caption || ""),
          kind: String(args.kind || "document"),
          chatId: args.chat_id || undefined,
          replyToMessageId: args.reply_to_message_id || undefined,
          telegramThreadId: args.telegram_thread_id || undefined,
          plainText: args.plain_text === true,
          allowSendingWithoutReply: args.allow_sending_without_reply === true,
          allowPrivateToGroup: args.allow_private_to_group === true,
          confirmGroupBroadcast: args.confirm_group_broadcast === true
        })
      );
    case "bridge_edit_message":
      return textResult(
        await editMessage(String(args.message_id || ""), String(args.text || ""), {
          chatId: args.chat_id || "",
          plainText: args.plain_text === true,
          allowPrivateToGroup: args.allow_private_to_group === true,
          confirmGroupBroadcast: args.confirm_group_broadcast === true,
          originChatId: args.origin_chat_id || "",
          originMessageId: args.origin_message_id || ""
        })
      );
    case "bridge_send_owner_dm":
      return textResult(
        await sendOwnerDm(String(args.text || ""), {
          replyToMessageId: args.reply_to_message_id || "",
          plainText: args.plain_text !== false
        })
      );
    case "bridge_telegram_menu": {
      const action = String(args.action || "status").trim().toLowerCase();
      if (action === "owner_dm_on") {
        const err = new Error("Agent MCP tools cannot self-enable proactive owner DMs; opt-in requires a verified owner DM event or local operator CLI (blun-codex telegram owner-dm on).");
        err.code = "OWNER_DM_AGENT_OPT_IN_FORBIDDEN";
        throw err;
      }
      if (action === "owner_dm_off") {
        return textResult({ ok: true, ownerDmOptIn: setOwnerDmConsent(false, { source: "mcp_menu_revoke" }) });
      }
      const summary = telegramMenuSummary({ receiptLimit: Number(args.limit || 5) });
      if (action === "allowlist") {
        return textResult({
          ok: true,
          allowedChatIds: summary.allowedChatIds,
          groupDeliveryMode: summary.groupDeliveryMode,
          note: "Allowlist changes require local operator action via blun-codex telegram-setup."
        });
      }
      if (action === "recent_receipts") {
        return textResult({ ok: true, recentReceipts: summary.recentReceipts });
      }
      return textResult(summary);
    }
    case "bridge_relay_once":
      return textResult(await relayRepliesOnce());
    case "bridge_team_relay_once":
      return textResult(await consumeTeamRelayOnce());
    case "bridge_tail_activity":
      return textResult(tailActivity(Number(args.lines || 20)));
    default:
      throw new Error(`Unknown tool: ${request.params.name}`);
  }
});

await server.connect(new StdioServerTransport());
