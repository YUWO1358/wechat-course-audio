# Run from a trusted, unpacked distribution only. No process launches, network
# traffic, elevated access, account data, profile edits or files written.
[CmdletBinding()]
param([switch]$Json)
$ErrorActionPreference = 'Stop'
$base = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'
$files = Join-Path $base 'PackageFiles.json'
$invalid = @()
$count = 0
if (Test-Path -LiteralPath $files -PathType Leaf) {
    $list = Get-Content -LiteralPath $files -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($record in $list) {
        $name = [string]$record.name
        if ($name -notmatch '^[\p{L}0-9 ./_-]+$' -or $name -match '(^/|//|\.\.| /|\./)' -or
            $record.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid package inventory.' }
        $path = [IO.Path]::GetFullPath((Join-Path $base $name))
        if (!$path.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid package path.' }
        $count++
        try {
            $file = Get-Item -LiteralPath $path
            while ($null -ne $file -and $file.FullName.Length -ge $base.Length) {
                if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked file.' }
                if ($file.PSIsContainer) { $file = $file.Parent } else { $file = $file.Directory }
            }
            if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $record.sha256) { $invalid += $name }
        } catch { $invalid += $name }
    }
}
function Get-CourseDeskRuntimeValue([string]$Path, [string]$Field) {
    try { return (Get-ItemProperty -LiteralPath $Path -Name $Field -ErrorAction Stop).$Field } catch { return $null }
}
$edge = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$versions = foreach ($branch in @('HKLM:\SOFTWARE\WOW6432Node','HKCU:\Software','HKLM:\SOFTWARE')) {
    $v = Get-CourseDeskRuntimeValue "$branch\$edge" 'pv'
    if ($v -and $v -ne '0.0.0.0') { $v }
}
$framework = Get-CourseDeskRuntimeValue 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' 'Release'
$runtime = Get-CourseDeskRuntimeValue 'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64' 'Installed'
$result = [pscustomobject][ordered]@{
    Windows64 = [Environment]::Is64BitOperatingSystem
    Running64 = [Environment]::Is64BitProcess
    Framework48OrLater = [int]$framework -ge 528040
    WebView2Detected = [bool]$versions
    VisualCppX64Registered = $runtime -eq 1
    FilesChecked = $count
    FilesMatch = $count -gt 0 -and $invalid.Count -eq 0
    MissingOrChanged = $invalid
}
if ($Json) { $result | ConvertTo-Json -Depth 3 } else { $result }
