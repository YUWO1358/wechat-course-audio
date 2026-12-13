[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$hostName = 'cn.tongji.course_audio'
$directory = Join-Path $env:LOCALAPPDATA 'WeChatCourseAudio'
$binaryName = 'WeChatCourseAudio.exe'
$manifest = Join-Path $directory "$hostName.json"
$binary = Join-Path $directory $binaryName
foreach ($path in $directory, $binary, $manifest) {
    if ((Test-Path -LiteralPath $path) -and
        ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "安装路径包含链接，请检查 $path"
    }
}
if ([IO.File]::Exists($manifest)) {
    $configuration = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($configuration.name -ne $hostName -or $configuration.path -ne $binaryName) {
        throw '现有配置与本助手不匹配，已取消卸载。'
    }
}

$registry = [Microsoft.Win32.Registry]::CurrentUser
foreach ($key in "Software\Google\Chrome\NativeMessagingHosts\$hostName",
                 "Software\Microsoft\Edge\NativeMessagingHosts\$hostName") {
    $registration = $registry.OpenSubKey($key, $true)
    if (!$registration) { continue }
    try {
        if ($registration.GetValue('') -ne $manifest) { continue }
        $registration.DeleteValue('')
        $empty = $registration.ValueCount -eq 0 -and $registration.SubKeyCount -eq 0
    } finally { $registration.Dispose() }
    if ($empty) { $registry.DeleteSubKey($key, $false) }
}

# Only remove the two installed files. Never delete other files in this directory.
if ([IO.File]::Exists($manifest)) {
    [IO.File]::Delete($binary)
    [IO.File]::Delete($manifest)
    if ([IO.Directory]::GetFileSystemEntries($directory).Length -eq 0) {
        [IO.Directory]::Delete($directory, $false)
    }
}
Write-Output '已移除当前用户的课程音频本地助手。'
