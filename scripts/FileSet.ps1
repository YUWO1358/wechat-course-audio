function Get-CourseDeskAbsolutePath([string] $Path) {
    # When -File is launched in a directory containing square brackets,
    # Windows PowerShell 5 can start its provider at PSHOME even though
    # the process still has the correct directory. Do not emit to System32.
    $cwd = [Environment]::CurrentDirectory
    if (![IO.Path]::IsPathRooted($Path) -and $PSVersionTable.PSVersion.Major -eq 5 -and
        (Get-Location).Path -eq $PSHOME -and $cwd.Contains('[')) {
        return [IO.Path]::GetFullPath([IO.Path]::Combine($cwd,$Path))
    }
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

function Assert-CourseDeskAsset([string] $Path) {
    $info = [IO.FileInfo]::new($Path)
    if (!$info.Exists -or $info.Length -eq 0 -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Missing, empty or linked package member: $($info.Name)"
    }
}
function Assert-CourseDeskMember([string] $Name) {
    if ([string]::IsNullOrWhiteSpace($Name) -or $Name -match '[\\:*?"<>|\x00-\x1f]' -or
        $Name -match '(^|/)(\.{1,2}| +)?(/|$)|[. ](/|$)' -or [IO.Path]::IsPathRooted($Name)) {
        throw 'Invalid archive member.'
    }
}

# The local staging area is on the destination volume. Replacements keep a
# backup until every target (including any checksum list) is in place.
function Invoke-CourseDeskPublish {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string] $Destination,
        [Parameter(Mandatory=$true)][string[]] $Names,
        [Parameter(Mandatory=$true)][scriptblock] $Prepare,
        [scriptblock] $AfterReplace,
        [switch] $NoClobber
    )
    if (!$Names.Count -or @($Names | Sort-Object -Unique).Count -ne $Names.Count) { throw 'Repeated destination.' }
    foreach ($name in $Names) {
        Assert-CourseDeskMember $name
        if ($name.Contains('/') -or $name.EndsWith('.previous')) { throw 'Invalid destination.' }
    }
    $Destination = Get-CourseDeskAbsolutePath $Destination
    [void][IO.Directory]::CreateDirectory($Destination)
    $staging = Join-Path $Destination ('.course-build-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($staging)
    $committed = @()
    $complete = $false
    try {
        foreach ($name in $Names) {
            $dest = Join-Path $Destination $name
            if ([IO.Directory]::Exists($dest) -or ([IO.File]::Exists($dest) -and ($NoClobber -or
                ([IO.File]::GetAttributes($dest) -band ([IO.FileAttributes]::ReadOnly -bor [IO.FileAttributes]::ReparsePoint))))) {
                throw "Cannot replace destination: $name"
            }
        }
        & $Prepare $staging
        foreach ($name in $Names) { Assert-CourseDeskAsset (Join-Path $staging $name) }
        foreach ($name in $Names) {
            $dest = Join-Path $Destination $name
            $stagedFile = Join-Path $staging $name
            if (!$NoClobber -and [IO.File]::Exists($dest)) {
                [IO.File]::Replace($stagedFile,$dest,$stagedFile+'.previous')
            } else { [IO.File]::Move($stagedFile,$dest) }
            $committed += $name
        }
        if ($AfterReplace) { & $AfterReplace }
        $complete = $true
        foreach ($name in $Names) { Write-Output (Join-Path $Destination $name) }
    } catch {
        for ($i = $committed.Count - 1; $i -ge 0; $i--) {
            $name = $committed[$i]
            $stagedFile = Join-Path $staging $name
            $dest = Join-Path $Destination $name
            try {
                if ([IO.File]::Exists($stagedFile+'.previous')) { [IO.File]::Replace($stagedFile+'.previous',$dest,$stagedFile) }
                else { [IO.File]::Move($dest,$stagedFile) }
            } catch { Write-Warning "Rollback needs attention. Keep the backup in $staging for $name" }
        }
        throw
    } finally {
        foreach ($name in $Names) {
            $stagedFile = Join-Path $staging $name
            [IO.File]::Delete($stagedFile)
            if ($complete) { [IO.File]::Delete($stagedFile+'.previous') }
        }
        if (![IO.Directory]::GetFileSystemEntries($staging).Length) { [IO.Directory]::Delete($staging,$false) }
    }
}
