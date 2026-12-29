[CmdletBinding()]
param(
    [switch] $Package,
    [switch] $OfflineBundle,
    [switch] $SkipUiBuild,
    [switch] $SideBySide,
    [switch] $NoRestore,
    [string] $PackageDirectory
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $PSScriptRoot 'CourseDesk.csproj'
$projectXml = [xml](Get-Content -LiteralPath $project -Encoding UTF8 -Raw)
$version = $projectXml.Project.PropertyGroup.Version
$output = Join-Path $PSScriptRoot 'bin\Release\net48'
if ($SideBySide) {
    if ($version -notmatch '^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$') { throw 'Invalid desktop version.' }
    $output = Join-Path $PSScriptRoot "bin\v$version"
}

if ($Package -or $OfflineBundle) {
    . (Join-Path $root 'scripts\distribution.ps1')
    $release = if ($PackageDirectory) {
        Get-CourseDeskAbsolutePath $PackageDirectory
    } else { Join-Path $root 'release' }
    [void][IO.Directory]::CreateDirectory($release)
    $archiveName = "wechat-course-audio-desktop-v$version-windows-x64.zip"
    $bundleName = "CourseDesk-v$version-windows-x64-offline.zip"
    $guidedName = "CourseDesk-v$version-windows-x64-guided.zip"
    # Avoid invalidating all the public checksums by replacing just one ZIP.
    if (!$OfflineBundle -and
        ([IO.File]::Exists((Join-Path $release $bundleName)) -or [IO.File]::Exists((Join-Path $release $guidedName)))) {
        throw 'This directory contains a multi-edition release. Use -OfflineBundle to update it or select another -PackageDirectory.'
    }
}

Push-Location -LiteralPath $root
try {
    if (!$SkipUiBuild) {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'TypeScript build failed.' }
    }
    if (![IO.File]::Exists((Join-Path $root 'dist\courses.js'))) {
        throw 'Shared scripts not found. Run npm ci and build again without -SkipUiBuild.'
    }
    $options = @('build', $project, '--configuration', 'Release', '--nologo', '-p:RestoreLockedMode=true')
    if ($SideBySide) {
        # Keep OutDir relative. MSBuild places it inside single-quoted item
        # transforms and cannot otherwise handle a checkout such as O'Brien.
        $options += @("-p:OutputPath=bin\v$version",'-p:AppendTargetFrameworkToOutputPath=false')
    }
    # A release must not inherit timestamp-skewed artifacts from another build.
    if ($Package -or $OfflineBundle) { $options += '--no-incremental' }
    if ($NoRestore) { $options += '--no-restore' }
    & dotnet @options
    if ($LASTEXITCODE -ne 0) { throw 'CourseDesk build failed.' }
} finally {
    Pop-Location
}

