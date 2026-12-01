#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { applyNativeTelegramDeletion, inspectNativeTelegramDeletion } from "./lib/native-telegram-maintenance.js";

const fail = code => Object.assign(new Error(code), { code });

try {
  const args = process.argv.slice(2);
  const allowed = new Set(["--delete", "--include-pending"]);
  if (args.some(arg => !allowed.has(arg)) || new Set(args).size !== args.length) throw fail("TELEGRAM_DELETE_ARGUMENTS_INVALID");
  const deleting = args.includes("--delete");
  if (deleting && (!process.stdin.isTTY || !process.stdout.isTTY)) throw fail("TELEGRAM_DELETE_INTERACTIVE_REQUIRED");
  const config = { codexHome: process.env.BLUN_NATIVE_TELEGRAM_HOME, token: process.env.BLUN_TELEGRAM_BOT_TOKEN };
  const preview = await inspectNativeTelegramDeletion(config, { includePending: args.includes("--include-pending") });
  console.log(JSON.stringify(preview));
  if (deleting) {
    if (preview.counts.pending > 0 && !preview.includePending) throw fail("TELEGRAM_DELETE_PENDING_CONFIRMATION_REQUIRED");
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try { answer = await terminal.question("Type DELETE to remove the listed local copies: "); }
    finally { terminal.close(); }
    const removed = await applyNativeTelegramDeletion(preview, { confirmed: answer === "DELETE" });
    console.log(JSON.stringify({ removed }));
  }
} catch (error) {
  const code = typeof error?.code === "string" && /^TELEGRAM_[A-Z_]+$/.test(error.code) ? error.code : "TELEGRAM_DELETE_FAILED";
  console.error(error?.removed ? JSON.stringify({ code, removed: error.removed }) : code);
  process.exitCode = 1;
}
