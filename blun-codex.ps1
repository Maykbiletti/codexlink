$ErrorActionPreference = "Stop"

$runtimeRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$profile = "default"
$telegramMode = "inherit"
$workspace = ""
$remoteControl = $false
$printOnly = $false
$skipTelegramSetup = $false
$promptParts = @()
$parsedArgs = @($args)

if ($parsedArgs.Count -and $parsedArgs[0] -eq 'build-telegram') {
  if ($parsedArgs.Count -notin 2,3 -or ($parsedArgs.Count -eq 3 -and $parsedArgs[2] -ne '--check-only')) {
    throw 'Usage: codexlink build-telegram <codex-source> [--check-only]'
  }
  $source = (Resolve-Path -LiteralPath $parsedArgs[1] -ErrorAction Stop).Path
  & (Join-Path $runtimeRoot 'build-telegram-tui.ps1') -Source $source -CheckOnly:($parsedArgs.Count -eq 3)
  exit 0
}

$directCommands = @("telegram-status", "telegram-doctor", "telegram-setup", "telegram-relay-server", "doctor", "install", "repair")
for ($scanIndex = 0; $scanIndex -lt $parsedArgs.Count; $scanIndex++) {
  $token = $parsedArgs[$scanIndex]
  if ($token -in @("--profile", "--telegram", "--workspace")) {
    $scanIndex++
    continue
  }
  if ($directCommands -contains $token) {
    $commandArgs = @()
    if ($scanIndex -gt 0) {
      $commandArgs += @($parsedArgs[0..($scanIndex - 1)])
    }
    if ($scanIndex -lt ($parsedArgs.Count - 1)) {
      $commandArgs += @($parsedArgs[($scanIndex + 1)..($parsedArgs.Count - 1)])
    }
    if ($token -eq "telegram-relay-server") {
      $nodeArgs = @((Join-Path $runtimeRoot "telegram-plugin\team-relay-server.js"))
      if ($scanIndex -lt ($parsedArgs.Count - 1)) {
        $nodeArgs += @($parsedArgs[($scanIndex + 1)..($parsedArgs.Count - 1)])
      }
      & node @nodeArgs
      exit $LASTEXITCODE
    }
    if ($token -in @("install", "repair")) {
      if ($token -eq "repair") {
        $commandArgs += "-NoStart"
      }
      & powershell -ExecutionPolicy Bypass -File (Join-Path $runtimeRoot "codexlink-install.ps1") @commandArgs
      exit $LASTEXITCODE
    }
    $scriptName = switch ($token) {
      "telegram-status" { "telegram-status.ps1" }
      "telegram-setup" { "telegram-setup.ps1" }
      default { "telegram-doctor.ps1" }
    }
    & powershell -ExecutionPolicy Bypass -File (Join-Path $runtimeRoot $scriptName) @commandArgs
    exit $LASTEXITCODE
  }
}

