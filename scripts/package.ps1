$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'dist\manifest.json') | ConvertFrom-Json
$release = Join-Path $root 'release'
New-Item -ItemType Directory -Path $release -Force | Out-Null
$archive = Join-Path $release ('wechat-course-audio-v{0}.zip' -f $manifest.version)
Compress-Archive -Path (Join-Path $root 'dist\*') -DestinationPath $archive -CompressionLevel Optimal -Force
Write-Output $archive
$windowsArchive = Join-Path $release ('wechat-course-audio-v{0}-windows.zip' -f $manifest.version)
$paths = @('dist', 'native', 'README.md', 'LICENSE') | ForEach-Object { Join-Path $root $_ }
Compress-Archive -LiteralPath $paths -DestinationPath $windowsArchive -CompressionLevel Optimal -Force
Write-Output $windowsArchive
