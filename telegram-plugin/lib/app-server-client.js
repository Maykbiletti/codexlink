import { randomUUID } from "node:crypto";

function normalizeWsUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) {
    throw new Error("App-server websocket URL is missing.");
  }
  return value;
}

function makeError(message, meta = {}) {
  const error = new Error(message);
  Object.assign(error, meta);
  return error;
}

function parseJson(data) {
  const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
  return JSON.parse(text);
}

function buildInitializeRequest(id) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      clientInfo: {
        name: "codexlink-telegram",
        version: "0.2.0"
      },
      capabilities: {
        experimentalApi: true
      }
    }
  };
}

function buildInitializedNotification() {
  return {
    jsonrpc: "2.0",
    method: "initialized"
  };
}

function extractThreadId(response) {
  return response?.result?.thread?.id
    || response?.result?.threadId
    || response?.result?.id
    || "";
}

function extractTurnId(response) {
  return response?.result?.turn?.id
    || response?.result?.turnId
    || response?.result?.id
    || "";
}

function extractActiveTurnId(turnsResponse) {
  const turns = Array.isArray(turnsResponse?.result?.data) ? turnsResponse.result.data : [];
  const active = turns.find((turn) => String(turn?.status || "").trim() === "inProgress");
  return String(active?.id || "").trim();
}

function extractThreadPath(response) {
  return response?.result?.thread?.path
    || response?.result?.path
    || "";
}

function normalizeUserInput(input) {
  const items = Array.isArray(input) ? input : [];
  return items.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    if (item.type === "text" && !Array.isArray(item.text_elements)) {
      return {
        ...item,
        text_elements: []
      };
    }
    return item;
  });
}

function buildTextInput(text) {
  return [
    {
      type: "text",
      text,
      text_elements: []
    }
  ];
}

export class AppServerClient {
  constructor(wsUrl, options = {}) {
    this.wsUrl = normalizeWsUrl(wsUrl);
    this.timeoutMs = Number.parseInt(String(options.timeoutMs || "15000"), 10) || 15000;
    this.socket = null;
    this.pending = new Map();
    this.nextId = 1;
    this.connected = false;
  }

  async connect() {
    if (this.connected && this.socket?.readyState === WebSocket.OPEN) {
      return;
    }

    const socket = new WebSocket(this.wsUrl);
    this.socket = socket;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(makeError(`Timed out connecting to ${this.wsUrl}`));
      }, this.timeoutMs);

      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });

      socket.addEventListener("error", (event) => {
        clearTimeout(timer);
        reject(makeError(`WebSocket connection failed for ${this.wsUrl}`, { cause: event?.error || event }));
      }, { once: true });
    });

    socket.addEventListener("message", (event) => {
      let message;
      try {
        message = parseJson(event.data);
      } catch (error) {
        return;
      }

      if (message && Object.prototype.hasOwnProperty.call(message, "id")) {
        const key = String(message.id);
        const pending = this.pending.get(key);
        if (!pending) {
          return;
        }
        this.pending.delete(key);
        clearTimeout(pending.timer);
        if (message.error) {
          pending.reject(makeError(message.error.message || "App-server request failed.", {
            code: message.error.code,
            data: message.error.data
          }));
          return;
        }
        pending.resolve(message);
      }
    });

    socket.addEventListener("close", () => {
      this.connected = false;
      for (const [key, pending] of this.pending.entries()) {
        clearTimeout(pending.timer);
        pending.reject(makeError("App-server websocket closed before request completed."));
        this.pending.delete(key);
      }
    });

    const initId = String(this.nextId++);
    const initPromise = this._waitForResponse(initId);
    await this._sendRaw(buildInitializeRequest(Number(initId)));
    const initializeResponse = await initPromise;
    if (!initializeResponse?.result) {
      throw makeError("App-server initialize returned no result.");
    }
    await this._sendRaw(buildInitializedNotification());

    this.connected = true;
  }

  async request(method, params, options = {}) {
    await this.connect();
    if (options.current && !options.current()) throw makeError("Console changed before submit.", { busy: true });
    const id = String(this.nextId++);
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      params
    };

    const responsePromise = this._waitForResponse(id, options.timeoutMs);
    await this._sendRaw(payload);
    return responsePromise;
  }

  async close() {
    if (!this.socket) {
      return;
    }
    try {
      this.socket.close();
    } catch {
      // Ignore shutdown errors.
    }
    this.connected = false;
    this.socket = null;
  }

  async _sendRaw(payload) {
    const text = JSON.stringify(payload);
    this.socket.send(text);
  }

  _waitForResponse(id, timeoutOverride) {
    const timeoutMs = Number.parseInt(String(timeoutOverride || this.timeoutMs), 10) || this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(makeError(`App-server request ${id} timed out.`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
    });
  }
}

