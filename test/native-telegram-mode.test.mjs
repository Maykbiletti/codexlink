import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isNativeTelegramManaged } from "../telegram-plugin/lib/native-telegram-mode.js";
import { acquireNativeTelegramPollerLease } from "../telegram-plugin/lib/native-telegram-lease.js";
import { ensureBackgroundSidecars } from "../telegram-plugin/lib/sidecars.js";
import { downloadFileBuffer, getUpdates, sendMessage } from "../telegram-plugin/lib/telegram.js";

const fakeToken = "123456789:synthetic_not_a_real_bot";
const otherToken = "123456789:another_fixture";
const disabled = { code: "TELEGRAM_LEGACY_ROUTE_DISABLED" };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "codexlink-mode-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const codexHome = join(home, ".codex");
  const marker = join(codexHome, "channels", "telegram-poller-locks",
    `${createHash("sha256").update(fakeToken).digest("hex")}.native-only`);
  mkdirSync(codexHome);
  return {
    home, codexHome, marker,
    config: { botToken: fakeToken, pluginMode: "plugin", paths: { codexHome } },
    retire() {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, "", { flag: "wx" });
    }
  };
}

test("legacy transport and autostart refuse a retired bot without blocking other bots", async t => {
  const f = fixture(t);
  assert.equal(isNativeTelegramManaged(f.config), false);
  f.retire();
  assert.equal(isNativeTelegramManaged(f.config), true);
  assert.equal(isNativeTelegramManaged({ ...f.config, botToken: otherToken }), false);
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    calls.push([String(url), init.method]);
    return { json: async () => ({ ok: true, result: [] }) };
  });
  assert.equal(ensureBackgroundSidecars(f.config).reason, "native_managed");
  await assert.rejects(getUpdates(f.config, 10), disabled);
  await assert.rejects(sendMessage(f.config, { chatId: -20, text: "Synthetic answer" }), disabled);
  await assert.rejects(downloadFileBuffer(f.config, "synthetic"), disabled);
  assert.deepEqual(calls, []);
  await getUpdates({ ...f.config, botToken: otherToken }, 11);
  assert.equal(calls.length, 1);
});

test("an active or retained native lease blocks legacy even before a retirement marker exists", t => {
  const f = fixture(t);
  const release = acquireNativeTelegramPollerLease({ codexHome: f.codexHome, token: fakeToken });
  try { assert.equal(isNativeTelegramManaged(f.config), true); }
  finally { release(); }
  assert.equal(isNativeTelegramManaged(f.config), false);
  f.retire();
  const after = acquireNativeTelegramPollerLease({ codexHome: f.codexHome, token: fakeToken });
  after();
  assert.equal(isNativeTelegramManaged(f.config), true);
});

test("an already connected legacy MCP hides retired tools and rejects cached direct tool calls", async t => {
  const f = fixture(t);
  const stateDir = join(f.codexHome, "channels", "isolated-legacy");
  const stateFile = join(stateDir, "state.json");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../telegram-plugin/server.js", import.meta.url))],
    env: { USERPROFILE: f.home, HOME: f.home, BLUN_TELEGRAM_STATE_DIR: stateDir,
      BLUN_TELEGRAM_PLUGIN_MODE: "inherit", BLUN_TELEGRAM_BOT_TOKEN: fakeToken },
    stderr: "pipe"
  });
  const client = new Client({ name: "codexlink-mode-test", version: "fixture" });
  try {
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some(tool => tool.name === "bridge_reply"));
    f.retire();
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["bridge_status"]);
    for (const name of ["bridge_reply", "bridge_poll_once", "bridge_inject_next", "bridge_relay_once", "bridge_team_relay_once", "bridge_tail_activity"]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /TELEGRAM_LEGACY_ROUTE_DISABLED/);
    }
    const status = await client.callTool({ name: "bridge_status", arguments: {} });
    assert.deepEqual(JSON.parse(status.content[0].text), { ok: true, status: "native-managed" });
    assert.equal(existsSync(stateFile), false);
  } finally { await client.close(); }
});

test("Windows setup refuses the same bot before sending getUpdates and leaves another bot alone",
  { skip: process.platform !== "win32" }, t => {
    const f = fixture(t);
    f.retire();
    const harness = `
      $ErrorActionPreference = 'Stop'
      $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:FIXTURE_SETUP, [ref]$null, [ref]$null)
      $definitions = $ast.FindAll({ param($n)
        $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
          $n.Name -in @('Assert-LegacyTelegramSetupAllowed', 'Invoke-TelegramSetupRequest')
      }, $false)
      foreach ($definition in $definitions) { . ([scriptblock]::Create($definition.Extent.Text)) }
      function Invoke-RestMethod { 'fixture-network-call' }
      try { Invoke-TelegramSetupRequest -Token $env:FIXTURE_TOKEN -Method 'getUpdates'; exit 3 }
      catch { if ($_.Exception.Message -ne 'TELEGRAM_LEGACY_ROUTE_DISABLED') { throw } }
      Invoke-TelegramSetupRequest -Token $env:FIXTURE_OTHER_TOKEN -Method 'getUpdates'
    `;
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", harness], {
      encoding: "utf8", timeout: 10000, env: { ...process.env, USERPROFILE: f.home,
        FIXTURE_SETUP: fileURLToPath(new URL("../telegram-setup.ps1", import.meta.url)),
        FIXTURE_TOKEN: fakeToken, FIXTURE_OTHER_TOKEN: otherToken }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "fixture-network-call");
  });
