# Run npm run build first. No browser profile, registry or sound devices used.
[CmdletBinding()]
param([ValidateSet('powershell.exe','pwsh.exe')][string] $Engine = 'powershell.exe')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'scripts\distribution.ps1')
$version = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'dist\manifest.json') | ConvertFrom-Json).version
$pack = Join-Path $root 'scripts\package.ps1'
$testRoot = Join-Path $PSScriptRoot '.run'
$folder = Join-Path $testRoot ("扩展 [检查] #30% ! & O'Brien-" + [guid]::NewGuid().ToString('N'))
$path = Join-Path $folder '自检'
$fullName = "wechat-course-audio-v$version-windows.zip"
$plainName = "wechat-course-audio-v$version.zip"
$sums = "wechat-course-audio-v$version-SHA256SUMS.txt"
$fullPath = Join-Path $folder $fullName
$helper = Join-Path $path 'native\WeChatCourseAudio.exe'
$installer = Join-Path $path 'native\install.ps1'
$originalSDK = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
# Test partial registrations with memory-only keys. No real registry calls.
class ExtensionTestEntry {
    [object] $Value
    [bool] $Deny
    [int] $ValueCount
    [int] $SubKeyCount
    [object] GetValue([string] $Name) { return $this.Value }
    [void] SetValue([string] $Name, [string] $Path, [object] $Kind) {
        if ($this.Deny) { throw 'simulated registration write failure' }
        $this.Value = $Path
        $this.ValueCount = 1
    }
    [void] DeleteValue([string] $Name) { $this.Value = $null; $this.ValueCount = 0 }
    [void] Dispose() {}
}
class ExtensionTestRegistry {
    [hashtable] $Entries = @{}
    [bool] $DenyEdge
    [object] OpenSubKey([string] $Key) { return $this.Entries[$Key] }
    [object] OpenSubKey([string] $Key,[bool] $Writable) { return $this.Entries[$Key] }
    [object] CreateSubKey([string] $Key) {
        if (!$this.Entries.ContainsKey($Key)) {
            $entry = [ExtensionTestEntry]::new()
            $entry.Deny = $this.DenyEdge -and $Key.Contains('Microsoft\Edge')
            $this.Entries[$Key] = $entry
        }
        return $this.Entries[$Key]
    }
    [void] DeleteSubKey([string] $Key,[bool] $Check) { $this.Entries.Remove($Key) }
}

function Test-CourseDeskMockInstall {
    . (Join-Path $path 'native\HostRegistration.ps1')
    $mock = [ExtensionTestRegistry]::new()
    $install = Join-Path $folder '模拟助手 [文件夹]'
    $exe = Join-Path $install 'WeChatCourseAudio.exe'
    $config = Join-Path $install 'cn.tongji.course_audio.json'
    $id = 'abcd' * 8
    $mock.DenyEdge = $true
    $failed = $false
    try { Install-CourseDeskBrowserHost -Registry $mock -Directory $install -Source $helper -ExtensionId $id }
    catch { $failed = $_.Exception.Message -like '*simulated registration*' }
    if (!$failed -or $mock.Entries.Count -ne 0 -or [IO.Directory]::GetFileSystemEntries($install).Length) {
        throw 'New installation rollback failed.'
    }
    $mock.DenyEdge = $false
    Install-CourseDeskBrowserHost -Registry $mock -Directory $install -Source $helper -ExtensionId $id
    $prior = [IO.File]::ReadAllText($config)
    $origin = ($prior | ConvertFrom-Json).allowed_origins
    if ($mock.Entries.Count -ne 2 -or $origin.Count -ne 1 -or $origin[0] -cne "chrome-extension://$id/" -or
        (Get-CourseDeskFileDigest $exe) -ne (Get-CourseDeskFileDigest $helper)) { throw 'Initial install failed.' }
    $trial = Join-Path $folder 'non-executable.txt'
    [IO.File]::WriteAllText($trial,'simulated new helper')
    $edge = 'Software\Microsoft\Edge\NativeMessagingHosts\cn.tongji.course_audio'
    $chrome = 'Software\Google\Chrome\NativeMessagingHosts\cn.tongji.course_audio'
    $mock.Entries.Remove($edge)
    $mock.DenyEdge = $true
    $failed = $false
    try { Install-CourseDeskBrowserHost -Registry $mock -Directory $install -Source $trial -ExtensionId ('p'*32) }
    catch { $failed = $_.Exception.Message -like '*simulated registration*' }
    if (!$failed -or $mock.Entries.Count -ne 1 -or $mock.Entries[$chrome].Value -cne $config -or
        [IO.File]::ReadAllText($config) -cne $prior -or (Get-CourseDeskFileDigest $exe) -ne (Get-CourseDeskFileDigest $helper)) {
        throw 'Existing installation rollback failed.'
    }
    $mock.Entries[$chrome].Value = 'unrelated manifest'
    $failed = $false
    try { Install-CourseDeskBrowserHost -Registry $mock -Directory $install -Source $trial -ExtensionId ('b'*32) }
    catch { $failed = $true }
    if (!$failed -or [IO.File]::ReadAllText($config) -cne $prior -or $mock.Entries[$chrome].Value -ne 'unrelated manifest') {
        throw 'Conflicting host changed.'
    }
    Write-Output 'PASS isolated host install, fresh/upgrade rollback and conflicting registration'
}