export async function startThreadOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 20000 });
  try {
    const response = await client.request("thread/start", {
      cwd: options.cwd || null,
      model: options.model || null,
      sandbox: options.sandbox || null,
      approvalPolicy: options.approvalPolicy || null,
      personality: options.personality || null,
      threadSource: "user",
      sessionStartSource: "startup"
    }, { timeoutMs: options.timeoutMs || 20000 });

    const threadId = extractThreadId(response);
    if (!threadId) {
      throw makeError("App-server thread/start returned no thread id.");
    }

    return {
      ok: true,
      threadId,
      response
    };
  } finally {
    await client.close();
  }
}

export async function startTextTurnOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 20000 });
  try {
    const input = Array.isArray(options.input) && options.input.length > 0
      ? normalizeUserInput(options.input)
      : buildTextInput(options.text);
    const response = await client.request("turn/start", {
      threadId: options.threadId,
      input,
      model: options.model || null,
      effort: options.effort || null,
      personality: options.personality || null
    }, { timeoutMs: options.timeoutMs || 20000 });

    return {
      ok: true,
      busy: false,
      turnId: extractTurnId(response),
      response
    };
  } catch (error) {
    const details = `${error?.message || error}`.toLowerCase();
    const busy = details.includes("active turn")
      || details.includes("cannot accept")
      || details.includes("already running")
      || details.includes("busy");

    return {
      ok: false,
      busy,
      error
    };
  } finally {
    await client.close();
  }
}

export async function getActiveTurnIdOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 10000 });
  try {
    const response = await client.request("thread/turns/list", {
      threadId: options.threadId,
      limit: options.limit || 8,
      sortDirection: "desc",
      itemsView: "notLoaded"
    }, { timeoutMs: Math.min(options.timeoutMs || 10000, 5000) });
    return {
      ok: true,
      activeTurnId: extractActiveTurnId(response),
      response
    };
  } catch (error) {
    return {
      ok: false,
      activeTurnId: "",
      error
    };
  } finally {
    await client.close();
  }
}

