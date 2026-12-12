import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { isAllowedChat, pollOnce } from "../telegram-plugin/lib/bridge.js";
import { loadConfig } from "../telegram-plugin/lib/env.js";
import { verifyMenuBot } from "../telegram-plugin/lib/telegram.js";

test("the install includes the build inputs, not the developer's executable", () => {
  const {files} = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const name of ["bin/codexlink-telegram.ps1", "build-telegram-tui.ps1",
    "codex-0.172.0-lock.patch", "codex-0.172.0-telegram.patch"]) {
    assert.ok(files.includes(name), name);
    assert.ok(readFileSync(new URL("../" + name, import.meta.url)).length);
  }
  assert.ok(!files.includes("bin/") && !files.includes("bin/codexlink-tui.exe"));
});

test("Telegram identity is confirmed before connecting the bridge", async t => {
  const config = {botToken: "12345:fixture"};
  const api = t.mock.method(globalThis, "fetch", async url => {
    assert.ok(url.endsWith("/getMe"));
    return Response.json({ok:true, result:{id:12345, is_bot:true, username:"Sample_bot"}});
  });
  assert.equal(await verifyMenuBot(config), "sample_bot");
  api.mock.mockImplementation(async () => Response.json({ok:true, result:{id:22, is_bot:true, username:"Unrelated_bot"}}));
  await assert.rejects(verifyMenuBot(config), /did not confirm/);
});

