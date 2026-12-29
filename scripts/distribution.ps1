# Shared by the Windows app, model ZIP and the legacy browser-extension kits.
# No user configuration, credentials or power/network settings are involved.
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Do not depend on the parent terminal's PSModulePath or Get-FileHash.
function Get-CourseDeskStreamDigest([IO.Stream] $Stream) {
    $digest = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($digest.ComputeHash($Stream)).Replace('-','') }
    finally { $digest.Dispose() }
}
function Get-CourseDeskFileDigest([string] $Path) {
    $source = [IO.File]::OpenRead($Path)
    try { return Get-CourseDeskStreamDigest $source }
    finally { $source.Dispose() }
}
. (Join-Path $PSScriptRoot 'FileSet.ps1')

# Each key is a slash-separated archive path. Inputs are never enumerated by
# wildcard. Hash and compress from the same shared-read handle, then verify
# every member from the finished ZIP, including the optional desktop catalog.
function New-CourseDeskZip {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string] $Path,
        [Parameter(Mandatory=$true)][Collections.IDictionary] $Members,
        [Collections.IDictionary] $Expected = @{},
        [string[]] $Uncompressed = @(),
        [switch] $Inventory,
        [string] $CatalogCopy,
        [IO.Compression.CompressionLevel] $Compression = 'Optimal'
    )
    if (!$Members.Count -or ($Members.Keys | Sort-Object -Unique).Count -ne $Members.Count) {
        throw 'Empty or duplicate member list.'
    }
    foreach ($key in $Expected.Keys) {
        if (!$Members.Contains($key)) { throw "Expected member missing: $key" }
    }
    $zip = [IO.Compression.ZipFile]::Open($Path,'Create',[Text.Encoding]::UTF8)
    try {
        $rows = foreach ($key in $Members.Keys) {
            Assert-CourseDeskMember $key
            if ($Inventory -and $key -eq 'PackageFiles.json') { throw 'Reserved inventory name.' }
            $file = $Members[$key]
            Assert-CourseDeskAsset $file
            $level = if ($Uncompressed -contains $key) { [IO.Compression.CompressionLevel]::NoCompression } else { $Compression }
            $stream = [IO.File]::OpenRead($file)
            try {
                $hash = Get-CourseDeskStreamDigest $stream
                if ($Expected.Contains($key) -and $hash -ne $Expected[$key]) { throw "Unexpected file contents: $key" }
                $stream.Position = 0
                $entry = $zip.CreateEntry($key,$level)
                $outStream = $entry.Open()
                try { $stream.CopyTo($outStream) } finally { $outStream.Dispose() }
                [ordered]@{ name=$key; sha256=$hash }
            } finally { $stream.Dispose() }
        }
        if ($Inventory) {
            $json = ConvertTo-Json -InputObject @($rows) -Depth 4
            $writer = [IO.StreamWriter]::new($zip.CreateEntry('PackageFiles.json').Open(),[Text.UTF8Encoding]::new($false))
            try { $writer.Write($json) } finally { $writer.Dispose() }
        }
    } finally { $zip.Dispose() }

    $check = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $count = $Members.Count
        if ($Inventory) { $count++ }
        if ($check.Entries.Count -ne $count) { throw 'Unexpected archive member count.' }
        foreach ($row in $rows) {
            $stream = $check.GetEntry($row.name).Open()
            try { $actual = Get-CourseDeskStreamDigest $stream } finally { $stream.Dispose() }
            if ($actual -ne $row.sha256) { throw "ZIP check failed: $($row.name)" }
        }
        if ($Inventory) {
            $reader = [IO.StreamReader]::new($check.GetEntry('PackageFiles.json').Open())
            try { if ($reader.ReadToEnd() -cne $json) { throw 'ZIP inventory mismatch.' } }
            finally { $reader.Dispose() }
            if ($CatalogCopy) { [IO.File]::WriteAllText($CatalogCopy,$json,[Text.UTF8Encoding]::new($false)) }
        }
    } finally { $check.Dispose() }
}
