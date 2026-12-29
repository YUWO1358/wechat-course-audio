# Run from a trusted, unpacked distribution only. No processes, network,
# elevated access, profile edits, account data or files written.
[CmdletBinding()]
param([switch]$Json)
$ErrorActionPreference = 'Stop'
$base = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'

# Refuse links before hashing a file or reading the inventory. Only names from
# the build-time allowlist may be joined to the distribution directory.
function Get-CourseDeskRegularFile([string]$Name) {
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($base,$Name))
    if (!$path.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid package path.' }
    $file = [IO.FileInfo]::new($path)
    if (!$file.Exists) { throw 'File not found.' }
    $entry = $file
    while ($null -ne $entry -and $entry.FullName.Length -ge $base.Length) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked file.' }
        if ($entry -is [IO.DirectoryInfo]) { $entry = $entry.Parent } else { $entry = $entry.Directory }
    }
    return $file
}

# A client launched inside pwsh can pass a PSModulePath to Windows PowerShell
# in which Get-FileHash is unavailable. Use the in-box .NET provider directly.
function Get-CourseDeskDigest([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [IO.File]::OpenRead($Path)
        return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
        $sha.Dispose()
    }
}

function Get-CourseDeskRuntimeValue([string]$Hive, [string]$View, [string]$Path, [string]$Field) {
    $origin = $key = $null
    try {
        $origin = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, $View)
        $key = $origin.OpenSubKey($Path)
        if ($null -ne $key) { return $key.GetValue($Field) }
    } catch { return $null }
    finally {
        if ($null -ne $key) { $key.Dispose() }
        if ($null -ne $origin) { $origin.Dispose() }
    }
}

# build.ps1 embeds the same list as the executable. In a source checkout
# read the adjacent development copy instead.
$packed = '__PACKED_LAYOUT__'
$files = 'PackageFiles.json'
$invalid = @()
$count = 0
$edition = 'unknown'
$issue = 'layout'
try {
    $layoutText = if ($packed.StartsWith('__')) {
        [IO.File]::ReadAllText((Get-CourseDeskRegularFile 'package-layout.json').FullName)
    } else { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($packed)) }
    $layout = $layoutText | ConvertFrom-Json
    $required = @($layout.startup) + @($layout.extras)
    $extra = @($layout.offline)
    if ($required -notcontains 'CourseDesk.exe' -or $required -notcontains 'ui/app.js' -or !$extra.Count) {
        throw 'Invalid layout.'
    }
    $issue = 'missing'
    $file = Get-CourseDeskRegularFile $files
    $issue = 'malformed'
    if ($file.Length -le 0 -or $file.Length -gt 262144) { throw 'Invalid inventory size.' }
    $source = [IO.File]::ReadAllText($file.FullName).Trim()
    if (!$source.StartsWith('[') -or !$source.EndsWith(']')) { throw 'Expected array.' }
    $list = $source | ConvertFrom-Json
    $known = @{}
    $declared = ''
    try {
        $reader = [IO.File]::OpenText((Get-CourseDeskRegularFile '开始使用.html').FullName)
        try {
            $buffer = New-Object char[] 512
            $prefix = [string]::new($buffer,0,$reader.ReadBlock($buffer,0,$buffer.Length))
            if ($prefix -cmatch 'name="coursedesk-edition" content="(desktop|guided|offline)"') { $declared = $Matches[1] }
        } finally { $reader.Dispose() }
    } catch { }
    $offline = $declared -eq 'offline'
    $guided = $declared -eq 'guided'
    foreach ($item in $list) {
        $name = $item.name
        if ($name -isnot [string] -or $item.sha256 -isnot [string] -or
            $item.sha256 -cnotmatch '^[a-fA-F0-9]{64}\z') { throw 'Malformed entry.' }
        if ($known.ContainsKey($name)) { $issue = 'duplicate'; throw 'Duplicate entry.' }
        if ($extra[0] -ceq $name) { $offline = $true }
        elseif ($extra -ccontains $name) { $guided = $true }
        elseif ($required -cnotcontains $name) { $issue = 'unexpected'; throw 'Unexpected entry.' }
        $known.Add($name, $item.sha256)
    }
    $edition = 'desktop'
    if ($offline) { $required += $extra; $edition = 'offline' }
    elseif ($guided) { $required += @($extra | Select-Object -Skip 1); $edition = 'guided' }
    $issue = if ($declared -and $declared -cne $edition) { 'malformed' } else { '' }
    foreach ($name in $required) {
        if (!$known.ContainsKey($name)) { $issue = 'incomplete'; $invalid += $name; continue }
        $count++
        try {
            $actual = Get-CourseDeskRegularFile $name
            if ($actual.Length -eq 0 -or (Get-CourseDeskDigest $actual.FullName) -ne $known[$name]) {
                $invalid += $name
            }
        } catch { $invalid += $name }
    }
} catch {
    if (!$issue) { $issue = 'malformed' }
    $invalid = @($files)
}

$edge = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$webView = $false
foreach ($branch in @('LocalMachine','CurrentUser')) {
    foreach ($view in @('Registry32','Registry64')) {
        $v = Get-CourseDeskRuntimeValue $branch $view $edge 'pv'
        $value = $null
        if ([version]::TryParse([string]$v, [ref]$value) -and $value.Major -gt 0) { $webView = $true }
    }
}
$framework = Get-CourseDeskRuntimeValue LocalMachine Registry64 'SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' 'Release'
$runtime = Get-CourseDeskRuntimeValue LocalMachine Registry64 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64' 'Installed'
$build = Get-CourseDeskRuntimeValue LocalMachine Registry64 'SOFTWARE\Microsoft\Windows NT\CurrentVersion' 'CurrentBuildNumber'
$arch = Get-CourseDeskRuntimeValue LocalMachine Registry64 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' 'PROCESSOR_ARCHITECTURE'
$result = [pscustomobject][ordered]@{
    Windows64 = [Environment]::Is64BitOperatingSystem
    Running64 = [Environment]::Is64BitProcess
    Architecture = if ($arch -in 'AMD64','ARM64','x86') { $arch } else { 'unknown' }
    WindowsBuild = if ($build -match '^\d{4,6}$') { [int]$build } else { 0 }
    Framework48OrLater = [int]$framework -ge 528040
    WebView2Detected = $webView
    VisualCppX64Registered = $runtime -eq 1
    # The fallback script deliberately works without executing the app.
    WindowRuntime = 'notTested'
    SpeechRuntime = 'notTested'
    ParallelAdvice = 'notTested'
    Edition = $edition
    InventoryIssue = $issue
    FilesChecked = $count
    FilesMatch = !$issue -and $count -gt 0 -and $invalid.Count -eq 0
    MissingOrChanged = @($invalid)
}
if ($Json) {
    # Escaped JSON round-trips through redirected legacy Windows code pages.
    [regex]::Replace(($result | ConvertTo-Json -Depth 3), '[^\x00-\x7f]', {
        param($match)
        '\u{0:x4}' -f [int][char]$match.Value
    })
} else { $result }
