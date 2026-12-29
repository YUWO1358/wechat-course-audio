[CmdletBinding()]
param(
    [string] $PackageDirectory,
    [switch] $SourceOnly
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'distribution.ps1')
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'dist\manifest.json') | ConvertFrom-Json
$version = $manifest.version
if ($version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { throw 'Invalid extension version.' }
$package = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json
if ($package.version -cne $version) { throw 'package.json and dist/manifest.json versions differ.' }
if (!$PackageDirectory) { $PackageDirectory = Join-Path $root 'release' }
$archive = "wechat-course-audio-v$version.zip"
$windows = "wechat-course-audio-v$version-windows.zip"
$checks = "wechat-course-audio-v$version-SHA256SUMS.txt"
$extension = [ordered]@{}
$full = [ordered]@{}
# Explicit names prevent test fixtures, logs and local overrides in either
# source directory from appearing in the public ZIP.
$layout = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'extension-layout.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$members = @($layout.scripts) + @($layout.public) + @('LICENSE')
foreach ($file in @($members) + @($layout.native)) {
    if ($file -notmatch '^[\p{L}0-9_-]+(\.[a-z0-9]+)?$') { throw 'Bad extension package path.' }
}
if (@($members | Sort-Object -Unique).Count -ne $members.Count -or
    @($layout.native | Sort-Object -Unique).Count -ne $layout.native.Count) { throw 'Duplicate extension package path.' }
foreach ($file in $members) {
    $extension[$file] = Join-Path $root "dist\$file"
    $full["dist/$file"] = $extension[$file]
}
foreach ($file in $layout.native) {
    $full["native/$file"] = Join-Path $root "native\$file"
}
$full['scripts/FileSet.ps1'] = Join-Path $PSScriptRoot 'FileSet.ps1'
$full['LICENSE'] = Join-Path $root 'LICENSE'
$full['docs/guide-v0.3.7.jpg'] = Join-Path $root 'docs\guide-v0.3.7.jpg'
$readme = [IO.File]::ReadAllText((Join-Path $root 'README.md'))
$marker = '<!-- extension-kit -->'
$section = $readme.IndexOf($marker,[StringComparison]::Ordinal)
if ($section -lt 0) { throw 'Missing extension instructions in README.md.' }
$mode = if ($SourceOnly) { '源码助手版，需安装开发工具才能编译助手。' } else { '内含已编译的录音助手，无需安装开发工具。' }
$title = "课程音频转送 · 浏览器扩展 v$version"
$intro = @(
    $title
    ''
    $mode
    '先核对同版本的 ZIP 和校验清单，再完整解压到固定目录。'
    '在 Edge 或 Chrome 扩展管理页开启开发人员模式，加载本包的 dist 文件夹。'
    '只转送音频时，按 README.md 的「安装」选择设备，可以跳过录音助手。'
    '需要自动录音时，先核对微信输入法、VB-CABLE 和简体中文文字识别组件。'
    '先用下面的提示词做检查。确认安装后再运行 native\安装录音助手.cmd。'
    '桌面工作台与扩展可以分别使用。请勿同时运行两边的录音任务。'
    ''
    '请把下面这段复制给你的 AI，把第一行的两处选项改成自己的情况。'
    ''
)
$instructions = '# ' + $title + [Environment]::NewLine + [Environment]::NewLine + $mode +
    ' 安装前先看同目录下的「开始使用与 AI 安装.txt」。' + [Environment]::NewLine +
    [Environment]::NewLine + $readme.Substring($section+$marker.Length).TrimStart()
$snippet = [regex]::Match($instructions,'(?ms)^### 让 AI 帮我检查浏览器版\r?\n.*?^```text\r?\n(.+?)\r?\n```\r?$')
if (!$snippet.Success -or !$snippet.Groups[1].Value.Contains('-CheckOnly')) { throw 'Missing extension AI prompt.' }
$prompt = (($intro + @($snippet.Groups[1].Value)) -join [Environment]::NewLine) -replace '\r?\n', [Environment]::NewLine
Invoke-CourseDeskPublish -Destination $PackageDirectory -Names @($archive,$windows,$checks) -Prepare {
    param($stage)
    New-CourseDeskZip -Path (Join-Path $stage $archive) -Members $extension
    $guide = Join-Path $stage 'extension-guide.tmp'
    $quickStart = Join-Path $stage 'extension-quickstart.tmp'
    $installer = Join-Path $stage 'install.ps1'
    $helper = Join-Path $stage 'WeChatCourseAudio.exe'
    try {
        $expected = @{}
        if (!$SourceOnly) {
            $source = $full['native/install.ps1']
            & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File $source -BrowserOutput $helper | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Browser helper build failed. Use -SourceOnly to distribute a source kit.' }
            $digest = Get-CourseDeskFileDigest $helper
            $template = [IO.File]::ReadAllText($source)
            $marker = '__COURSEDESK_BROWSER_SHA256__'
            if ([regex]::Matches($template, $marker).Count -ne 1) { throw 'Unexpected browser installer template.' }
            [IO.File]::WriteAllText($installer,$template.Replace($marker,$digest),[Text.UTF8Encoding]::new($true))
            $full['native/install.ps1'] = $installer
            $full['native/WeChatCourseAudio.exe'] = $helper
            $expected['native/WeChatCourseAudio.exe'] = $digest
        }
        [IO.File]::WriteAllText($guide,$instructions,[Text.UTF8Encoding]::new($false))
        $full['README.md'] = $guide
        [IO.File]::WriteAllText($quickStart,$prompt+[Environment]::NewLine,[Text.UTF8Encoding]::new($true))
        $full['开始使用与 AI 安装.txt'] = $quickStart
        New-CourseDeskZip -Path (Join-Path $stage $windows) -Members $full -Expected $expected
    } finally {
        foreach ($tempFile in @($guide,$quickStart,$installer,$helper)) { [IO.File]::Delete($tempFile) }
    }
    $lines = foreach ($file in @($archive,$windows)) {
        (Get-CourseDeskFileDigest (Join-Path $stage $file)).ToLowerInvariant() + '  ' + $file
    }
    [IO.File]::WriteAllLines((Join-Path $stage $checks),[string[]]$lines,[Text.UTF8Encoding]::new($false))
    & (Join-Path $PSScriptRoot 'Test-ExtensionRelease.ps1') -PackageDirectory $stage -SourceOnly:$SourceOnly | Out-Null
}
