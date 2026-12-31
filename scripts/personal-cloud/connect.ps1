param([switch]$Android)
$ErrorActionPreference = 'Stop'
wsl.exe -d Ubuntu-26.04 -- systemctl --user start ainote-cloud
if ($LASTEXITCODE -ne 0) { throw 'Ubuntu-26.04 service unavailable' }
$health = curl.exe --noproxy "*" --retry 5 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:3100/health | ConvertFrom-Json
if ($health.data.service -ne 'ainote-cloud') { throw 'Unexpected service on 3100' }
if ($Android) {
    $adb = Join-Path $env:USERPROFILE 'android-sdk/platform-tools/adb.exe'
    $mapping = & $adb reverse --list
    if ($LASTEXITCODE -ne 0) { throw 'Connect one authorized Android device' }
    if ($mapping -match '\s+tcp:3100\s+(?!tcp:3100\s*$)') { throw 'Device port 3100 already in use' }
    & $adb reverse tcp:3100 tcp:3100
    if ($LASTEXITCODE -ne 0) { throw 'USB forwarding failed' }
}
Write-Output 'AINote cloud ready at http://127.0.0.1:3100'
