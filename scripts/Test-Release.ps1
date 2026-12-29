# Read-only verification of a complete desktop release. No extraction, child
# processes, user profile, model inference, browser or network access.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string] $PackageDirectory,
    # During staging the three reviewed inputs are still on the source volume.
    [string] $MediaDirectory
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'distribution.ps1')
$desktop = Join-Path (Split-Path -Parent $PSScriptRoot) 'desktop'
$folder = (Get-Item -LiteralPath (Get-CourseDeskAbsolutePath $PackageDirectory)).FullName
$mediaHome = if ($MediaDirectory) { (Get-Item -LiteralPath (Get-CourseDeskAbsolutePath $MediaDirectory)).FullName } else { $folder }
$version = ([xml][IO.File]::ReadAllText((Join-Path $desktop 'CourseDesk.csproj'))).Project.PropertyGroup.Version
if ($version -notmatch '^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$') { throw 'Invalid version.' }
$layout = [IO.File]::ReadAllText((Join-Path $desktop 'package-layout.json')) | ConvertFrom-Json
$common = @($layout.startup) + @($layout.extras)
$media = @($layout.offline)
$pins = [IO.File]::ReadAllText((Join-Path $desktop 'runtime-digests.json')) | ConvertFrom-Json
$kits = [ordered]@{
    desktop = "wechat-course-audio-desktop-v$version-windows-x64.zip"
    guided = "CourseDesk-v$version-windows-x64-guided.zip"
    offline = "CourseDesk-v$version-windows-x64-offline.zip"
}
$portal = '下载与使用.html'
$guide = '开始使用.html'
$prompt = 'AI-功能提示词.txt'
$list = 'SHA256SUMS.txt'
$names = @($kits.Values) + @($portal,$prompt) + $media
$known = @{}
$checksum = Join-Path $folder $list
Assert-CourseDeskAsset $checksum
if (([IO.FileInfo]::new($checksum)).Length -gt 8192) { throw 'Unexpected release checksum size.' }
foreach ($line in [IO.File]::ReadAllLines($checksum)) {
    if ($line -cnotmatch '^([0-9A-Fa-f]{64})  (.+)$') { throw 'Invalid release checksum row.' }
    $hash = $Matches[1]
    $name = $Matches[2]
    if ($names -cnotcontains $name -or $known.ContainsKey($name)) { throw 'Unknown or repeated release file.' }
    $base = if ($media -ccontains $name) { $mediaHome } else { $folder }
    $file = Join-Path $base $name
    Assert-CourseDeskAsset $file
    if ((Get-CourseDeskFileDigest $file) -ne $hash) { throw "Release checksum failed: $name" }
    $known[$name] = $hash
}
if ($known.Count -ne $names.Count) { throw 'Incomplete release checksum list.' }

function Read-CourseDeskTextMember($Entry, [int] $Limit) {
    if (!$Entry -or $Entry.Length -le 0 -or $Entry.Length -gt $Limit) { throw 'Missing or oversized release metadata.' }
    $reader = [IO.StreamReader]::new($Entry.Open(),[Text.UTF8Encoding]::new($false,$true))
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}

function Test-CourseDeskGuide([string] $Html,[string] $Edition,[string[]] $Members) {
    if (!$Html.Contains(('name="coursedesk-edition" content="{0}"' -f $Edition)) -or !$Html.Contains("v$version")) {
        throw "Missing version or edition in $Edition guide."
    }
    $links = @()
    foreach ($match in [regex]::Matches($Html,'(?i)\b(?:href|src)="([^"]+)"')) {
        $url = $match.Groups[1].Value
        if ($url.StartsWith('https://')) { continue }
        if ($url.StartsWith('#')) {
            if (!$Html.Contains(('id="{0}"' -f $url.Substring(1)))) { throw "Unresolved section in $Edition." }
        } elseif ($Members -cnotcontains $url) { throw "Unresolved local file in $Edition." }
        else { $links += $url }
    }
    $required = @($prompt)
    if ($Edition -eq 'portal') { $required += @($kits.Values) + @($list) + $media }
    elseif ($Edition -ne 'desktop') { $required += $media[1..2] }
    foreach ($item in $required) {
        if ($links -cnotcontains $item) { throw "Missing download link: $item" }
    }
    if ($Html -match '(?i)[a-z]:[\\/]+(?:users|documents and settings)[\\/]') {
        throw "Personal profile path in $Edition guide."
    }
}

Test-CourseDeskGuide ([IO.File]::ReadAllText((Join-Path $folder $portal))) 'portal' ($names+@($list))
$reference = @{}
foreach ($edition in $kits.Keys) {
    $required = @($common)
    if ($edition -eq 'offline') { $required += $media }
    if ($edition -eq 'guided') { $required += $media[1..2] }
    $archive = [IO.Compression.ZipFile]::OpenRead((Join-Path $folder $kits[$edition]))
    try {
        $actual = @($archive.Entries | ForEach-Object { $_.FullName })
        if ($actual.Length -ne $required.Count + 1 -or $actual -cnotcontains 'PackageFiles.json' -or
            @($actual | Sort-Object -Unique).Count -ne $actual.Count) { throw "Invalid $edition archive structure." }
        $json = Read-CourseDeskTextMember $archive.GetEntry('PackageFiles.json') 262144
        $checked = @{}
        # Windows PowerShell 5 emits a single Object[] for a JSON array.
        $rows = $json | ConvertFrom-Json
        foreach ($row in $rows) {
            $name = $row.name
            if ($name -isnot [string] -or $required -cnotcontains $name -or $checked.ContainsKey($name) -or
                $row.sha256 -isnot [string] -or $row.sha256 -notmatch '^[a-f0-9]{64}\z') { throw "Unexpected $edition package entry." }
            $entry = $archive.GetEntry($name)
            if (!$entry -or $entry.Length -le 0) { throw "Missing $edition package entry: $name" }
            $stream = $entry.Open()
            try { $digest = Get-CourseDeskStreamDigest $stream } finally { $stream.Dispose() }
            if ($digest -ne $row.sha256) { throw "Internal checksum failed: $name" }
            if ($known.ContainsKey($name) -and $known[$name] -ne $digest) { throw "Standalone file differs: $name" }
            if ($pins.PSObject.Properties[$name] -and $pins.$name -ne $digest) { throw "Runtime version differs: $name" }
            if ($name -ceq $guide) {
                Test-CourseDeskGuide (Read-CourseDeskTextMember $entry 1048576) $edition $required
            } elseif ($common -ccontains $name) {
                if ($edition -eq 'desktop') { $reference[$name] = $digest }
                elseif ($reference[$name] -ne $digest) { throw "Inconsistent release versions: $name" }
            }
            $checked[$name] = $digest
        }
        if ($checked.Count -ne $required.Length) { throw "Incomplete $edition package inventory." }
        Write-Output ("PASS {0} - {1} verified members" -f $edition,$checked.Count)
    } finally { $archive.Dispose() }
}
Write-Output ("PASS v{0} - {1} public hashes, three matching kits and four local guides" -f $version,$known.Count)