test("native launcher maps resume, preserves off, never opens setup", { skip: process.platform !== "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "codexlink launcher "));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  cpSync(new URL("../blun-codex.ps1", import.meta.url), join(root, "blun-codex.ps1"));
  mkdirSync(join(root, "bin"));
  for (const name of ["codexlink-tui.exe", "codexlink-telegram.ps1"]) writeFileSync(join(root, "bin", name), "");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    function powershell { Write-Output ($args -join '|'); $global:LASTEXITCODE=0 }
    & .\\blun-codex.ps1
    & .\\blun-codex.ps1 resume
    & .\\blun-codex.ps1 resume --last
    & .\\blun-codex.ps1 --telegram off
  `], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /-TelegramMode\|plugin$/);
  assert.match(lines[1], /-ResumeSession\|picker$/);
  assert.match(lines[2], /-ResumeSession\|--last$/);
  assert.match(lines[3], /-TelegramMode\|off$/);
});

test("direct permission never authorizes a group or a different user", () => {
  const config = { menuManaged: true, allowedChatIds: ["321", "-65"] };
  assert.equal(isAllowedChat(config, { chatId: "321", userId: 321 }), true);
  assert.equal(isAllowedChat(config, { chatId: "321", userId: 322 }), false);
  assert.equal(isAllowedChat(config, { chatId: "-64", userId: 321 }), false);
  assert.equal(isAllowedChat(config, { chatId: "-65", userId: 311 }), true);
  assert.equal(isAllowedChat({ ...config, allowedChatIds: [] }, { chatId: "-65" }), false);
});

test("menu profile in isolation", { skip: process.platform !== "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexlink menu "));
  const original = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in original)) delete process.env[k];
    Object.assign(process.env, original);
    rmSync(root, { force: true, recursive: true });
  });
  const isolated = {
    SystemRoot: process.env.SystemRoot, PATH: dirname(process.execPath) + ";" + process.env.PATH,
    PATHEXT: process.env.PATHEXT, TEMP: root, TMP: root,
    USERPROFILE: root, HOME: root, BLUN_TELEGRAM_AGENT_NAME: "profileA",
    CODEXLINK_MENU: "1", BLUN_TELEGRAM_STATE_DIR: root
  };
  Object.assign(process.env, isolated);
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "telegram-plugin"));
  cpSync(new URL("../bin/codexlink-telegram.ps1", import.meta.url), join(root, "bin/codexlink-telegram.ps1"));
  const token = "123456:" + "q".repeat(36);
  // The fake manager never opens a network connection or starts a bot.
  writeFileSync(join(root, "telegram-plugin/sidecar-manager.js"), `
    const e = process.env;
    if (e.BLUN_TELEGRAM_BOT_TOKEN !== '123456:' + 'q'.repeat(36) ||
        e.BLUN_TELEGRAM_SIDECAR_FORCE_RESTART !== e.EXPECT_RESTART ||
        !/^[0-9A-F]{64}$/.test(e.CODEXLINK_TELEGRAM_REVISION)) process.exit(1);
    const up = {started:true};
    console.log(JSON.stringify({ok:true,enabled:true,poller:up,dispatcher:up,responder:up}));
  `);
  const file = join(root, "telegram-menu.json");
  function run(action, inputs, success = true) {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      function Read-Host {
        param([string]$Prompt,[switch]$AsSecureString)
        $s=[Console]::ReadLine()
        if ($AsSecureString) { return ConvertTo-SecureString $s -AsPlainText -Force }
        return $s
      }
      & .\\bin\\codexlink-telegram.ps1 ${action}
    `], { cwd: root, input: inputs.join("\n") + "\n", encoding: "utf8",
      env: { ...isolated, EXPECT_RESTART: action === "restart" ? "1" : "0" } });
    assert.ifError(result.error);
    assert.equal((result.stdout + result.stderr).includes(token), false);
    assert.equal(result.status === 0, success, result.stderr);
  }
  run("token", [token, "y"]);
  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes(token), false);
  cpSync(new URL("../start-codex-agent.ps1", import.meta.url), join(root, "launcher.ps1"));
  run("direct", ["321", "n"]);
  run("add-group", ["321"], false);
  run("token", ["7" + token, "y"], false);
  assert.equal(readFileSync(file, "utf8"), raw);
  run("direct", ["321", "y"]);
  run("add-group", ["-65", "y"]);
  const boot = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $script = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path launcher.ps1),[ref]$null,[ref]$null)
    $fn = $script.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-ConfiguredSidecars'}, $true)
    . ([ScriptBlock]::Create($fn.Extent.Text))
    $menuManaged = $true
    $menuHelper = '.\\bin\\codexlink-telegram.ps1'
    $menuFile = 'not-configured.json'
    if (Start-ConfiguredSidecars) { throw 'Unexpected start without configuration' }
    $menuFile = 'telegram-menu.json'
    if (!(Start-ConfiguredSidecars)) { throw 'Configured startup skipped' }
  `], {cwd:root,env:{...isolated,EXPECT_RESTART:"0"},encoding:"utf8"});
  assert.equal(boot.status, 0, boot.stderr);
  for (const action of ["ensure", "reconnect", "restart"]) run(action, ["y"]);
  process.env.BLUN_TELEGRAM_BOT_TOKEN = token;
  process.env.CODEXLINK_TELEGRAM_REVISION = createHash("sha256").update(JSON.parse(raw).protectedToken).digest("hex");
  writeFileSync(join(root, ".env"), "BLUN_TELEGRAM_ALLOWED_CHAT_ID=888\nBLUN_TELEGRAM_BOT_TOKEN=unused\n");
  const config = loadConfig();
  assert.deepEqual(config.allowedChatIds, ["321", "-65"]);
  assert.ok(config.botToken === token);
  assert.equal(config.mnemoSyncEnabled, false);
  assert.equal(config.teamRelayMode, "off");
  assert.equal(config.groupDeliveryMode, "mentions");
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url.split("/").at(-1));
    run("remove-group", ["-65", "y"]);
    return Response.json({ok:true, result:[{
      update_id: 123,
      message: {message_id: 9, text: "@Sample_bot test", from: {id: 321}, chat: {id: -65, type:"group"}}
    }]});
  });
  const poll = await pollOnce();
  assert.equal(poll.ignored, 1);
  assert.equal(poll.captured, 0);
  assert.deepEqual(requests, ["getUpdates"]);
  assert.deepEqual(loadConfig().allowedChatIds, ["321"]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "state.json"), "utf8")).queue, []);
  run("direct", ["321", "y"]);
  assert.deepEqual(loadConfig().allowedChatIds, []);
  assert.equal(loadConfig().botToken, "");
  run("ensure", [], false);
  writeFileSync(file, "{");
  assert.deepEqual(loadConfig().allowedChatIds, []);
  assert.equal(loadConfig().botToken, "");
});
