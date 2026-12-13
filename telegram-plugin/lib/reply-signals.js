// A timestamp orders events, but cannot identify which chat owns a reply.
// Only inherit a turn id inside an observed start/end pair in this journal.
export function replySignals(items, cursor = {}) {
  const signals = cursor.signals ??= new Map();
  for (const { type, payload, timestamp } of items) {
    if (type !== "event_msg" || !payload) continue;
    const explicit = String(payload.turn_id || "").trim();
    if (payload.type === "task_started") {
      cursor.active = explicit;
      continue;
    }
    const turnId = explicit || cursor.active;
    if ((payload.type === "task_complete" || payload.type === "turn_aborted") && cursor.active === turnId) {
      cursor.active = "";
    }
    if (cursor.turnId && cursor.turnId !== turnId) continue;
    if (!turnId) continue;
    if (!signals.has(turnId)) signals.set(turnId, { commentaries: [] });
    const row = signals.get(turnId);
    if (payload.type === "agent_message") {
      const message = String(payload.message || "").trim();
      if (!message) continue;
      if (payload.phase === "final_answer") row.final = { message, turnId, timestamp };
      if (payload.phase === "commentary") row.commentaries.push({ message, turnId, timestamp });
    } else if (payload.type === "task_complete" || payload.type === "turn_aborted") {
      if (payload.type === "turn_aborted") row.abort = { turnId, reason: payload.reason };
      else row.complete = { turnId, message: String(payload.last_agent_message || "").trim(), timestamp };
    }
  }
  return signals;
}
