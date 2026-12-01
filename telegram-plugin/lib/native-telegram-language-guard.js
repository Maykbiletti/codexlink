import { validateNativeTelegramReplyPolicy } from "./native-telegram-send.js";

const serverName = "blun-language-guard";
const guardTimeoutMs = 15000;
const blocked = Object.freeze({ release_allowed: false });

export function createNativeTelegramLanguageGuardPolicy({ client, language, reviewResponse }) {
  const isGuard = () => client?.getServerVersion?.()?.name === serverName;
  if (!isGuard() || typeof client.callTool !== "function" || typeof reviewResponse !== "function") {
    throw Object.assign(new Error("TELEGRAM_LANGUAGE_GUARD_HOST_INVALID"), { code: "TELEGRAM_LANGUAGE_GUARD_HOST_INVALID" });
  }
  function exactResponse(input) {
    const target = input?.target_text;
    if (input?.language !== language || input.content_type !== "prose" || typeof target !== "string" ||
        !target.trim() || !target.isWellFormed()) return;
    return Object.freeze({ target_text: target, language, content_type: "prose" });
  }
  async function guard(name, args, signal) {
    if (!isGuard() || signal?.aborted) return;
    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: guardTimeoutMs });
    if (!signal?.aborted && result?.isError !== true && result?.structuredContent?.status === "PASS") {
      return result.structuredContent;
    }
  }
  const policy = Object.freeze({
    language,
    async releaseResponse(input, signal) {
      const exact = exactResponse(input);
      if (!exact || signal?.aborted) return blocked;
      try {
        // Review is a host capability. The adapter cannot attest its own unchecked output.
        const review = await reviewResponse(exact, signal);
        if (review?.target_text !== exact.target_text || review.language !== language || review.content_type !== exact.content_type ||
            review.nativeness !== true || review.orthography !== true || signal?.aborted) return blocked;
        const result = await guard("release_response", { ...exact, attestations: {
          nativeness: review.nativeness, orthography: review.orthography
        } }, signal);
        return result?.release_allowed === true && typeof result.release_token === "string" && result.release_token
          ? Object.freeze({ release_allowed: true, release_token: result.release_token })
          : blocked;
      } catch {
        return blocked;
      }
    },
    async verifyResponse(input, signal) {
      const exact = exactResponse(input);
      const token = input?.release_token;
      if (!exact || input.purpose !== "response" || input.source_text !== "" || typeof token !== "string" || !token) return false;
      try {
        const result = await guard("verify_release_token", { ...exact, purpose: "response", source_text: "", release_token: token }, signal);
        return result?.valid === true;
      } catch {
        return false;
      }
    }
  });
  validateNativeTelegramReplyPolicy(policy);
  return policy;
}