for ($i = 0; $i -lt $parsedArgs.Count; $i++) {
  $arg = $parsedArgs[$i]
  switch ($arg) {
    "--profile" {
      $i++
      if ($i -ge $parsedArgs.Count) { throw "--profile requires a value" }
      $profile = $parsedArgs[$i]
      continue
    }
    "--telegram" {
      $i++
      if ($i -ge $parsedArgs.Count) { throw "--telegram requires a value" }
      $telegramMode = $parsedArgs[$i]
      continue
    }
    "--workspace" {
      $i++
      if ($i -ge $parsedArgs.Count) { throw "--workspace requires a value" }
      $workspace = $parsedArgs[$i]
      continue
    }
    "--remote-control" {
      $remoteControl = $true
      continue
    }
    "--print-only" {
      $printOnly = $true
      continue
    }
    "--skip-telegram-setup" {
      $skipTelegramSetup = $true
      continue
    }
    "telegram-status" {
      $commandArgs = @("-Profile", $profile)
      if ($i -lt ($parsedArgs.Count - 1)) {
        $commandArgs += @($parsedArgs[($i + 1)..($parsedArgs.Count - 1)])
      }
      & powershell -ExecutionPolicy Bypass -File (Join-Path $runtimeRoot "telegram-status.ps1") @commandArgs
      exit $LASTEXITCODE
    }
    "telegram-doctor" {
      $commandArgs = @("-Profile", $profile)
      if ($i -lt ($parsedArgs.Count - 1)) {
        $commandArgs += @($parsedArgs[($i + 1)..($parsedArgs.Count - 1)])
      }
      & powershell -ExecutionPolicy Bypass -File (Join-Path $runtimeRoot "telegram-doctor.ps1") @commandArgs
      exit $LASTEXITCODE
    }
    "doctor" {
      $commandArgs = @("-Profile", $profile)
      if ($i -lt ($parsedArgs.Count - 1)) {
        $commandArgs += @($parsedArgs[($i + 1)..($parsedArgs.Count - 1)])
      }
      & powershell -ExecutionPolicy Bypass -File (Join-Path $runtimeRoot "telegram-doctor.ps1") @commandArgs
      exit $LASTEXITCODE
    }
    "telegram-setup" {
      $commandArgs = @("-Profile", $profile)
      if ($i -lt ($parsedArgs.Count - 1)) {
        $commandArgs += @($parsedArgs[($i + 1)..($parsedArgs.Count - 1)])
      }
      & powershell -ExecutionPolicy Bypass -File (Join-Path $runtimeRoot "telegram-setup.ps1") @commandArgs
      exit $LASTEXITCODE
    }
    "telegram-plugin" {
      $telegramMode = "plugin"
      continue
    }
    default {
      $promptParts += $arg
    }
  }
}

$nativeMenu = !$remoteControl -and !$printOnly -and $telegramMode -ne "off" -and
  (Test-Path -LiteralPath (Join-Path $runtimeRoot "bin\codexlink-tui.exe") -PathType Leaf) -and
  (Test-Path -LiteralPath (Join-Path $runtimeRoot "bin\codexlink-telegram.ps1") -PathType Leaf)
if ($nativeMenu) {
  $telegramMode = "plugin"
  $skipTelegramSetup = $true
  if ($promptParts.Count -and $promptParts[0] -eq 'resume') {
    if ($promptParts.Count -gt 2 -or ($promptParts.Count -eq 2 -and
        $promptParts[1] -ne '--last' -and $promptParts[1] -notmatch '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$')) {
      throw 'Usage: codexlink resume [--last | thread-id]'
    }
    $resumeArgs = @($promptParts)
    $promptParts = @()
  }
}
if ($telegramMode -eq "plugin" -and -not $skipTelegramSetup -and -not $printOnly) {
  $setupArgs = @(
    "-ExecutionPolicy", "Bypass",
    "-File", (Join-Path $runtimeRoot "telegram-setup.ps1"),
    "-Profile", $profile,
    "-EnsureConfigured"
  )
  & powershell @setupArgs
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
}

$invokeArgs = @(
  "-ExecutionPolicy", "Bypass",
  "-File", (Join-Path $runtimeRoot "start-codex-agent.ps1"),
  "-Agent", $profile,
  "-TelegramMode", $telegramMode
)

if ($workspace) {
  $invokeArgs += "-Workspace"
  $invokeArgs += $workspace
}
if ($nativeMenu -and $resumeArgs) {
  $invokeArgs += '-ResumeSession'
  $invokeArgs += $(if ($resumeArgs.Count -eq 1) { 'picker' } else { $resumeArgs[1] })
}

if ($remoteControl) {
  $invokeArgs += "-RemoteControl"
}

if ($printOnly) {
  $invokeArgs += "-PrintOnly"
}

if ($promptParts.Count -gt 0) {
  $invokeArgs += "-Prompt"
  $invokeArgs += ($promptParts -join " ")
}

& powershell @invokeArgs
exit $LASTEXITCODE
