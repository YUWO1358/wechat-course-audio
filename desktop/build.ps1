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

Push-Location -LiteralPath $root
try {
    if (!$SkipUiBuild) {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'TypeScript build failed.' }
    }
    if (!(Test-Path -LiteralPath 'dist\courses.js' -PathType Leaf)) {
        throw 'Shared scripts not found. Run npm ci and build again without -SkipUiBuild.'
    }
    $options = @('build', $project, '--configuration', 'Release', '--nologo', '-p:RestoreLockedMode=true')
    if ($SideBySide) { $options += @('--output', $output) }
    if ($NoRestore) { $options += '--no-restore' }
    & dotnet @options
    if ($LASTEXITCODE -ne 0) { throw 'CourseDesk build failed.' }
} finally {
    Pop-Location
}

if (!$Package -and !$OfflineBundle) { return }
& node (Join-Path $PSScriptRoot 'release.mjs') --guide $output
if ($LASTEXITCODE -ne 0) { throw 'Offline guide build failed.' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Test-CourseDesk.ps1') -Destination $output -Force

# Only ship current build inputs. Never zip a working directory that could
# contain user data from a previous run, debug files or obsolete UI modules.
$files = @(
    'CourseDesk.exe', 'CourseDesk.exe.config', 'WeChatCourseAudio.exe',
    'Test-CourseDesk.ps1', '开始使用.html', 'AI-功能提示词.txt',
    'sherpa-onnx.dll', 'sherpa-onnx-c-api.dll', 'onnxruntime.dll', 'SpeechNotices.txt',
    'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.Wpf.dll',
    'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll',
    'runtimes\win-x64\native\WebView2Loader.dll',
    'LICENSE', 'README.md', 'Invoke-CourseDesk.ps1', 'WebView2-LICENSE.txt', 'WebView2-NOTICE.txt'
)
$ui = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'ui') -Recurse -File |
    Where-Object { $_.Extension -in '.html', '.js', '.css', '.svg' }