function Test-CourseDeskExtensionKit([switch] $SourceOnly) {
    $extra = @()
    if ($SourceOnly) { $extra += '-SourceOnly' }
    & $Engine -NoProfile -NonInteractive -File $pack -PackageDirectory $folder @extra | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the test kit.' }
    $list = [IO.File]::ReadAllLines((Join-Path $folder $sums))
    if ($list.Length -ne 2 -or [IO.Directory]::GetDirectories($folder,'.course-build-*').Length) { throw 'Bad output folder.' }
    foreach ($name in @($plainName,$fullName)) {
        $zip = Join-Path $folder $name
        $expected = (Get-CourseDeskFileDigest $zip).ToLowerInvariant() + '  ' + $name
        if ($list -cnotcontains $expected) { throw 'Checksum mismatch.' }
        $archive = [IO.Compression.ZipFile]::OpenRead($zip)
        try {
            $names = @($archive.Entries | ForEach-Object { $_.FullName })
            if ($name -eq $plainName) {
                if ($names.Count -ne 22 -or $names -cnotcontains 'manifest.json' -or ($names -match '/')) { throw 'Bad extension-only ZIP.' }
            } else {
                $count = if ($SourceOnly) { 35 } else { 36 }
                if ($names.Count -ne $count -or $names -cnotcontains 'dist/manifest.json' -or
                    $names -cnotcontains 'native/安装录音助手.cmd' -or $names -cnotcontains 'README.md' -or
                    ($names -ccontains 'native/WeChatCourseAudio.exe') -eq [bool]$SourceOnly) { throw 'Bad Windows ZIP.' }
                $reader = [IO.StreamReader]::new($archive.GetEntry('README.md').Open())
                try { $guide = $reader.ReadToEnd() } finally { $reader.Dispose() }
                $reader = [IO.StreamReader]::new($archive.GetEntry('开始使用与 AI 安装.txt').Open())
                try { $quick = $reader.ReadToEnd() } finally { $reader.Dispose() }
                if (!$quick.Contains("浏览器扩展 v$version") -or !$quick.Contains('install.ps1 -CheckOnly') -or
                    !$quick.Contains('不得启动微信录音') -or ($quick.Contains('内含已编译的录音助手') -eq [bool]$SourceOnly)) {
                    throw 'Missing or misleading quick-start text.'
                }
                if (!$guide.Contains("浏览器扩展 v$version") -or $guide.Contains('下载 v0.3.8 Windows 完整包') -or
                    !$guide.Contains('让 AI 帮我检查浏览器版') -or $guide.Contains('preview.18') -or $guide.Contains('docs/showcase/')) {
                    throw 'Extension help missing or points to unpackaged desktop files.'
                }
            }
        } finally { $archive.Dispose() }
    }
}
# A valid new checksum is not enough when the two ZIPs came from different builds.
function Test-CourseDeskExtensionCopy {
    $verify = Join-Path $root 'scripts\Test-ExtensionRelease.ps1'
    $copy = Join-Path $folder '复制后复查'
    [void][IO.Directory]::CreateDirectory($copy)
    $basic = Join-Path $copy $plainName
    $zip = Join-Path $copy $fullName
    $list = Join-Path $copy $sums
    [IO.File]::Copy((Join-Path $folder $plainName),$basic)
    $original = [IO.File]::ReadAllLines((Join-Path $folder $sums))
    foreach ($change in @('dist/popup.js','native/WeChatCourseAudio.exe','duplicate')) {
        [IO.File]::Copy($fullPath,$zip,$true)
        $archive = [IO.Compression.ZipFile]::Open($zip,'Update')
        try {
            $member = if ($change -eq 'duplicate') { 'dist/popup.js' } else { $change }
            if ($change -ne 'duplicate') { $archive.GetEntry($member).Delete() }
            $stream = $archive.CreateEntry($member).Open()
            try { $stream.WriteByte(1) } finally { $stream.Dispose() }
        } finally { $archive.Dispose() }
        [IO.File]::WriteAllLines($list,$original)
        $failed = $false
        try { & $verify -PackageDirectory $copy | Out-Null }
        catch { $failed = $_.Exception.Message -like 'Extension checksum mismatch:*' }
        if (!$failed) { throw "Changed ZIP accepted: $change" }
        $row = (Get-CourseDeskFileDigest $zip).ToLowerInvariant() + '  ' + $fullName
        [IO.File]::WriteAllLines($list,[string[]]@($original[0],$row))
        $expected = switch ($change) {
            'dist/popup.js' { 'Extension packages disagree:*' }
            'native/WeChatCourseAudio.exe' { 'Browser helper digest mismatch.' }
            'duplicate' { 'Wrong number of extension ZIP entries.' }
        }
        $failed = $false
        try { & $verify -PackageDirectory $copy | Out-Null }
        catch { $failed = $_.Exception.Message -like $expected }
        if (!$failed) { throw "Invalid ZIP passed after rehash: $change" }
    }
    Write-Output 'PASS changed ZIP, rehashed mismatched extension, helper and duplicate entry rejected'
}
function Invoke-CourseDeskHelperCheck([bool] $ShouldFail,[string] $Message) {
    $ErrorActionPreference = 'Continue'
    $output = & $Engine -NoProfile -NonInteractive -File $installer -CheckOnly 2>&1
    $status = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if (($status -ne 0) -ne $ShouldFail -or (!$ShouldFail -and
        ($output -notcontains $Message -or !($output -match '^Extension ID [a-p]{32}$')))) {
        throw "Unexpected installer check result $status. $($output -join [Environment]::NewLine)"
    }
}

