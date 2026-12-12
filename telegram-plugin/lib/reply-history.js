import { createReadStream, statSync } from "node:fs";
import { replySignals } from "./reply-signals.js";

const foregroundBytes = 1024 * 1024;
const maxRecordBytes = 16 * foregroundBytes;
const scans = new Map();

function key(entry) {
  return JSON.stringify([entry.sessionPath, entry.threadId, entry.turnId, entry.sessionOffset]);
}

// A scan only collects evidence. Only the normal responder can authorize a
// delivery, after reloading the pending entry and checking the live console.
export function retainPendingScans(pending) {
  const keep = new Set(pending.map(key));
  for (const [id, scan] of scans) {
    if (!keep.has(id)) {
      scan.stream?.destroy();
      scans.delete(id);
    }
  }
}

async function advance(scan, size) {
  if (scan.offset >= size) return;
  const stream = createReadStream(scan.path, { start: scan.offset, end: size - 1 });
  scan.stream = stream;
  let parts = [], bytes = 0;
  for await (const chunk of stream) {
    let start = 0;
    const records = [];
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      bytes += end - start;
      // Do not collect an unbounded line or silently skip a possible abort.
      if (bytes > maxRecordBytes) throw new Error("Journal record too large");
      parts.push(chunk.subarray(start, end));
      if (newline < 0) break;
      // Decode only complete rows. Restart an incomplete UTF-8 suffix at
      // its original byte offset, never splice carry from another turn.
      const line = Buffer.concat(parts, bytes).toString("utf8");
      try {
        const row = JSON.parse(line);
        if (row?.type === "event_msg") records.push(row);
      } catch { /* Ignore malformed lines as in the original journal reader. */ }
      scan.offset += bytes + 1;
      parts = [];
      bytes = 0;
      start = newline + 1;
    }
    replySignals(records, scan);
  }
  scan.stream = null;
  scan.size = size;
}

function changed(scan, stat) {
  return scan.dev !== stat.dev || scan.ino !== stat.ino || stat.size < scan.size ||
    (stat.size === scan.size && stat.mtimeMs !== scan.mtimeMs);
}

export async function readPendingSignals(entry) {
  const path = entry.sessionPath;
  const id = key(entry);
  const stat = statSync(path);
  let scan = scans.get(id);
  if (scan?.running) return;
  if (scan?.error) {
    scans.delete(id);
    throw scan.error;
  }
  if (scan && changed(scan, stat)) {
    scans.delete(id);
    scan = undefined;
  }
  if (!scan) {
    const offset = Number(entry.sessionOffset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > stat.size) return;
    scan = { path, offset, turnId: entry.turnId, dev: stat.dev, ino: stat.ino, size: -1 };
  }
  if (scan.size !== stat.size) {
    scan.mtimeMs = stat.mtimeMs;
    if (stat.size - scan.offset > foregroundBytes) {
      // Limit disk contention independently of the number of old pending chats.
      if ([...scans.values()].some(other => other.running)) return;
      scans.set(id, scan);
      scan.running = true;
      advance(scan, stat.size)
        .catch(error => { scan.error = error; })
        .finally(() => { scan.running = false; });
      return;
    }
    await advance(scan, stat.size);
  }
  const after = statSync(path);
  if (changed(scan, after) || after.size !== scan.size) return;
  return scan.signals?.get(entry.turnId);
}
