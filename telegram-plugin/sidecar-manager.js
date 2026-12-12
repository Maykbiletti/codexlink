#!/usr/bin/env node
import { loadConfig } from "./lib/env.js";
import { ensureStateLayout } from "./lib/paths.js";
import { ensureBackgroundSidecars } from "./lib/sidecars.js";
import { verifyMenuBot } from "./lib/telegram.js";

ensureStateLayout();
const config = loadConfig();
if (config.menuManaged && config.botToken) {
  try {
    config.mentionNames = [await verifyMenuBot(config)];
  } catch {
    process.stderr.write("Unable to confirm Telegram bot. Check the connection and token.\n");
    process.exit(1);
  }
}
const result = ensureBackgroundSidecars(config);
process.stdout.write(`${JSON.stringify(result)}\n`);