[void][IO.Directory]::CreateDirectory($folder)
try {
    Test-CourseDeskExtensionKit
    Test-CourseDeskExtensionCopy
    [IO.Compression.ZipFile]::ExtractToDirectory($fullPath,$path)
    Test-CourseDeskMockInstall
    $expected = Get-CourseDeskFileDigest $helper
    if (![IO.File]::ReadAllText($installer).Contains($expected)) { throw 'Missing embedded digest.' }
    # Only child processes see this simulated PC with no developer tools.
    [Environment]::SetEnvironmentVariable('ProgramFiles(x86)',(Join-Path $folder '无 SDK'))
    Invoke-CourseDeskHelperCheck $false 'Packaged helper SHA-256 OK'
    if ((Get-CourseDeskFileDigest $helper) -ne $expected) { throw 'Helper changed on check.' }
    $bytes = [IO.File]::ReadAllBytes($helper)
    $bytes[$bytes.Length - 1] = $bytes[$bytes.Length - 1] -bxor 1
    [IO.File]::WriteAllBytes($helper,$bytes)
    Invoke-CourseDeskHelperCheck $true ''
    [IO.File]::Delete($helper)
    Invoke-CourseDeskHelperCheck $true ''
    [Environment]::SetEnvironmentVariable('ProgramFiles(x86)',$originalSDK)
    Test-CourseDeskExtensionKit -SourceOnly
    $path = Join-Path $folder '源码'
    [IO.Compression.ZipFile]::ExtractToDirectory($fullPath,$path)
    $installer = Join-Path $path 'native\install.ps1'
    [Environment]::SetEnvironmentVariable('ProgramFiles(x86)',(Join-Path $folder '无 SDK'))
    Invoke-CourseDeskHelperCheck $true ''
    [Environment]::SetEnvironmentVariable('ProgramFiles(x86)',$originalSDK)
    Invoke-CourseDeskHelperCheck $false 'Compilation OK'
    Write-Output "PASS $Engine - extension and Windows ZIP checks, no-SDK install check, corrupt/missing helper rejection, source-only build"
} finally {
    [Environment]::SetEnvironmentVariable('ProgramFiles(x86)',$originalSDK)
    $verified = (Get-Item -LiteralPath $folder).FullName
    if ($verified -ne $folder -or (Split-Path -Parent $verified) -ne $testRoot -or
        (Get-ChildItem -LiteralPath $verified -Force -Recurse -Attributes ReparsePoint)) { throw 'Unexpected test folder.' }
    Remove-Item -LiteralPath $verified -Recurse -Force
}
