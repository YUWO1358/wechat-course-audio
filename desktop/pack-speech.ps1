[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ModelFolder,
    [string]$OutputFolder = (Join-Path (Split-Path -Parent $PSScriptRoot) 'release')
)
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\distribution.ps1')
$files = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'speech-model.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$source = (Get-Item -LiteralPath (Get-CourseDeskAbsolutePath $ModelFolder)).FullName
$archiveName = 'CourseDesk-Qwen3-ASR-0.6B-int8-v1.zip'
$entries = [ordered]@{}
$hashes = @{}
foreach ($item in $files) {
    if ($item.Name -notmatch '^(tokenizer/)?[\w.-]+$' -or $entries.Contains($item.Name) -or $item.Name -eq 'SpeechNotices.txt') {
        throw 'Unexpected manifest entry.'
    }
    Assert-CourseDeskMember $item.Name
    $file = Get-Item -LiteralPath (Join-Path $source $item.Name)
    if ($file.Length -ne $item.Size) { throw "Unexpected model file: $($item.Name)" }
    $entries[$item.Name] = $file.FullName
    $hashes[$item.Name] = $item.Sha256
}
$entries['SpeechNotices.txt'] = Join-Path $PSScriptRoot 'SpeechNotices.txt'
$target = Invoke-CourseDeskPublish -Destination $OutputFolder -Names @($archiveName) -NoClobber -Prepare {
    param($stage)
    New-CourseDeskZip -Path (Join-Path $stage $archiveName) -Members $entries -Expected $hashes -Compression Fastest
}
[pscustomobject]@{Hash=(Get-CourseDeskFileDigest $target);Path=$target} | Format-List Hash,Path
