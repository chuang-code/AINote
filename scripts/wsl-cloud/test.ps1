$ErrorActionPreference = 'Stop'
Push-Location "$PSScriptRoot/../.."
try {
    $result = & ./node_modules/.bin/tsx.cmd scripts/wsl-cloud/smoke.ts
    $result
    if ($LASTEXITCODE -ne 0 -or ($result -join ' ') -notmatch 'probe-[a-f0-9-]{36}\.md') {
        throw 'Transfer test failed'
    }
    $probe = $Matches[0]
    wsl.exe -d Ubuntu-26.04 -- systemctl --user restart ainote-test-cloud
    if ($LASTEXITCODE -ne 0) { throw 'Restart failed' }
    Start-Sleep -Seconds 1
    & ./node_modules/.bin/tsx.cmd scripts/wsl-cloud/smoke.ts $probe
    if ($LASTEXITCODE -ne 0) { throw 'Recovery test failed' }
} finally {
    Pop-Location
}
