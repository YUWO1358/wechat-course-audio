[CmdletBinding(DefaultParameterSetName = 'Path')]
param(
    [Parameter(ParameterSetName = 'Path')]
    [ValidateNotNullOrEmpty()]
    [string] $ExtensionPath,
    [Parameter(ParameterSetName = 'Id', Mandatory = $true)]
    [ValidatePattern('(?-i)\A[a-p]{32}\z')]
    [string] $ExtensionId,
    [Parameter(ParameterSetName = 'Desktop', Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string] $DesktopOutput,
    [Parameter(ParameterSetName = 'Path')]
    [Parameter(ParameterSetName = 'Id')]
    [switch] $CheckOnly
)

$ErrorActionPreference = 'Stop'
$hostName = 'cn.tongji.course_audio'
$binaryName = 'WeChatCourseAudio.exe'

function Get-UnpackedExtensionId([string] $Path) {
    $directory = (Get-Item -LiteralPath $Path -ErrorAction Stop).FullName.TrimEnd('\')
    $manifestPath = Join-Path $directory 'manifest.json'
    $manifest = Get-Content -LiteralPath $manifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($manifest.key) {
        $bytes = [Convert]::FromBase64String($manifest.key)
    } else {
        # Chromium components/crx_file/id_util.cc uses the UTF-16LE path, uppercasing only the drive.
        if ($directory -cmatch '^[a-z]:') {
            $directory = $directory.Substring(0, 1).ToUpperInvariant() + $directory.Substring(1)
        }
        $bytes = [Text.Encoding]::Unicode.GetBytes($directory)
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    $alphabet = 'abcdefghijklmnop'
    return -join $(foreach ($byte in $hash[0..15]) {
        $alphabet[$byte -shr 4]
        $alphabet[$byte -band 15]
    })
}

if ($PSCmdlet.ParameterSetName -eq 'Path') {
    if (!$ExtensionPath) { $ExtensionPath = Join-Path $PSScriptRoot '..\dist' }
    $ExtensionId = Get-UnpackedExtensionId $ExtensionPath
}
$desktopBuild = $PSCmdlet.ParameterSetName -eq 'Desktop'
if ($desktopBuild) {
    $DesktopOutput = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DesktopOutput)
    if ([IO.Path]::GetFileName($DesktopOutput) -ne $binaryName) { throw "输出文件名必须为 $binaryName" }
} else {
    Write-Output "Extension ID $ExtensionId"
}

$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$sdkRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\UnionMetadata'
$metadata = Get-ChildItem -LiteralPath $sdkRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' -and [IO.File]::Exists((Join-Path $_.FullName 'Windows.winmd')) } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$metadata) { throw '找不到 Windows.winmd，请先安装 Windows 10 或 11 SDK。' }
$compiler = Join-Path $framework 'csc.exe'
$toolsRoot = Join-Path ${env:ProgramFiles(x86)} 'Microsoft SDKs\Windows'
$tlb = Get-ChildItem -LiteralPath $toolsRoot -Filter TlbImp.exe -File -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\NETFX 4\.[0-9.]+ Tools\\x64\\TlbImp\.exe$' } |
    Sort-Object FullName -Descending | Select-Object -First 1
if (!$tlb) { throw '请安装 .NET Framework 4.8 SDK 中的 NETFX Tools（TlbImp.exe）后再安装录音助手。' }
$references = @(
    'System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Security.dll',
    'System.Web.Extensions.dll', 'System.Runtime.dll', 'System.Runtime.WindowsRuntime.dll'
)
$options = @('/nologo', '/target:exe', '/platform:x64', '/optimize+', '/langversion:5', '/codepage:65001')
if ($desktopBuild) { $options += '/define:COURSE_DESKTOP' }
foreach ($reference in $references) { $options += "/reference:$framework\$reference" }
$options += "/reference:$($metadata.FullName)\Windows.winmd"
$sources = @((Join-Path $PSScriptRoot 'Program.cs'), (Join-Path $PSScriptRoot 'Audio.cs'), (Join-Path $PSScriptRoot 'Lesson.cs'))
if ($desktopBuild) { $sources += (Join-Path $PSScriptRoot 'Transcript.cs') }
$compiled = Join-Path ([IO.Path]::GetTempPath()) ("WeChatCourseAudio-{0}.exe" -f [guid]::NewGuid())
$interop = [IO.Path]::ChangeExtension($compiled, '.dll')
try {
    # Embed the Windows UI Automation COM interfaces. Loading the old WPF provider
    # in the same process can hide WeType's embedded browser accessibility tree.
    & $tlb.FullName "$env:SystemRoot\System32\UIAutomationCore.dll" /namespace:NativeUI "/out:$interop" /silent
    if ($LASTEXITCODE -ne 0 -or ![IO.File]::Exists($interop)) { throw '无法读取 Windows 辅助功能接口。' }
    $options += "/link:$interop"
    & $compiler @options "/out:$compiled" @sources
    if ($LASTEXITCODE -ne 0 -or ![IO.File]::Exists($compiled)) { throw '本地助手编译失败。' }
    if ($CheckOnly) {
        Write-Output 'Compilation OK'
        return
    }
    if ($desktopBuild) {
        # The desktop app talks to this private build over redirected pipes.
        # Do not install it as a browser native messaging host.
        [IO.File]::Copy($compiled, $DesktopOutput, $true)
        Write-Output "Desktop helper -> $DesktopOutput"
        return
    }

    $directory = Join-Path $env:LOCALAPPDATA 'WeChatCourseAudio'
    $binary = Join-Path $directory $binaryName
    $manifest = Join-Path $directory "$hostName.json"
    $registry = [Microsoft.Win32.Registry]::CurrentUser
    $keys = @("Software\Google\Chrome\NativeMessagingHosts\$hostName",
              "Software\Microsoft\Edge\NativeMessagingHosts\$hostName")
    foreach ($key in $keys) {
        $current = $registry.OpenSubKey($key)
        if (!$current) { continue }
        try {
            if ($current.GetValue('') -and $current.GetValue('') -ne $manifest) {
                throw "已有其他助手占用 $key，请检查原注册项。"
            }
        } finally { $current.Dispose() }
    }
    foreach ($path in $directory, $binary, $manifest) {
        if ((Test-Path -LiteralPath $path) -and
            ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "安装路径包含链接，请检查 $path"
        }
    }
    if ([IO.File]::Exists($manifest)) {
        $previous = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($previous.name -ne $hostName -or $previous.path -ne $binaryName) {
            throw '现有配置与本助手不匹配，已取消安装。'
        }
    }
    $configuration = [ordered]@{
        name = $hostName
        description = 'WeChat Course Audio'
        path = $binaryName
        type = 'stdio'
        allowed_origins = @("chrome-extension://$ExtensionId/")
    } | ConvertTo-Json
    [void][IO.Directory]::CreateDirectory($directory)
    [IO.File]::Copy($compiled, $binary, $true)
    [IO.File]::WriteAllText($manifest, $configuration, [Text.UTF8Encoding]::new($false))
    foreach ($key in $keys) {
        $registration = $registry.CreateSubKey($key)
        try { $registration.SetValue('', $manifest, [Microsoft.Win32.RegistryValueKind]::String) }
        finally { $registration.Dispose() }
    }
    Write-Output '已为当前用户的 Chrome 和 Edge 注册本地助手。'
} finally {
    [IO.File]::Delete($compiled)
    [IO.File]::Delete($interop)
}