if (!$Package -and !$OfflineBundle) { return }
& node (Join-Path $PSScriptRoot 'release.mjs') --guide $output
if ($LASTEXITCODE -ne 0) { throw 'Offline guide build failed.' }
# Use the same explicit list for packing and for both independent diagnostics.
# Include neither a developer's extra UI files nor a previous build's outputs.
$layoutPath = Join-Path $PSScriptRoot 'package-layout.json'
$layout = Get-Content -LiteralPath $layoutPath -Raw -Encoding UTF8 | ConvertFrom-Json
$files = @($layout.startup) + @($layout.extras)
$all = @($files) + @($layout.offline)
if (($all | Sort-Object -Unique).Count -ne $all.Count) { throw 'Duplicate package member.' }
foreach ($name in $all) {
    if ($name -notmatch '^[\p{L}0-9 ./_-]+$' -or $name -match '(^/|//|\.\.| /|\./|[. ]$)') {
        throw 'Invalid package member.'
    }
}
$files = @($files | ForEach-Object { $_.Replace('/','\') })
$script = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Test-CourseDesk.ps1'))
$marker = '__PACKED_LAYOUT__'
if (!$script.Contains($marker)) { throw 'Package check template is missing.' }
$embedded = [Convert]::ToBase64String([IO.File]::ReadAllBytes($layoutPath))
[IO.File]::WriteAllText((Join-Path $output 'Test-CourseDesk.ps1'),$script.Replace($marker,$embedded),[Text.UTF8Encoding]::new($true))
$cmdFile = Join-Path $output '检查运行环境.cmd'
[IO.File]::WriteAllText($cmdFile,([IO.File]::ReadAllText((Join-Path $PSScriptRoot '检查运行环境.cmd')) -replace '\r?\n',[Environment]::NewLine),[Text.Encoding]::ASCII)

$media = @($layout.offline)
# Reviewed demonstration assets only. Update these pins intentionally when
# replacing the public tutorial. A similarly named recording is not a fallback.
$reviewed = @{
    'CourseDesk-入门实录.mp4' = 'AC6D7E1BE5F409E9361062E9DC0533902BA58965D25404CADF431C6039F50718'
    'CourseDesk-入门实录.srt' = '4292D8E290AAC5EB51A87C438AFDF96D681170F5F9D85BBB9D2D2D091ACD0C1F'
}
$runtimePins = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'runtime-digests.json') -Encoding UTF8 -Raw | ConvertFrom-Json
$expected = @{}
foreach ($member in $files) {
    $name = $member.Replace('\','/')
    if ($name -notmatch '(?:\.dll$|^WebView2-(?:LICENSE|NOTICE)\.txt$)') { continue }
    if ($runtimePins.$name -notmatch '^[0-9a-f]{64}$') { throw "Missing runtime checksum: $name" }
    $expected[$name] = $runtimePins.$name
}

# Treat the build output as a cache. A file with a newer timestamp still has
# to agree with its checked-in source, fresh compiler output or pinned binary.
$helperOutput = Join-Path $PSScriptRoot 'obj\Release\net48'
$intermediate = if ($SideBySide) { Join-Path $PSScriptRoot 'obj\Release' } else { $helperOutput }
foreach ($file in $files) {
    $name = $file.Replace('\','/')
    $original = if ($name.StartsWith('ui/lib/')) { Join-Path $root ('dist\' + $name.Substring(7)) }
        elseif ($name.StartsWith('ui/') -or $name -in @('README.md','Invoke-CourseDesk.ps1','SpeechNotices.txt')) {
            Join-Path $PSScriptRoot $name
        } elseif ($name -eq 'LICENSE') { Join-Path $root $name }
        elseif ($name -eq 'WeChatCourseAudio.exe') { Join-Path $helperOutput $name }
        elseif ($name -eq 'CourseDesk.exe') { Join-Path $intermediate $name }
        elseif ($name -eq 'CourseDesk.exe.config') { Join-Path $intermediate 'CourseDesk.exe.withSupportedRuntime.config' }
    if ($original) { $expected[$name] = Get-CourseDeskFileDigest $original }
}
if ([Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $output 'CourseDesk.exe')).ProductVersion -cne $version) {
    throw 'Desktop version mismatch. Rebuild the selected project.'
}

function Test-CourseDeskModelPackage {
    foreach ($assetName in $media) { Assert-CourseDeskAsset (Join-Path $release $assetName) }
    if ($media.Count -ne 3) { throw 'Invalid media layout.' }
    foreach ($assetName in $media[1..2]) {
        if ((Get-CourseDeskFileDigest (Join-Path $release $assetName)) -ne $reviewed[$assetName]) {
            throw "Unreviewed tutorial asset: $assetName"
        }
    }
    $manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'speech-model.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $license = Get-Item -LiteralPath (Join-Path $PSScriptRoot 'SpeechNotices.txt')
    $manifest += [pscustomobject]@{Name=$license.Name;Size=$license.Length;Sha256=(Get-CourseDeskFileDigest $license.FullName)}
    $model = [IO.Compression.ZipFile]::OpenRead((Join-Path $release $media[0]))
    try {
        if ($model.Entries.Count -ne $manifest.Count) { throw 'Unexpected model archive members.' }
        foreach ($asset in $manifest) {
            $entry = $model.GetEntry($asset.Name)
            if ($null -eq $entry -or $entry.Length -ne $asset.Size) { throw "Model package mismatch: $($asset.Name)" }
            $stream = $entry.Open()
            try { $hash = Get-CourseDeskStreamDigest $stream }
            finally { $stream.Dispose() }
            if ($hash -ne $asset.Sha256) { throw "Model checksum mismatch: $($asset.Name)" }
        }
    } finally { $model.Dispose() }
}

function New-CourseDeskArchive([string] $Target, [string] $Guide, [string[]] $Include = @()) {
    $entries = [ordered]@{}
    foreach ($file in $files) { $entries[$file.Replace('\','/')] = Join-Path $output $file }
    $catalog = $null
    $verify = $expected.Clone()
    if ($Guide) {
        $entries['开始使用.html'] = $Guide
        foreach ($assetName in $Include) {
            $entries[$assetName] = Join-Path $release $assetName
            if ($reviewed.ContainsKey($assetName)) { $verify[$assetName] = $reviewed[$assetName] }
        }
    } else { $catalog = Join-Path $output 'PackageFiles.json' }
    New-CourseDeskZip -Path $Target -Members $entries -Expected $verify -Uncompressed $media -Inventory -CatalogCopy $catalog
}

$targets = @($archiveName)
if ($OfflineBundle) { $targets += @($bundleName,$guidedName,'AI-功能提示词.txt','下载与使用.html','SHA256SUMS.txt') }
$generator = Join-Path $PSScriptRoot 'release.mjs'
Invoke-CourseDeskPublish -Destination $release -Names $targets -Prepare {
    param($stage)
    if ($OfflineBundle) { Test-CourseDeskModelPackage }
    New-CourseDeskArchive (Join-Path $stage $archiveName) ''
    if ($OfflineBundle) {
        $guideTemp = Join-Path $stage 'offline-guide.tmp'
        try {
            & node $generator --offline $release $guideTemp | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Combined guide creation failed.' }
            New-CourseDeskArchive (Join-Path $stage $bundleName) $guideTemp $media
            & node $generator --guided $release $guideTemp | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Tutorial guide creation failed.' }
            New-CourseDeskArchive (Join-Path $stage $guidedName) $guideTemp $media[1..2]
            & node $generator --portal $stage $release | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Download page creation failed.' }
            # A complete candidate has to agree across all three installer
            # variants and the portal before any published file is replaced.
            & (Join-Path $root 'scripts\Test-Release.ps1') -PackageDirectory $stage -MediaDirectory $release
        } finally { [IO.File]::Delete($guideTemp) }
    }
}
