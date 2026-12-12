[CmdletBinding()]
param([Parameter(Mandatory)][string]$Source, [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$pin = '3d86e43b075adeba2193ec5c22ac92f55afd82e6'
$patch = Join-Path $PSScriptRoot 'codex-0.172.0-telegram.patch'
# The release tag still lists 0.0.0 for its own workspace packages in Cargo.lock.
$versionPatch = Join-Path $PSScriptRoot 'codex-0.172.0-lock.patch'
$target = Join-Path $PSScriptRoot 'bin\codexlink-tui.exe'
if ((git -C $Source rev-parse HEAD) -ne $pin -or $LASTEXITCODE) { throw 'Expected Codex rust-v0.172.0.' }
$changes = git -C $Source status --porcelain
if ($changes -or $LASTEXITCODE) { throw 'Use a clean Codex checkout.' }
git -C $Source apply --check $versionPatch $patch
if ($LASTEXITCODE) { throw 'Telegram patch does not match the source.' }
if ($CheckOnly) { return }
# Isolate the build from the supplied source checkout.
$build = Join-Path $env:TEMP ('cl-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
git -C $Source worktree add --detach $build $pin
if ($LASTEXITCODE) { throw 'Could not create build tree.' }
Write-Host "Build tree: $build"
git -C $build apply $versionPatch $patch
if ($LASTEXITCODE) { throw 'Could not apply Telegram patch.' }
Push-Location (Join-Path $build 'codex-rs')
try {
    $out = Join-Path $build 'target'
    $test = cargo +1.99.1 test --target-dir $out --locked -p codex-tui --lib telegram_
    $rc = $LASTEXITCODE
    $test | Write-Host
    if ($rc -or !($test -match 'telegram_menu_stays_local_and_escape_cancels \.\.\. ok') -or
        !($test -match 'telegram_menu_tui_preference \.\.\. ok') -or
        !($test -match 'telegram_menu_language_and_hints \.\.\. ok') -or
        !($test -match 'telegram_turn_keeps_local_enter_in_the_followup_queue \.\.\. ok') -or
        !($test -match 'telegram_turn_restored_only_from_native_id_and_cleared_on_completion \.\.\. ok')) {
        throw 'Telegram menu or turn isolation test failed or was skipped.'
    }
    cargo +1.99.1 build --target-dir $out --locked --release -p codex-cli --bin codex
    if ($LASTEXITCODE) { throw 'Native build failed.' }
    $binary = Join-Path $out 'release\codex.exe'
    if (!(Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'Native executable missing.' }
    $stage = $target + '.' + [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::Copy($binary, $stage)
        if ([IO.File]::Exists($target)) {
            [IO.File]::Replace($stage, $target, [System.Management.Automation.Language.NullString]::Value)
        } else { [IO.File]::Move($stage, $target) }
    } finally { if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) } }
    Get-FileHash -LiteralPath $target -Algorithm SHA256
} finally { Pop-Location }
