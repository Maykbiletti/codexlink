param([Parameter(Mandatory)][ValidateSet('token','direct','add-group','remove-group','reconnect','restart','ensure')][string]$Action)
$ErrorActionPreference = 'Stop'
$root = $env:BLUN_TELEGRAM_STATE_DIR
$profileName = $env:BLUN_TELEGRAM_AGENT_NAME
if (!$root -or ![IO.Path]::IsPathRooted($root) -or $profileName -notmatch '^[a-zA-Z0-9_-]{1,64}$') {
    throw 'Open a local CodexLink profile first.'
}
$root = (Get-Item -LiteralPath $root -Force).FullName
$file = Join-Path $root 'telegram-menu.json'
$encoding = [Text.UTF8Encoding]::new($false)
$settings = [PSCustomObject]@{version=1; profile=$profileName; chats=@(); protectedToken=''}
$snapshot = $null
if (Test-Path -LiteralPath $file) {
    if ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid settings path.' }
    $snapshot = (Get-FileHash -LiteralPath $file).Hash
    $settings = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    if ($settings.version -ne 1 -or $settings.profile -cne $profileName -or $settings.chats -isnot [array]) {
        throw 'Invalid Telegram profile.'
    }
}

function Save-Settings {
    $stage = $file + '.' + [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::WriteAllText($stage, ($settings | ConvertTo-Json -Depth 4), $encoding)
        if ($snapshot) {
            if ((Get-FileHash -LiteralPath $file).Hash -ne $snapshot) { throw 'Settings changed. Open the menu again.' }
            [IO.File]::Replace($stage, $file, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($stage, $file)
        }
    } finally { if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) } }
}

function Start-ProfileBridge {
    if (!$settings.protectedToken -or !$settings.chats.Count) { throw 'Set a token and allow a chat first.' }
    $manager = Join-Path (Split-Path -Parent $PSScriptRoot) 'telegram-plugin\sidecar-manager.js'
    $oldToken = $env:BLUN_TELEGRAM_BOT_TOKEN
    $oldRevision = $env:CODEXLINK_TELEGRAM_REVISION
    $oldRestart = $env:BLUN_TELEGRAM_SIDECAR_FORCE_RESTART
    $secure = ConvertTo-SecureString $settings.protectedToken
    try {
        $env:BLUN_TELEGRAM_BOT_TOKEN = [PSCredential]::new('Telegram', $secure).GetNetworkCredential().Password
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $env:CODEXLINK_TELEGRAM_REVISION = [BitConverter]::ToString($sha.ComputeHash($encoding.GetBytes($settings.protectedToken))).Replace('-','')
        } finally { $sha.Dispose() }
        $env:BLUN_TELEGRAM_SIDECAR_FORCE_RESTART = if ($Action -eq 'restart') { '1' } else { '0' }
        $report = & node $manager | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or !$report.ok -or !$report.enabled) { throw 'Telegram bridge unavailable.' }
        foreach ($role in 'poller','dispatcher','responder') {
            if (!$report.$role.started -and $report.$role.reason -ne 'already_running') {
                throw 'Telegram bridge did not start completely.'
            }
        }
    } finally {
        $secure.Dispose()
        $env:BLUN_TELEGRAM_BOT_TOKEN = $oldToken
        $env:CODEXLINK_TELEGRAM_REVISION = $oldRevision
        $env:BLUN_TELEGRAM_SIDECAR_FORCE_RESTART = $oldRestart
    }
}

if ($Action -eq 'ensure') { Start-ProfileBridge; return }
Write-Host "Telegram | $profileName" -ForegroundColor Cyan
if ($Action -in 'restart','reconnect') {
    if ((Read-Host "Confirm Telegram ${Action}? [y/N]") -eq 'y') { Start-ProfileBridge }
    return
}
if (!$snapshot -and (Test-Path -LiteralPath (Join-Path $root '.env')) -and
    (Select-String -LiteralPath (Join-Path $root '.env') -Pattern '^\s*(BLUN_)?TELEGRAM_BOT_TOKEN\s*=\s*\S' -Quiet)) {
    throw 'This profile uses legacy Telegram settings. Use a new profile for the local menu.'
}
if ($Action -eq 'token') {
    $secret = Read-Host 'Bot token (empty to cancel)' -AsSecureString
    if (!$secret -or !$secret.Length) { return }
    try {
        $value = [PSCredential]::new('Telegram', $secret).GetNetworkCredential().Password
        if ($value -cnotmatch '^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{20,128}$') { throw 'Invalid Telegram token format.' }
        if ($settings.protectedToken) {
            $previous = ConvertTo-SecureString $settings.protectedToken
            try {
                if (![PSCredential]::new('Telegram', $previous).GetNetworkCredential().Password.StartsWith($value.Split(':')[0] + ':')) {
                    throw 'Use a new profile for a different bot.'
                }
            } finally { $previous.Dispose() }
        }
        if ((Read-Host 'Save for this Windows user? [y/N]') -ne 'y') { return }
        $settings.protectedToken = ConvertFrom-SecureString $secret
    } finally { $value = $null; $secret.Dispose() }
} else {
    $direct = $Action -eq 'direct'
    $pattern = if ($direct) { '^[1-9][0-9]{0,15}$' } else { '^-[1-9][0-9]{0,15}$' }
    $ids = @($settings.chats | Where-Object { $_ -match $pattern })
    Write-Host ('Allowed: ' + ($ids -join ', '))
    $id = (Read-Host 'Chat ID (empty to cancel)').Trim()
    if (!$id) { return }
    if ($id -notmatch $pattern -or [Math]::Abs([long]$id) -gt 9007199254740991) { throw 'Invalid chat ID.' }
    $remove = $ids -contains $id
    if (!$direct -and $remove -ne ($Action -eq 'remove-group')) { throw 'This group is already in the requested state.' }
    $verb = if ($remove) { 'Remove' } else { 'Allow' }
    if ((Read-Host "$verb chat ${id}? [y/N]") -ne 'y') { return }
    if ($remove) {
        $settings.chats = @($settings.chats | Where-Object { $_ -ne $id })
    } else { $settings.chats = @($settings.chats) + $id }
}
Save-Settings
Write-Host 'Saved. Use Restart Telegram bridge after setup or token changes.'
[void](Read-Host 'Enter to return')
