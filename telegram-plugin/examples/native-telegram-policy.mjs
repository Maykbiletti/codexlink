// Copy this file as policy.mjs. Populate only with operator-approved chat/sender pairs.
const allowedByChat = []; // Pairs of [chatId, [senderId, ...]].

const isRecord = value => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const ownValue = (record, key) => Object.getOwnPropertyDescriptor(record, key)?.value;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const invalid = () => Object.assign(new Error("TELEGRAM_NATIVE_POLICY_INVALID"), { code: "TELEGRAM_NATIVE_POLICY_INVALID" });

export function createSenderAuthorizer(entries) {
  if (!Array.isArray(entries)) throw invalid();
  const allowed = new Map();
  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length !== 2) throw invalid();
    const [chatId, senderIds] = pair;
    if (!Number.isSafeInteger(chatId) || chatId === 0 || allowed.has(chatId) ||
        !Array.isArray(senderIds) || senderIds.length === 0) throw invalid();
    const ids = new Set(senderIds);
    if ([...ids].some(id => !positiveId(id) || (chatId > 0 && id !== chatId))) throw invalid();
    allowed.set(chatId, ids);
  }

  return message => {
    if (!isRecord(message) || Object.hasOwn(message, "sender_chat")) return false;
    const chat = ownValue(message, "chat");
    const from = ownValue(message, "from");
    if (!isRecord(chat) || !isRecord(from) || ownValue(from, "is_bot") !== false) return false;
    const chatId = ownValue(chat, "id");
    const senderId = ownValue(from, "id");
    const type = ownValue(chat, "type");
    if (!positiveId(senderId) || !allowed.get(chatId)?.has(senderId)) return false;
    return chatId > 0 ? type === "private" && senderId === chatId : type === "group" || type === "supergroup";
  };
}

export const authorize = createSenderAuthorizer(allowedByChat);

// Keep replies disabled until the operator supplies a local purpose policy for this deployment.
export function classifyResponse() {
  return "unknown";
}
