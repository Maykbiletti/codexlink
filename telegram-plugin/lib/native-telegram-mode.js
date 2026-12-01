import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const legacyRouteDisabled = "TELEGRAM_LEGACY_ROUTE_DISABLED";
const routeCheckFailed = "TELEGRAM_LEGACY_ROUTE_CHECK_FAILED";
const fail = code => Object.assign(new Error(code), { code });

export function isLegacyTelegramAccessError(error) {
  return error?.code === legacyRouteDisabled || error?.code === routeCheckFailed;
}

export function isNativeTelegramManaged({ botToken, paths }) {
  if (!botToken) return false;
  const home = paths?.codexHome;
  if (typeof home !== "string" || !isAbsolute(home)) throw fail(routeCheckFailed);
  const root = join(home, "channels", "telegram-poller-locks");
  const digest = createHash("sha256").update(botToken).digest("hex");
  try {
    // Any entry at a reserved name counts, even an empty or malformed record.
    return [".native-only", ".native.lock", ".native-recovery.lock"].some(suffix =>
      lstatSync(join(root, digest + suffix), { throwIfNoEntry: false }) !== undefined);
  } catch {
    throw fail(routeCheckFailed);
  }
}

export function requireLegacyTelegramAccess(config) {
  if (isNativeTelegramManaged(config)) throw fail(legacyRouteDisabled);
  return config;
}