// turn/start may steer into a concurrent editor turn. A turn ID alone
// cannot distinguish that race from a Telegram-only request.
export async function telegramTurnOrigin(wsUrl, entry, receipts = []) {
  if (!entry.clientUserMessageId || !entry.threadId || !entry.turnId) return "ambiguous";
  if (!wsUrl) return "wait";
  const client = new AppServerClient(wsUrl, { timeoutMs: 5000 });
  try {
    let cursor;
    for (let page = 0; page < 8; page++) {
      const { result } = await client.request("thread/turns/list", {
        threadId: entry.threadId, limit: 3, sortDirection: "desc", itemsView: "full", cursor
      });
      const turn = result.data.find(row => row.id === entry.turnId);
      if (turn) {
        if (turn.itemsView !== "full" || !Array.isArray(turn.items)) return "wait";
        const inputs = turn.items.filter(item => item.type === "userMessage");
        if (!inputs.length) return "wait";
        if (inputs.length > 1 && turn.status === "completed" && entry.chatType === "private" && !entry.telegramThreadId &&
            inputs.at(-1).clientId === entry.clientUserMessageId &&
            !turn.items.some(item => item.type === "functionCallOutput" && item.name === "send_message_to_thread")) {
          const known = receipts.filter(r => r.threadId === entry.threadId && r.turnId === entry.turnId &&
            r.chatType === "private" && r.chatId === entry.chatId && !r.telegramThreadId && !r.senderIsBot);
          const ids = new Set(known.map(r => r.clientUserMessageId).filter(Boolean));
          if (inputs.every(input => ids.delete(input.clientId))) return "verified";
        }
        return inputs.length === 1 && inputs[0].clientId === entry.clientUserMessageId
          ? "verified" : "ambiguous";
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return "wait";
  } catch {
    return "wait";
  } finally {
    await client.close();
  }
}

export async function startQueuedTextTurnOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 20000 });
  try {
    const input = Array.isArray(options.input) && options.input.length > 0
      ? normalizeUserInput(options.input)
      : buildTextInput(options.text);

    let activeTurnId = "";
    try {
      const turnsResponse = await client.request("thread/turns/list", {
        threadId: options.threadId,
        // An older interrupted turn may still be marked active after resume.
        limit: options.requireIdle ? 1 : 8,
        sortDirection: "desc",
        itemsView: "notLoaded"
      }, { timeoutMs: Math.min(options.timeoutMs || 20000, 5000) });
      if (options.requireIdle && !Array.isArray(turnsResponse?.result?.data)) {
        return { ok: false, busy: true };
      }
      activeTurnId = extractActiveTurnId(turnsResponse);
      if (options.requireIdle) {
        if ((activeTurnId && !options.steerActiveTurn) || !options.current?.()) return { ok: false, busy: true };
        const { result } = await client.request("thread/read", {
          threadId: options.threadId, includeTurns: false
        }, { timeoutMs: 5000 });
        const thread = result?.thread;
        if (thread?.id !== options.threadId || thread.status?.type !== (activeTurnId ? "active" : "idle") ||
            thread.parentThreadId || thread.source?.subAgent || !options.current()) {
          return { ok: false, busy: true };
        }
      }
    } catch (error) {
      if (options.requireIdle) return { ok: false, busy: true, error };
      activeTurnId = "";
    }

    const clientUserMessageId = "codexlink-telegram:" + randomUUID();
    if (options.requireIdle && activeTurnId && options.steerActiveTurn) {
      try {
        const response = await client.request("turn/steer", {
          threadId: options.threadId, expectedTurnId: activeTurnId, clientUserMessageId, input
        }, { timeoutMs: options.timeoutMs || 20000, current: options.current });
        if (response?.result?.turnId !== activeTurnId) {
          return { ok: false, busy: false, error: makeError("Unconfirmed steering receipt.") };
        }
        return { ok: true, busy: false, steered: true, clientUserMessageId, turnId: activeTurnId, response };
      } catch (error) {
        // A transport timeout may follow acceptance. Do not retry an uncertain input.
        return { ok: false, busy: error?.busy === true, error };
      }
    }
    const response = await client.request("turn/start", {
      threadId: options.threadId,
      input,
      clientUserMessageId,
      model: options.model || null,
      effort: options.effort || null,
      personality: options.personality || null,
      responsesapiClientMetadata: {
        source: "telegram",
        delivery: "runtime_turn_queue"
      }
    }, { timeoutMs: options.timeoutMs || 20000, current: options.current });

    return {
      ok: true,
      busy: false,
      queuedBehindActiveTurn: Boolean(activeTurnId),
      steered: false,
      clientUserMessageId,
      turnId: extractTurnId(response),
      activeTurnId,
      response
    };
  } catch (error) {
    const details = `${error?.message || error}`.toLowerCase();
    const busy = error?.busy === true || details.includes("active turn")
      || details.includes("cannot accept")
      || details.includes("already running")
      || details.includes("busy");

    return {
      ok: false,
      busy,
      steered: false,
      error
    };
  } finally {
    await client.close();
  }
}

