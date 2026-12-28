[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ModelFolder,
    [string]$OutputFolder = (Join-Path (Split-Path -Parent $PSScriptRoot) 'release')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$files = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'speech-model.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$source = (Get-Item -LiteralPath $ModelFolder).FullName
[void][IO.Directory]::CreateDirectory($OutputFolder)
$target = Join-Path $OutputFolder 'CourseDesk-Qwen3-ASR-0.6B-int8-v1.zip'
if (Test-Path -LiteralPath $target) { throw 'Output already exists. Pick a new folder.' }
$temp = Join-Path $OutputFolder ([Guid]::NewGuid().ToString('N') + '.tmp')
try {
    $zip = [IO.Compression.ZipFile]::Open($temp,'Create')
    try {
        foreach ($item in $files) {
            if ($item.Name -notmatch '^(tokenizer/)?[\w.-]+$') { throw 'Unexpected manifest entry.' }
            $file = Get-Item -LiteralPath (Join-Path $source $item.Name)
            if ($file.Length -ne $item.Size -or (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne $item.Sha256) {
                throw "Unexpected model file: $($item.Name)"
            }
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$file.FullName,$item.Name,[IO.Compression.CompressionLevel]::Fastest)
        }
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $PSScriptRoot 'SpeechNotices.txt'),'SpeechNotices.txt')
    } finally { $zip.Dispose() }
    [IO.File]::Move($temp, $target)
    Get-FileHash -LiteralPath $target -Algorithm SHA256 | Format-List Hash,Path
} finally {
    if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
}
