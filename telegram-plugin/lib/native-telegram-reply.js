import { AppServerClient } from "./app-server-client.js";
import { isNativeTelegramTurnId, nativeTelegramText, validateNativeTelegramDispatchEndpoint } from "./native-telegram-dispatch.js";

const state = status => Object.freeze({ status });

function finalText(turn, turnId, prompt) {
  if (turn?.id !== turnId || turn.status !== "completed" || turn.itemsView !== "full" || !Array.isArray(turn.items)) return;
  const users = turn.items.filter(item => item?.type === "userMessage");
  const user = users.length === 1 ? users[0] : undefined;
  const content = user?.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== "text" || content[0].text !== prompt ||
      !Array.isArray(content[0].text_elements) || content[0].text_elements.length !== 0) return;
  const finals = turn.items.filter(item => item?.type === "agentMessage" && item.phase === "final_answer");
  if (finals.length !== 1) return;
  const answer = finals[0];
  if (turn.items.indexOf(user) > turn.items.indexOf(answer) || turn.items.findLast(item => item?.type === "agentMessage") !== answer ||
      answer.delivery != null || answer.moderation != null || (answer.questions != null && !Array.isArray(answer.questions)) ||
      answer.questions?.length || typeof answer.text !== "string" || !answer.text.trim() || !answer.text.isWellFormed()) return;
  return answer.text;
}

export function createNativeTelegramReplyReader({
  router, endpoint, authorize, makeClient = url => new AppServerClient(url)
}) {
  validateNativeTelegramDispatchEndpoint(endpoint);
  if ([router?.restoreQueued, router?.replyAddress, authorize, makeClient].some(fn => typeof fn !== "function")) {
    throw Object.assign(new Error("TELEGRAM_REPLY_HOST_INVALID"), { code: "TELEGRAM_REPLY_HOST_INVALID" });
  }
  // Both arguments must come from the same local queue row and its stored receipt, not from model output.
  return async ({ entry, receipt, signal }) => {
    if (signal?.aborted) return state("stopped");
    const { route } = router.restoreQueued(entry);
    const prompt = route && nativeTelegramText(entry.message);
    if (!prompt || !Number.isSafeInteger(entry.updateId) || entry.updateId < 0 ||
        receipt?.updateId !== entry.updateId || receipt.threadId !== route.sessionId || !isNativeTelegramTurnId(receipt.turnId)) {
      return state("blocked");
    }

    let client;
    try {
      if (await authorize(structuredClone(entry.message)) !== true) return state("blocked");
      if (signal?.aborted) return state("stopped");
      client = makeClient(endpoint);
      const { threadId, turnId } = receipt;
      const thread = await client.request("thread/read", { threadId, includeTurns: false });
      if (thread?.result?.thread?.id !== threadId) return state("blocked");

      let cursor;
      const seen = new Set();
      const opts = { requireConnected: true };
      while (!signal?.aborted) {
        // Walk only turn IDs. Request full history for a single page only after matching the receipt ID.
        const page = { threadId, limit: 1, ...(cursor ? { cursor } : {}) };
        const listed = (await client.request("thread/turns/list", { ...page, itemsView: "notLoaded" }, opts))?.result;
        if (!Array.isArray(listed?.data) || listed.data.length > 1) return state("blocked");
        const head = listed.data[0];
        if (head?.id === turnId) {
          if (head.itemsView !== "notLoaded" || !Array.isArray(head.items) || head.items.length) return state("blocked");
          if (head.status === "inProgress") return state("waiting");
          if (head.status !== "completed") return state("blocked");
          if (signal?.aborted) return state("stopped");
          const full = (await client.request("thread/turns/list", { ...page, itemsView: "full" }, opts))?.result?.data;
          if (signal?.aborted) return state("stopped");
          const text = Array.isArray(full) && full.length === 1 ? finalText(full[0], turnId, prompt) : undefined;
          if (text === undefined) return state("blocked");
          return Object.freeze({ status: "candidate", payload: Object.freeze({
            ...router.replyAddress(route), text, link_preview_options: Object.freeze({ is_disabled: true })
          }) });
        }
        cursor = listed.nextCursor;
        if (!head || typeof cursor !== "string" || !cursor || seen.has(cursor)) return state("blocked");
        seen.add(cursor);
      }
      return state("stopped");
    } catch {
      return state(signal?.aborted ? "stopped" : "unavailable");
    } finally {
      try { await client?.close(); } catch { /* No retry on shutdown errors. */ }
    }
  };
}