foreach ($item in $ui) { $files += $item.FullName.Substring($PSScriptRoot.Length + 1) }
foreach ($asset in @('index.html', 'style.css', 'app.js', 'audio.js', 'browser.js', 'player.js', 'queue.js', 'directory.js', 'history.js',
    'desk-control.js', 'mcp-setup.js', 'learning.js', 'study.js', 'study-library.js', 'workflow.js',
    'transcript-search.js', 'local-queue.js', 'local.css', 'prompts.js', 'prompt-view.js', 'setup-hub.js')) {
    if ($files -notcontains "ui\$asset") { throw "Missing desktop asset: $asset" }
}
foreach ($entry in $projectXml.Project.ItemGroup.Content) {
    if ($entry.Link -like 'ui\lib\*') {
        foreach ($path in $entry.Include.Split(';')) {
            $files += Join-Path 'ui\lib' ([IO.Path]::GetFileName($path))
        }
    }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$release = if ($PackageDirectory) { [IO.Path]::GetFullPath($PackageDirectory) } else { Join-Path $root 'release' }
[void][IO.Directory]::CreateDirectory($release)
$archive = Join-Path $release ("wechat-course-audio-desktop-v{0}-windows-x64.zip" -f $version)
$temp = Join-Path $release ("desktop-{0}.tmp" -f [guid]::NewGuid())
$expected = @{
    'sherpa-onnx.dll' = '07D1ECB38C5FD1FE066F6070D3436007B2704167B766D1231BF7F52F6999946B'
    'sherpa-onnx-c-api.dll' = 'ED3560D8ABD22766F97C873C00E51701FA92BE2A2B9A20646E21A8CDE681FB6A'
    'onnxruntime.dll' = '7F66F939A881BAF4F46A2216496798EDF4A1429878B646D12674AA62F27D8A25'
}
try {
    $inventory = foreach ($file in $files) {
        [ordered]@{ name = $file.Replace('\','/'); sha256 = (Get-FileHash -LiteralPath (Join-Path $output $file) -Algorithm SHA256).Hash }
    }
    [IO.File]::WriteAllText((Join-Path $output 'PackageFiles.json'), ($inventory | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    $files += 'PackageFiles.json'
    $zip = [IO.Compression.ZipFile]::Open($temp, 'Create', [System.Text.Encoding]::UTF8)
    try {
        foreach ($file in $files) {
            $source = Join-Path $output $file
            if ($expected.ContainsKey($file) -and (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $expected[$file]) {
                throw "Unexpected speech runtime: $file"
            }
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $source, $file.Replace('\', '/'))
        }
    } finally {
        $zip.Dispose()
    }
    [IO.File]::Copy($temp, $archive, $true)
    Write-Output $archive
} finally {
    [IO.File]::Delete($temp)
}

# An optional one-extraction distribution. Build from the same allowlist as
# the small package. Never include the release directory or a user profile.
if ($OfflineBundle) {
    $modelName = 'CourseDesk-Qwen3-ASR-0.6B-int8-v1.zip'
    $media = @($modelName, 'CourseDesk-入门实录.mp4', 'CourseDesk-入门实录.srt')
    $manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'speech-model.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $license = Get-Item -LiteralPath (Join-Path $PSScriptRoot 'SpeechNotices.txt')
    $manifest += [pscustomobject]@{Name=$license.Name;Size=$license.Length;Sha256=(Get-FileHash -LiteralPath $license.FullName).Hash}
    $model = [IO.Compression.ZipFile]::OpenRead((Join-Path $release $modelName))
    try {
        if ($model.Entries.Count -ne $manifest.Count) { throw 'Unexpected model archive members.' }
        foreach ($asset in $manifest) {
            $entry = $model.GetEntry($asset.Name)
            if ($null -eq $entry -or $entry.Length -ne $asset.Size) { throw "Model package mismatch: $($asset.Name)" }
            $stream = $entry.Open()
            try { $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
            finally { $stream.Dispose() }
            if ($hash -ne $asset.Sha256) { throw "Model checksum mismatch: $($asset.Name)" }
        }
    } finally { $model.Dispose() }

    $bundle = Join-Path $release ("CourseDesk-v{0}-windows-x64-offline.zip" -f $version)
    $guideTemp = Join-Path $output ("guide-{0}.tmp" -f [guid]::NewGuid())
    try {
        & node (Join-Path $PSScriptRoot 'release.mjs') --offline $release $guideTemp
        if ($LASTEXITCODE -ne 0) { throw 'Combined guide creation failed.' }
        $zip = [IO.Compression.ZipFile]::Open($temp,'Create',[Text.Encoding]::UTF8)
        try {
            $full = foreach ($file in ($files + $media)) {
                if ($file -eq 'PackageFiles.json') { continue }
                $name = $file.Replace('\','/')
                $level = [IO.Compression.CompressionLevel]::Optimal
                if ($media -contains $file) {
                    $source = Join-Path $release $file
                    $level = [IO.Compression.CompressionLevel]::NoCompression
                } elseif ($file -eq '开始使用.html') { $source = $guideTemp }
                else { $source = Join-Path $output $file }
                [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$source,$name,$level)
                [ordered]@{ name=$name; sha256=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash }
            }
            $index = $zip.CreateEntry('PackageFiles.json')
            $writer = [IO.StreamWriter]::new($index.Open(),[Text.UTF8Encoding]::new($false))
            try { $writer.Write(($full | ConvertTo-Json)) }
            finally { $writer.Dispose() }
        } finally { $zip.Dispose() }
        [IO.File]::Copy($temp, $bundle, $true)
        Write-Output $bundle
    } finally {
        [IO.File]::Delete($guideTemp)
        [IO.File]::Delete($temp)
    }
    & node (Join-Path $PSScriptRoot 'release.mjs') --portal $release
    if ($LASTEXITCODE -ne 0) { throw 'Download page creation failed.' }
}
