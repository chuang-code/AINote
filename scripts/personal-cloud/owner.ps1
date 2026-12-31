param([switch]$Create)
$ErrorActionPreference = 'Stop'
$email = 'owner@ainote.local'
$file = Join-Path $PSScriptRoot '../../../Cloud-Preview/owner.dpapi'
if ($Create) {
    if (Test-Path -LiteralPath $file) { throw 'Owner credential already exists' }
    $bytes = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $password = 'Aa1!' + [Convert]::ToBase64String($bytes)
    $secure = ConvertTo-SecureString $password -AsPlainText -Force
    $encrypted = ConvertFrom-SecureString $secure
    $password | wsl.exe -d Ubuntu-26.04 -- bash -lc 'node ~/.local/lib/ainote-cloud/server.mjs create owner@ainote.local'
    if ($LASTEXITCODE -ne 0) { throw 'Account creation failed' }
    Set-Content -LiteralPath $file -Value $encrypted -Encoding ascii
    Write-Output "Created $email"
} else {
    $secure = ConvertTo-SecureString (Get-Content -LiteralPath $file -Raw).Trim()
    $cred = [PSCredential]::new($email, $secure)
    Write-Output $email
    Write-Output $cred.GetNetworkCredential().Password
}
