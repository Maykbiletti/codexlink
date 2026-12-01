import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { checkManagedNativeTelegram, launchManagedNativeTelegram, replyManagedNativeTelegram } from "./lib/native-telegram-launcher.js";

const fail = code => Object.assign(new Error(code), { code });
const invalidConfig = () => fail("TELEGRAM_NATIVE_CLI_CONFIG_INVALID");
const usage = "Usage: codexlink telegram-native check | run | reply <update-id> --confirm";
const botEnv = "BLUN_NATIVE_TELEGRAM_BOT_TOKEN";
const guardEnv = "BLUN_NATIVE_TELEGRAM_GUARD_TOKEN";

function parseArgs(args) {
  const [action, rawId, confirm] = args;
  if (args.length === 1 && ["check", "run"].includes(action)) return { action };
  const updateId = Number(rawId);
  if (args.length === 3 && action === "reply" && confirm === "--confirm" &&
      Number.isSafeInteger(updateId) && updateId >= 0 && String(updateId) === rawId) {
    return { action, request: { updateId, confirmed: true } };
  }
  throw fail("TELEGRAM_NATIVE_CLI_ARGUMENTS_INVALID");
}

function readHostFile(path) {
  const stamp = stat => [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  const snapshot = () => {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || relative(path, realpathSync.native(path)) !== "") throw invalidConfig();
    return stamp(info);
  };
  const before = snapshot();
  const fd = openSync(path, "r");
  try {
    if (before !== stamp(fstatSync(fd, { bigint: true }))) throw invalidConfig();
    const contents = readFileSync(fd);
    if (before !== stamp(fstatSync(fd, { bigint: true })) || before !== snapshot()) throw invalidConfig();
    return contents;
  } finally { closeSync(fd); }
}

function knownObject(value, fields) {
  return value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every(key => fields.includes(key));
}

async function loadOptions(signal, action) {
  const token = process.env[botEnv], serviceToken = process.env[guardEnv];
  if (typeof token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(token) || !serviceToken) {
    throw fail("TELEGRAM_NATIVE_CLI_CREDENTIALS_MISSING");
  }
  // Keep the launcher-only credentials out of the subsequently loaded host policy's environment.
  delete process.env[botEnv];
  delete process.env[guardEnv];
  try {
    const codexHome = join(homedir(), ".codex");
    const digest = createHash("sha256").update(token).digest("hex");
    const root = join(codexHome, "channels", "codexlink-telegram-native", digest);
    const config = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readHostFile(join(root, "launcher.json"))));
    if (!knownObject(config, ["version", "dispatchEndpoint", "bindings", "retiredSessionIds", "initialOffset", "guard", "policySha256"]) ||
        config.version !== 1 || typeof config.dispatchEndpoint !== "string" || !Array.isArray(config.bindings) ||
        !knownObject(config.guard, ["endpoint", "language", "agentId"]) ||
        ![config.guard.endpoint, config.guard.language, config.guard.agentId].every(value => typeof value === "string") ||
        typeof config.policySha256 !== "string" || !/^[0-9a-f]{64}$/.test(config.policySha256) ||
        (config.initialOffset !== undefined && (!Number.isSafeInteger(config.initialOffset) || config.initialOffset < 0))) {
      throw invalidConfig();
    }
    const bytes = readHostFile(join(root, "policy.mjs"));
    if (createHash("sha256").update(bytes).digest("hex") !== config.policySha256) throw invalidConfig();
    // Load the checked bytes, not the filename again after the integrity check.
    const policy = await import(`data:text/javascript;base64,${bytes.toString("base64")}`);
    if (typeof policy.authorize !== "function" || typeof policy.classifyResponse !== "function") throw invalidConfig();
    return {
      codexHome, token, signal, dispatchEndpoint: config.dispatchEndpoint, bindings: config.bindings,
      retiredSessionIds: config.retiredSessionIds,
      ...(action === "run" && config.initialOffset !== undefined ? { initialOffset: config.initialOffset } : {}),
      authorize: policy.authorize,
      guard: { ...config.guard, serviceToken, classifyResponse: policy.classifyResponse }
    };
  } catch { throw invalidConfig(); }
}

export async function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return 0;
  }
  const stop = new AbortController();
  const abort = () => stop.abort();
  try {
    const { action, request } = parseArgs(args);
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    const options = await loadOptions(stop.signal, action);
    switch (action) {
      case "check":
        console.log(JSON.stringify({ status: await checkManagedNativeTelegram(options) }));
        return 0;
      case "reply": {
        const status = await replyManagedNativeTelegram(options, request);
        console.log(JSON.stringify({ status }));
        return status === "sent" ? 0 : 1;
      }
      default:
        await launchManagedNativeTelegram(options);
        console.log(JSON.stringify({ status: "stopped" }));
        return 0;
    }
  } catch (error) {
    const code = typeof error?.code === "string" && /^TELEGRAM_[A-Z_]+$/.test(error.code) ? error.code : "TELEGRAM_NATIVE_CLI_FAILED";
    console.error(code);
    return 1;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
