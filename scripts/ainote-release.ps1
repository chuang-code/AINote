#requires -Version 7.3
# Run on the Windows packaging host. Only Publish writes to GitHub.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BuildDir,
    [ValidateSet('Prepare','Check','VerifyPublished','Publish')][string]$Mode = 'Check',
    [string]$BuildTools = "$env:ANDROID_HOME/build-tools/36.0.0",
    [securestring]$Token,
    [string]$Notes
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path $PSScriptRoot
$dir = (Resolve-Path -LiteralPath $BuildDir).Path
$windows = Join-Path $dir Windows
$mobile = Get-Content "$root/apps/mobile/src/version.json" -Raw | ConvertFrom-Json
$v = $mobile.version
if ($v -notmatch '^\d+\.\d+\.\d+$' -or (Get-Content "$root/apps/desktop/src/version.json" -Raw | ConvertFrom-Json).version -ne $v) {
    throw 'Windows 与 Android 的源码版本必须一致'
}
node "$root/scripts/sync-app-version.mjs" --check
$tag = "ainote-v$v"
$setup = "$windows/installer/AINote-$v-Windows-x64-Setup.exe"
$zip = "$windows/AINote-$v-Windows-x64.zip"
$apk = "$dir/Android/AINote-$v-Android-arm64.apk"
$exe = 'AINote-Cleanup-Test.exe'
$files = @($setup, $zip, $apk)
if ($Mode -ne 'Prepare') {
    foreach ($file in $files) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "缺少发布文件 $file" }
    }
}

# Validate the final signed APK, not just its source configuration.
$badging = & "$BuildTools/aapt.exe" dump badging $apk
if (!$badging.Contains("native-code: 'arm64-v8a'") -or
    !$badging[0].StartsWith("package: name='com.ainote.cleanup.test' versionCode='$($mobile.versionCode)' versionName='$v' ")) {
    throw 'APK 包名、架构、版本号或版本码不匹配'
}
$cert = & "$BuildTools/apksigner.bat" verify --print-certs $apk
# Public signing certificate fingerprint of the 2.3.0 isolated APK.
if (!($cert -match '^Signer #1 certificate SHA-256 digest: fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c$')) {
    throw 'APK 与现有隔离版签名不一致'
}
if ($Mode -eq 'Prepare') {
    if (Test-Path -LiteralPath $zip) { throw "已有 ZIP，请使用新构建目录 $zip" }
    node "$root/apps/desktop/scripts/build-personal-installer.mjs" $windows
    tar.exe -a -cf $zip -C $windows win-unpacked
}
if ((Get-Item -LiteralPath $setup).VersionInfo.ProductVersion -ne $v) { throw '安装版版本不匹配' }
$archive = [IO.Compression.ZipFile]::OpenRead($zip)
try {
    $reader = [IO.StreamReader]::new($archive.GetEntry('win-unpacked/build-info.json').Open())
    try { $info = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    if ($info.appId -ne 'com.ainote.cleanup.test' -or $info.version -ne $v -or
        !$archive.GetEntry("win-unpacked/$exe") -or !$archive.GetEntry('win-unpacked/resources/app.asar')) {
        throw '免安装版内容或版本不匹配'
    }
} finally { $archive.Dispose() }

$hashes = @{}
foreach ($file in $files) {
    $hashes[$file] = 'sha256:' + (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "$(Split-Path $file -Leaf) $($hashes[$file])"
}
if ($Mode -in 'Prepare','Check') { return }

$repo = 'https://api.github.com/repos/chuang-code/AINote'
$headers = @{ Accept = 'application/vnd.github+json'; 'User-Agent' = 'AINote-Release' }
function Assert-ReleaseAssets($release) {
    $assets = Invoke-RestMethod "$repo/releases/$($release.id)/assets?per_page=100" -Headers $headers
    foreach ($file in $files) {
        $asset = $assets | Where-Object name -CEQ (Split-Path $file -Leaf)
        if ($asset.state -ne 'uploaded' -or $asset.digest -ne $hashes[$file] -or $asset.size -ne (Get-Item $file).Length) {
            throw "远端缺少文件或校验不一致 $file"
        }
    }
}
if ($Mode -eq 'Publish') {
    if (!$Token) { throw 'Publish 需要提供 GitHub 访问令牌' }
    $headers.Authorization = 'Bearer ' + [Net.NetworkCredential]::new('', $Token).Password
    $ref = Invoke-RestMethod "$repo/git/ref/tags/$tag" -Headers $headers
    if ($ref.ref -cne "refs/tags/$tag") { throw '未找到对应的 GitHub 标签' }
    $remote = Invoke-RestMethod "$repo/commits/$tag" -Headers $headers
    $tree = git -C $root rev-parse 'HEAD^{tree}'
    if ($remote.commit.tree.sha -ne $tree) { throw 'GitHub 标签与本地提交的文件树不一致' }
    $releases = Invoke-RestMethod "$repo/releases?per_page=100" -Headers $headers
    $release = $releases | Where-Object tag_name -CEQ $tag
    if ($release -and !$release.draft) { throw '该版本已发布，不能覆盖' }
    if (!$release) {
        $text = "$Notes`n`nWindows x64 可选 Setup.exe 安装版或 ZIP 免安装版，可在应用内选择存储目录。Android ARM64 使用 APK。三者均为隔离版。"
        $json = @{ tag_name=$tag; name="AINote $v"; draft=$true; body=$text } | ConvertTo-Json
        $release = Invoke-RestMethod "$repo/releases" -Method Post -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes($json)) -ContentType 'application/json'
    }
    if (!$release.draft -or $release.tag_name -cne $tag -or !$release.id) { throw '未找到唯一匹配的发布草稿' }
    $id = $release.id
    $existing = Invoke-RestMethod "$repo/releases/$id/assets?per_page=100" -Headers $headers
    foreach ($file in $files) {
        $name = Split-Path $file -Leaf
        $asset = $existing | Where-Object name -CEQ $name
        if ($asset) {
            if ($asset.digest -ne $hashes[$file]) { throw "草稿中同名文件不一致 $name" }
            continue
        }
        $url = "https://uploads.github.com/repos/chuang-code/AINote/releases/$id/assets?name=$name"
        Invoke-RestMethod $url -Method Post -InFile $file -ContentType 'application/octet-stream' -Headers $headers -TimeoutSec 1800 | Out-Null
    }
    Assert-ReleaseAssets $release
    Invoke-RestMethod "$repo/releases/$id" -Method Patch -Headers $headers -ContentType 'application/json' -Body '{"draft":false}' | Out-Null
    $headers.Remove('Authorization')
}
$public = Invoke-RestMethod "$repo/releases/tags/$tag" -Headers $headers
Assert-ReleaseAssets $public
foreach ($file in $files) {
    $url = "https://github.com/chuang-code/AINote/releases/download/$tag/$(Split-Path $file -Leaf)"
    $response = Invoke-WebRequest -Method Head -Uri $url
    if ($response.StatusCode -ne 200 -or [long]($response.Headers['Content-Length'][0]) -ne (Get-Item $file).Length) {
        throw "下载检查失败 $url"
    }
    Write-Output $url
}
