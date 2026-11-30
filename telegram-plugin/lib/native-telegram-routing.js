const sessionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const negative = value => Number.isSafeInteger(value) && value < 0;
const boolOrAbsent = value => value === undefined || typeof value === "boolean";
const denied = reason => Object.freeze({ route: null, reason });
const plainObject = value => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const ownValue = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value;

function classify(message) {
  const { chat, message_id: messageId, is_topic_message: topic, message_thread_id: thread } = message ?? {};
  if (!chat || !positive(messageId) || !boolOrAbsent(chat.is_forum) || !boolOrAbsent(topic) ||
      !boolOrAbsent(chat.is_direct_messages) || chat.is_direct_messages === true ||
      Object.hasOwn(message, "business_connection_id") || Object.hasOwn(message, "guest_query_id") ||
      Object.hasOwn(message, "direct_messages_topic")) {
    return denied("unsupported-message");
  }
  const chatId = chat.id;
  if (chat.type === "private" && positive(chatId)) {
    if (chat.is_forum === true || topic === true || thread !== undefined) return denied("unverified-topic");
    return { scope: `dm:${chatId}`, chatId, messageId };
  }
  if (!(["group", "supergroup"].includes(chat.type) && negative(chatId))) {
    return denied("unsupported-message");
  }
  if (chat.is_forum === true || topic === true) {
    // The General topic and inconsistent metadata have no verified route yet.
    if (chat.type !== "supergroup" || chat.is_forum !== true || topic !== true || !positive(thread) || thread === 1) {
      return denied("unverified-topic");
    }
    return { scope: `topic:${chatId}:${thread}`, chatId, messageId, telegramThreadId: thread };
  }
  return { scope: `group:${chatId}`, chatId, messageId };
}

function validScope(scope) {
  if (typeof scope !== "string") return false;
  const parts = scope.split(":");
  const [kind, chat, thread] = parts;
  if (kind === "dm") return parts.length === 2 && /^[1-9]\d*$/.test(chat) && positive(Number(chat));
  if (!/^-[1-9]\d*$/.test(chat) || !negative(Number(chat))) return false;
  if (kind === "group") return parts.length === 2;
  return kind === "topic" && parts.length === 3 && /^[1-9]\d*$/.test(thread) && positive(Number(thread)) && Number(thread) > 1;
}

export function createNativeTelegramRouter(bindings, { retiredSessionIds = [] } = {}) {
  if (!Array.isArray(bindings) || !Array.isArray(retiredSessionIds) ||
      retiredSessionIds.some(id => typeof id !== "string" || !sessionPattern.test(id))) {
    throw new Error("Invalid Telegram session routing configuration");
  }
  const byScope = new Map(), assigned = new Set(), retired = new Set(retiredSessionIds), verified = new WeakSet();
  for (const binding of bindings) {
    const { scope, sessionId } = binding ?? {};
    if (!validScope(scope) || typeof sessionId !== "string" || !sessionPattern.test(sessionId)) {
      throw new Error("Invalid Telegram session binding");
    }
    if (retired.has(sessionId)) throw new Error("Retired Telegram session cannot be reassigned");
    if (byScope.has(scope) || assigned.has(sessionId)) throw new Error("Duplicate Telegram session binding");
    byScope.set(scope, sessionId);
    assigned.add(sessionId);
  }
  function resolve(message) {
    const source = classify(message);
    if (!source.scope) return source;
    const sessionId = byScope.get(source.scope);
    if (!sessionId) return denied("unbound-chat");
    const route = Object.freeze({ ...source, sessionId });
    verified.add(route);
    return Object.freeze({ route, reason: null });
  }
  return Object.freeze({
    resolve,
    restoreQueued(entry) {
      // Only for decoded rows from the native queue, not caller-provided reply parameters.
      if (!plainObject(entry) || ownValue(entry, "state") !== "queued") return denied("not-queued");
      const persisted = ownValue(entry, "route");
      const message = ownValue(entry, "message");
      if (!plainObject(persisted) || !plainObject(message)) return denied("stored-route-unverified");
      const resolved = resolve(message);
      if (!resolved.route) return denied("stored-route-unverified");
      const keys = Object.keys(resolved.route);
      if (Reflect.ownKeys(persisted).length !== keys.length ||
          keys.some(key => ownValue(persisted, key) !== resolved.route[key])) return denied("stored-route-changed");
      return resolved;
    },
    replyAddress(route, { quoteGroup = false } = {}) {
      if (!verified.has(route)) throw new Error("Unverified Telegram reply route");
      const { chatId, messageId, telegramThreadId } = route;
      return Object.freeze({
        chat_id: chatId,
        ...(telegramThreadId === undefined ? {} : { message_thread_id: telegramThreadId }),
        ...(chatId > 0 || telegramThreadId !== undefined || quoteGroup === true
          ? { reply_parameters: Object.freeze({ message_id: messageId, allow_sending_without_reply: false }) }
          : {})
      });
    }
  });
}
