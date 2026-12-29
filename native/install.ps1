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
    [Parameter(ParameterSetName = 'Browser', Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string] $BrowserOutput,
    [Parameter(ParameterSetName = 'Path')]
    [Parameter(ParameterSetName = 'Id')]
    [switch] $CheckOnly
)

$ErrorActionPreference = 'Stop'
$binaryName = 'WeChatCourseAudio.exe'
. (Join-Path $PSScriptRoot 'HostRegistration.ps1')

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
    $ExtensionId = Get-UnpackedExtensionId (Get-CourseDeskAbsolutePath $ExtensionPath)
}
$desktopBuild = $PSCmdlet.ParameterSetName -eq 'Desktop'
$browserBuild = $PSCmdlet.ParameterSetName -eq 'Browser'
$buildOnly = $desktopBuild -or $browserBuild
if ($buildOnly) {
    $outputFile = if ($desktopBuild) { $DesktopOutput } else { $BrowserOutput }
    $outputFile = Get-CourseDeskAbsolutePath $outputFile
    if ([IO.Path]::GetFileName($outputFile) -ne $binaryName) { throw "输出文件名必须为 $binaryName" }
} else {
    Write-Output "Extension ID $ExtensionId"
}
if (![Environment]::Is64BitOperatingSystem) { throw '录音助手需要 64 位 Windows。' }

function Build-CourseDeskHelper {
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
    # Embed the Windows UI Automation COM interfaces. Loading the old WPF provider
    # in the same process can hide WeType's embedded browser accessibility tree.
    & $tlb.FullName "$env:SystemRoot\System32\UIAutomationCore.dll" /namespace:NativeUI "/out:$interop" /silent
    if ($LASTEXITCODE -ne 0 -or ![IO.File]::Exists($interop)) { throw '无法读取 Windows 辅助功能接口。' }
    $options += "/link:$interop"
    & $compiler @options "/out:$compiled" @sources
    if ($LASTEXITCODE -ne 0 -or ![IO.File]::Exists($compiled)) { throw '本地助手编译失败。' }
}

# The packager stamps its own installer copy. A source checkout always
# compiles from source and never picks up a stray executable in this folder.
$packageDigest = '__COURSEDESK_BROWSER_SHA256__'
function Copy-CourseDeskHelper([string] $Path, [string] $Expected) {
    if (![IO.File]::Exists($Path) -or ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint)) {
        throw '随包录音助手缺失或是链接。请重新下载完整包，解压到新目录后再试。'
    }
    $inputFile = [IO.File]::OpenRead($Path)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($inputFile)).Replace('-','') }
        finally { $sha.Dispose() }
        if ($actual -ne $Expected) { throw '随包录音助手校验失败。请重新下载完整包，解压到新目录后再试。' }
        if (!$CheckOnly) {
            $inputFile.Position = 0
            $temporary = [IO.File]::Open($compiled,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try { $inputFile.CopyTo($temporary) } finally { $temporary.Dispose() }
        }
    } finally { $inputFile.Dispose() }
}

$compiled = Join-Path ([IO.Path]::GetTempPath()) ("WeChatCourseAudio-{0}.exe" -f [guid]::NewGuid())
$interop = [IO.Path]::ChangeExtension($compiled, '.dll')
try {
    if (!$buildOnly -and $packageDigest -match '^[0-9a-f]{64}$') {
        Copy-CourseDeskHelper (Join-Path $PSScriptRoot $binaryName) $packageDigest
        if ($CheckOnly) {
            Write-Output 'Packaged helper SHA-256 OK'
            return
        }
    } else {
        Build-CourseDeskHelper
        if ($CheckOnly) {
            Write-Output 'Compilation OK'
            return
        }
    }
    if ($buildOnly) {
        # Both output modes stop before touching the user's native host.
        [IO.File]::Copy($compiled, $outputFile, $true)
        Write-Output "Built helper -> $outputFile"
        return
    }

    $directory = Join-Path $env:LOCALAPPDATA 'WeChatCourseAudio'
    Install-CourseDeskBrowserHost -Registry ([Microsoft.Win32.Registry]::CurrentUser) -Directory $directory -Source $compiled -ExtensionId $ExtensionId
    Write-Output '已为当前用户的 Chrome 和 Edge 注册本地助手。'
} finally {
    [IO.File]::Delete($compiled)
    [IO.File]::Delete($interop)
}