export async function startOrSteerTextTurnOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 20000 });
  try {
    const input = Array.isArray(options.input) && options.input.length > 0
      ? normalizeUserInput(options.input)
      : buildTextInput(options.text);

    let activeTurnId = "";
    try {
      const turnsResponse = await client.request("thread/turns/list", {
        threadId: options.threadId,
        limit: 8,
        itemsView: "notLoaded"
      }, { timeoutMs: Math.min(options.timeoutMs || 20000, 5000) });
      activeTurnId = extractActiveTurnId(turnsResponse);
    } catch {
      activeTurnId = "";
    }

    if (activeTurnId && options.steerActiveTurn === false) {
      return {
        ok: false,
        busy: true,
        steered: false,
        turnId: activeTurnId,
        error: makeError("Active turn is still running; wait for an idle turn/start.")
      };
    }

    if (activeTurnId) {
      try {
        const steerResponse = await client.request("turn/steer", {
          threadId: options.threadId,
          expectedTurnId: activeTurnId,
          input,
          responsesapiClientMetadata: {
            source: "telegram"
          }
        }, { timeoutMs: options.timeoutMs || 20000 });

        return {
          ok: true,
          busy: false,
          steered: true,
          turnId: extractTurnId(steerResponse) || activeTurnId,
          response: steerResponse
        };
      } catch (error) {
        const details = `${error?.message || error}`.toLowerCase();
        const notSteerable = details.includes("activeturnnotsteerable")
          || details.includes("not steerable")
          || details.includes("cannot accept same-turn steering");
        const staleTurn = details.includes("expectedturnid")
          || details.includes("precondition")
          || details.includes("does not match")
          || details.includes("no active turn");
        if (notSteerable) {
          return {
            ok: false,
            busy: true,
            steered: true,
            turnId: activeTurnId,
            error
          };
        }
        if (!staleTurn) {
          return {
            ok: false,
            busy: true,
            steered: true,
            turnId: activeTurnId,
            error
          };
        }
      }
    }

    const response = await client.request("turn/start", {
      threadId: options.threadId,
      input,
      model: options.model || null,
      effort: options.effort || null,
      personality: options.personality || null,
      responsesapiClientMetadata: {
        source: "telegram"
      }
    }, { timeoutMs: options.timeoutMs || 20000 });

    return {
      ok: true,
      busy: false,
      steered: false,
      turnId: extractTurnId(response),
      response
    };
  } catch (error) {
    const details = `${error?.message || error}`.toLowerCase();
    const busy = details.includes("active turn")
      || details.includes("cannot accept")
      || details.includes("already running")
      || details.includes("busy");

    return {
      ok: false,
      busy,
      steered: false,
      error
    };
  } finally {
    await client.close();
  }
}

export async function readThreadOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 10000 });
  try {
    const response = await client.request("thread/read", {
      threadId: options.threadId,
      includeTurns: Boolean(options.includeTurns)
    }, { timeoutMs: options.timeoutMs || 10000 });
    const threadId = extractThreadId(response);
    return {
      ok: Boolean(threadId),
      threadId,
      threadPath: extractThreadPath(response),
      response
    };
  } finally {
    await client.close();
  }
}

export async function listLoadedThreadsOverWs(options) {
  const client = new AppServerClient(options.wsUrl, { timeoutMs: options.timeoutMs || 10000 });
  try {
    const response = await client.request("thread/loaded/list", {}, { timeoutMs: options.timeoutMs || 10000 });
    const data = Array.isArray(response?.result?.data) ? response.result.data : [];
    return {
      ok: true,
      data,
      response
    };
  } finally {
    await client.close();
  }
}
