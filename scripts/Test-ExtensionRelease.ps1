# Verify a copied extension release without extracting or running its contents.
# Use the source tree for the matching version, with no pre-existing dist required.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string] $PackageDirectory,
    [switch] $SourceOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'distribution.ps1')
$root = Split-Path -Parent $PSScriptRoot
$folder = (Get-Item -LiteralPath (Get-CourseDeskAbsolutePath $PackageDirectory)).FullName
$version = ([IO.File]::ReadAllText((Join-Path $root 'package.json')) | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { throw 'Invalid extension version.' }
$plain = "wechat-course-audio-v$version.zip"
$full = "wechat-course-audio-v$version-windows.zip"
$list = Join-Path $folder "wechat-course-audio-v$version-SHA256SUMS.txt"
Assert-CourseDeskAsset $list
if ([IO.FileInfo]::new($list).Length -gt 1024) { throw 'Oversized extension checksum list.' }
$rows = [IO.File]::ReadAllLines($list)
if ($rows.Count -ne 2) { throw 'Two extension checksums required.' }
foreach ($name in @($plain,$full)) {
    $file = Join-Path $folder $name
    Assert-CourseDeskAsset $file
    $expected = (Get-CourseDeskFileDigest $file).ToLowerInvariant() + '  ' + $name
    if ($rows -cnotcontains $expected) { throw "Extension checksum mismatch: $name" }
}

$layout = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'extension-layout.json')) | ConvertFrom-Json
$shared = @($layout.scripts) + @($layout.public) + @('LICENSE')
$windows = @($shared | ForEach-Object { 'dist/' + $_ }) + @($layout.native | ForEach-Object { 'native/' + $_ }) +
    @('scripts/FileSet.ps1','LICENSE','docs/guide-v0.3.7.jpg','README.md','开始使用与 AI 安装.txt')
$helper = 'native/WeChatCourseAudio.exe'
if (!$SourceOnly) { $windows += $helper }

function Read-CourseDeskExtensionText($Zip, [string] $Member) {
    $entry = $Zip.GetEntry($Member)
    if (!$entry -or $entry.Length -gt 1048576) { throw "Invalid extension metadata: $Member" }
    $reader = [IO.StreamReader]::new($entry.Open(),[Text.UTF8Encoding]::new($false,$true))
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}
function Get-CourseDeskExtensionDigests($Zip, [string[]] $Names) {
    if ($Zip.Entries.Count -ne $Names.Length) { throw 'Wrong number of extension ZIP entries.' }
    $digests = @{}
    foreach ($entry in $Zip.Entries) {
        $key = $entry.FullName
        if ($Names -cnotcontains $key -or $digests.ContainsKey($key) -or $entry.Length -le 0 -or $entry.Length -gt 16777216) {
            throw 'Unexpected, duplicate, empty or oversized extension ZIP entry.'
        }
        $stream = $entry.Open()
        try { $digests[$key] = Get-CourseDeskStreamDigest $stream } finally { $stream.Dispose() }
    }
    return $digests
}
$archive = [IO.Compression.ZipFile]::OpenRead((Join-Path $folder $plain))
try {
    $reference = Get-CourseDeskExtensionDigests $archive $shared
    $manifest = Read-CourseDeskExtensionText $archive 'manifest.json' | ConvertFrom-Json
    if ($manifest.version -cne $version -or $manifest.manifest_version -ne 3) { throw 'Wrong extension manifest version.' }
} finally { $archive.Dispose() }

$archive = [IO.Compression.ZipFile]::OpenRead((Join-Path $folder $full))
try {
    $digests = Get-CourseDeskExtensionDigests $archive $windows
    foreach ($name in $shared) {
        if ($digests["dist/$name"] -cne $reference[$name]) { throw "Extension packages disagree: $name" }
    }
    if ($digests['LICENSE'] -cne $reference['LICENSE']) { throw 'Inconsistent extension license.' }
    $installer = Read-CourseDeskExtensionText $archive 'native/install.ps1'
    $stamp = if ($SourceOnly) { '__COURSEDESK_BROWSER_SHA256__' } else { $digests[$helper] }
    $pattern = '(?m)^\$packageDigest = ''([^'']+)''\r?$'
    $stamps = [regex]::Matches($installer,$pattern)
    if ($stamps.Count -ne 1 -or $stamps[0].Groups[1].Value -cne $stamp) { throw 'Browser helper digest mismatch.' }
    $quick = Read-CourseDeskExtensionText $archive '开始使用与 AI 安装.txt'
    $guide = Read-CourseDeskExtensionText $archive 'README.md'
    $title = "浏览器扩展 v$version"
    if (!$quick.Contains($title) -or !$guide.Contains($title) -or !$quick.Contains('install.ps1 -CheckOnly') -or
        ($quick.Contains('内含已编译的录音助手') -eq [bool]$SourceOnly)) { throw 'Wrong extension instructions.' }
} finally { $archive.Dispose() }
Write-Output "PASS extension v$version - two ZIPs, $($shared.Count) shared files, $($windows.Count) Windows files, installer and prompt"
