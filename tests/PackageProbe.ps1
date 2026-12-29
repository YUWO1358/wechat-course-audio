# Run after a Release build. Uses only the three named media files, never a
# user profile. Do not run concurrently with another CourseDesk build.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string] $AssetDirectory,
    [ValidateSet('powershell.exe','pwsh.exe')][string] $Engine = 'powershell.exe'
)
$ErrorActionPreference = 'Stop'
$desktop = Join-Path (Split-Path -Parent $PSScriptRoot) 'desktop'
$version = ([xml][IO.File]::ReadAllText((Join-Path $desktop 'CourseDesk.csproj'))).Project.PropertyGroup.Version
$media = ([IO.File]::ReadAllText((Join-Path $desktop 'package-layout.json')) | ConvertFrom-Json).offline
$source = (Get-Item -LiteralPath $AssetDirectory).FullName
$testRoot = Join-Path $PSScriptRoot '.run'
$path = Join-Path $testRoot ("发布 [测试] #30% & O'Brien-" + [guid]::NewGuid().ToString('N'))
$targets = @("wechat-course-audio-desktop-v$version-windows-x64.zip","CourseDesk-v$version-windows-x64-offline.zip",
    "CourseDesk-v$version-windows-x64-guided.zip",'AI-功能提示词.txt','下载与使用.html','SHA256SUMS.txt')
$build = Join-Path $desktop 'build.ps1'
$old = 'previous published asset'
$extra = 'private-marker.txt'
$readOnly = Join-Path $path $targets[1]
$locked = Join-Path $path $targets[3]
$mediaZip = Join-Path $path $media[0]
$utf8 = [Text.UTF8Encoding]::new($false)
function Invoke-CourseDeskTestBuild([bool] $ShouldFail) {
    $ErrorActionPreference = 'Continue'
    $lines = & $Engine -NoProfile -NonInteractive -File $build -SideBySide -SkipUiBuild -NoRestore -OfflineBundle -PackageDirectory $path 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if (($code -ne 0) -ne $ShouldFail) { throw "Unexpected build result $code. $($lines -join [Environment]::NewLine)" }
    if ($ShouldFail) {
        foreach ($name in $targets) {
            $file = [IO.FileInfo]::new((Join-Path $path $name))
            if (!$file.Exists -or $file.Length -ne $old.Length -or [IO.File]::ReadAllText($file.FullName) -cne $old) {
                throw "Previous package changed on failure: $name"
            }
        }
    }
    if ([IO.Directory]::GetDirectories($path,'.course-build-*').Length -ne 0) { throw 'Staging folder leaked.' }
}
function Get-ProbeDigest([string]$File) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($File)
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose();$sha.Dispose() }
}
[void][IO.Directory]::CreateDirectory($path)
try {
    foreach ($name in ($targets + $extra)) { [IO.File]::WriteAllText((Join-Path $path $name),$old,$utf8) }
    foreach ($name in $media[1..2]) { [IO.File]::Copy((Join-Path $source $name),(Join-Path $path $name)) }
    [IO.File]::WriteAllText($mediaZip,'broken',$utf8)
    Invoke-CourseDeskTestBuild $true
    Write-Output 'PASS broken model leaves existing release intact'
    [IO.File]::Copy((Join-Path $source $media[0]),$mediaZip,$true)
    foreach ($name in $media[1..2]) {
        $fixture = Join-Path $path $name
        [IO.File]::AppendAllText($fixture,'private test',$utf8)
        try { Invoke-CourseDeskTestBuild $true }
        finally { [IO.File]::Copy((Join-Path $source $name),$fixture,$true) }
    }
    Write-Output 'PASS unreviewed video and captions cannot enter release'
    [IO.File]::SetAttributes($readOnly,[IO.FileAttributes]::ReadOnly)
    try { Invoke-CourseDeskTestBuild $true }
    finally { [IO.File]::SetAttributes($readOnly,[IO.FileAttributes]::Normal) }
    Write-Output 'PASS read-only output leaves existing release intact'
    $lock = [IO.File]::OpenRead($locked)
    try { Invoke-CourseDeskTestBuild $true } finally { $lock.Dispose() }
    Write-Output 'PASS late sharing violation restores replaced ZIPs'
    Invoke-CourseDeskTestBuild $false
    $remaining = @($targets[0..4]) + $media
    foreach ($line in [IO.File]::ReadAllLines((Join-Path $path 'SHA256SUMS.txt'))) {
        if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { throw 'Invalid checksum row.' }
        $name = $Matches[2]
        $digest = $Matches[1]
        if ($remaining -cnotcontains $name -or (Get-ProbeDigest (Join-Path $path $name)) -ne $digest) {
            throw "Unexpected or changed artifact: $name"
        }
        $remaining = @($remaining | Where-Object {$_ -cne $name})
    }
    if ($remaining.Count -or [IO.File]::ReadAllText((Join-Path $path $extra)) -cne $old) { throw 'Unexpected release contents.' }
    Write-Output 'PASS rebuilt release, eight SHA-256 checks, extra private file unchanged'
    $beforePartial = Get-ProbeDigest (Join-Path $path $targets[0])
    $ErrorActionPreference = 'Continue'
    $warning = & $Engine -NoProfile -NonInteractive -File $build -SideBySide -SkipUiBuild -NoRestore -Package -PackageDirectory $path 2>&1
    $partialCode = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($partialCode -eq 0 -or ($warning -join ' ') -notmatch 'multi-edition' -or
        (Get-ProbeDigest (Join-Path $path $targets[0])) -ne $beforePartial) {
        throw 'Partial overwrite was not blocked.'
    }
    Write-Output 'PASS single-package rebuild cannot invalidate a multi-edition release'
    # A freshly hashed but stale page must fail the cross-file check, too.
    $doc = Join-Path $path '下载与使用.html'
    $sum = Join-Path $path 'SHA256SUMS.txt'
    $before = Get-ProbeDigest $doc
    $body = [IO.File]::ReadAllText($doc)
    [IO.File]::WriteAllText($doc,$body.Replace($targets[2],'stale-guided.zip'),$utf8)
    $after = Get-ProbeDigest $doc
    if ($before -eq $after) { throw 'Guide fixture link was missing.' }
    $list = [IO.File]::ReadAllText($sum).Replace($before.ToLowerInvariant(),$after.ToLowerInvariant())
    [IO.File]::WriteAllText($sum,$list,$utf8)
    $verify = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\Test-Release.ps1'
    $rejected = $false
    try { & $verify -PackageDirectory $path | Out-Null }
    catch { $rejected = $_.Exception.Message -like '*Unresolved local file*' }
    if (!$rejected) { throw 'A stale download link was not detected.' }
    Write-Output 'PASS rehashed stale portal link still rejected'
} finally {
    # Only remove the exact files created inside this test's unique folder.
    foreach ($name in ($targets + $media + $extra)) { [IO.File]::Delete((Join-Path $path $name)) }
    if (![IO.Directory]::GetFileSystemEntries($path).Length) { [IO.Directory]::Delete($path,$false) }
}
