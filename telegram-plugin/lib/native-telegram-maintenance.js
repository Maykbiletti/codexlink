import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { withNativeTelegramQueueMaintenance } from "./native-telegram-queue.js";

const fail = code => Object.assign(new Error(code), { code });
const previews = new WeakMap();
const categories = ["attachments", "archives", "backups"];

function itemAt(root, path, optional = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
  if (!stat) return undefined;
  if (relative(path, realpathSync.native(path)) !== "" ||
      !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))) throw fail("TELEGRAM_DELETE_PATH_UNSAFE");
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(":");
  const stamp = [identity, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
  return { path, name: relative(root, path), identity, stamp, directory: stat.isDirectory() };
}

function survey(queue) {
  const db = queue.snapshot();
  const counts = { pending: db.count, attachments: 0, archives: 0, backups: 0 };
  const items = [];
  function collect(category, path, optional = false) {
    const item = itemAt(queue.root, path, optional);
    if (!item) return;
    if (optional && !item.directory) throw fail("TELEGRAM_DELETE_PATH_UNSAFE");
    if (item.directory) {
      for (const name of readdirSync(path).sort()) collect(category, join(path, name));
    } else counts[category]++;
    items.push({ ...item, category });
  }
  for (const category of categories) collect(category, join(queue.root, category), true);
  const digest = createHash("sha256")
    .update(JSON.stringify([db, items.map(({ name, stamp }) => [name, stamp])])).digest("hex");
  return { db, digest, counts, items };
}

export async function inspectNativeTelegramDeletion({ codexHome, token }, { includePending = false } = {}) {
  const config = { codexHome, token };
  return withNativeTelegramQueueMaintenance(config, { readOnly: true }, queue => {
    const { counts, digest } = survey(queue);
    const preview = Object.freeze({ counts: Object.freeze(counts), includePending: includePending === true });
    previews.set(preview, { config, digest });
    return preview;
  });
}

export async function applyNativeTelegramDeletion(preview, { confirmed = false } = {}) {
  if (confirmed !== true) throw fail("TELEGRAM_DELETE_NOT_CONFIRMED");
  const plan = previews.get(preview);
  if (!plan) throw fail("TELEGRAM_DELETE_PREVIEW_INVALID");
  previews.delete(preview);
  if (preview.counts.pending > 0 && !preview.includePending) throw fail("TELEGRAM_DELETE_PENDING_CONFIRMATION_REQUIRED");

  return withNativeTelegramQueueMaintenance(plan.config, { readOnly: false }, queue => {
    const current = survey(queue);
    if (current.digest !== plan.digest) throw fail("TELEGRAM_DELETE_PREVIEW_CHANGED");
    const removed = { pending: 0, attachments: 0, archives: 0, backups: 0 };
    try {
      for (const item of current.items) {
        const found = itemAt(queue.root, item.path);
        if (item.directory !== found.directory || item.identity !== found.identity ||
            (!item.directory && item.stamp !== found.stamp)) throw fail("TELEGRAM_DELETE_PATH_CHANGED");
        if (item.directory) rmdirSync(item.path);
        else {
          unlinkSync(item.path);
          removed[item.category]++;
        }
      }
      if (current.db.count > 0) removed.pending = queue.clearPending(current.db.offset, current.db.count);
    } catch {
      throw Object.assign(fail("TELEGRAM_DELETE_INCOMPLETE"), { removed: Object.freeze(removed) });
    }
    return Object.freeze(removed);
  });
}
