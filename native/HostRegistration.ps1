. (Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\FileSet.ps1')

# One browser install owns two files and two per-user registrations.
# The caller supplies the current-user registry root; tests supply an in-memory
# stand-in. Never replace a registration that points to another program.
function Install-CourseDeskBrowserHost {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)] [object] $Registry,
        [Parameter(Mandatory=$true)] [string] $Directory,
        [Parameter(Mandatory=$true)] [string] $Source,
        [Parameter(Mandatory=$true)] [ValidatePattern('(?-i)\A[a-p]{32}\z')] [string] $ExtensionId
    )
    $ErrorActionPreference = 'Stop'
    $hostName = 'cn.tongji.course_audio'
    $binaryName = 'WeChatCourseAudio.exe'
    $binary = Join-Path $Directory $binaryName
    $manifest = Join-Path $Directory "$hostName.json"
    $keys = @("Software\Google\Chrome\NativeMessagingHosts\$hostName",
              "Software\Microsoft\Edge\NativeMessagingHosts\$hostName")
    foreach ($path in @($Directory,$binary,$manifest)) {
        if ((Test-Path -LiteralPath $path) -and
            ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw '录音助手安装路径包含链接，请核对原目录。'
        }
    }
    if ([IO.File]::Exists($manifest)) {
        $previous = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($previous.name -ne $hostName -or $previous.path -ne $binaryName) {
            throw '现有配置与本助手不匹配，已取消安装。'
        }
    }
    foreach ($key in $keys) {
        $current = $Registry.OpenSubKey($key)
        if (!$current) { continue }
        try {
            $value = $current.GetValue('')
            if ($null -ne $value -and $value -ne $manifest) {
                throw '已有其他助手使用该注册位置，请先核对原配置。'
            }
        } finally { $current.Dispose() }
    }
    $configuration = [ordered]@{
        name = $hostName
        description = 'WeChat Course Audio'
        path = $binaryName
        type = 'stdio'
        allowed_origins = @("chrome-extension://$ExtensionId/")
    } | ConvertTo-Json
    $files = @($binaryName,"$hostName.json")
    Invoke-CourseDeskPublish -Destination $Directory -Names $files -Prepare {
        param($stage)
        [IO.File]::Copy($Source,(Join-Path $stage $binaryName))
        [IO.File]::WriteAllText((Join-Path $stage "$hostName.json"),$configuration,[Text.UTF8Encoding]::new($false))
    } -AfterReplace {
        $changed = @()
        try {
            foreach ($key in $keys) {
                $current = $Registry.OpenSubKey($key)
                if ($current) {
                    try {
                        if ($current.GetValue('') -eq $manifest) { continue }
                    } finally { $current.Dispose() }
                }
                $registration = $Registry.CreateSubKey($key)
                try {
                    if ($null -ne $registration.GetValue('')) { throw '录音助手注册信息已变化，请重新核对。' }
                    $changed += [pscustomobject]@{Key=$key;New=($null -eq $current)}
                    $registration.SetValue('', $manifest, [Microsoft.Win32.RegistryValueKind]::String)
                } finally { $registration.Dispose() }
            }
        } catch {
            for ($i = $changed.Count - 1; $i -ge 0; $i--) {
                $item = $changed[$i]
                try {
                    $registration = $Registry.OpenSubKey($item.Key,$true)
                    if (!$registration) { continue }
                    try {
                        if ($registration.GetValue('') -eq $manifest) { $registration.DeleteValue('') }
                        $empty = $registration.ValueCount -eq 0 -and $registration.SubKeyCount -eq 0
                    } finally { $registration.Dispose() }
                    if ($item.New -and $empty) { $Registry.DeleteSubKey($item.Key,$false) }
                } catch { Write-Warning '请核对 Chrome 或 Edge 的录音助手注册信息。' }
            }
            throw
        }
    } | Out-Null
}
