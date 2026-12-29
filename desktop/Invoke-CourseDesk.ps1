# A one-shot client for the packaged stdio service. No desktop input,
# external modules, shell command strings or local ports.
[CmdletBinding(DefaultParameterSetName='Call')]
param(
    [Parameter(Position=0,ParameterSetName='Call')]
    [ValidateSet('desk_status','open_workbench','check_recorder','open_recorder','list_courses','queue_progress',
        'recording_status','list_exports','open_course','scan_courses','prepare_recording','start_recording','stop_recording',
        'mcp_status','wait_for_action','wait_for_recording','course_report','rebuild_notes',
        'pause_recording','resume_recording','cancel_recording',
        'transcribe_course','control_transcription','wait_for_transcription')]
    [string] $Tool = 'desk_status',
    [Parameter(Position=1,ParameterSetName='Call')]
    [hashtable] $Arguments = @{},
    [Parameter(ParameterSetName='Call')]
    [string] $ArgumentsJson,
    [Parameter(Mandatory,ParameterSetName='Catalog')]
    [switch] $ListTools,
    [switch] $ReadOnly,
    [switch] $Json
)

$ErrorActionPreference = 'Stop'
if ($ReadOnly -and !$PSBoundParameters.ContainsKey('Tool')) { $Tool = 'mcp_status' }
if ($PSBoundParameters.ContainsKey('ArgumentsJson')) {
    if ($PSBoundParameters.ContainsKey('Arguments') -or $ArgumentsJson.Length -gt 65536 -or $ArgumentsJson -notmatch '^\s*\{') {
        throw 'Use either -Arguments with a hashtable or -ArgumentsJson with one JSON object.'
    }
    $parameters = ConvertFrom-Json -InputObject $ArgumentsJson
    if ($parameters -isnot [pscustomobject]) { throw 'Expected one JSON object.' }
} else { $parameters = $Arguments }
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = Join-Path $PSScriptRoot 'CourseDesk.exe'
$start.WorkingDirectory = $PSScriptRoot
$start.Arguments = if ($ReadOnly) { '--mcp' } else { '--mcp-control' }
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
$meta = @{
    'io.modelcontextprotocol/protocolVersion'='2026-07-28'
    'io.modelcontextprotocol/clientCapabilities'=@{}
    'io.modelcontextprotocol/clientInfo'=@{ name='course-desk-powershell'; version='2' }
}
$request = @{ jsonrpc='2.0'; id=2; method='tools/list'; params=@{ _meta=$meta } }
if (!$ListTools) {
    $request.method = 'tools/call'
    $request.params.name = $Tool.ToLowerInvariant()
    $request.params.arguments = $parameters
}
$frames = @(@{ jsonrpc='2.0'; id=1; method='server/discover'; params=@{ _meta=$meta } }, $request)
$process = [Diagnostics.Process]::Start($start)
try {
    $read = $process.StandardOutput.ReadToEndAsync()
    foreach ($frame in $frames) {
        $line = ($frame | ConvertTo-Json -Depth 10 -Compress) + [char]10
        $bytes = [Text.Encoding]::UTF8.GetBytes($line)
        $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    }
    $process.StandardInput.BaseStream.Close()
    if (!$process.WaitForExit(55000) -or !$read.Wait(2000)) { throw 'MCP timeout. Check desk_status before retrying.' }
    if ($process.ExitCode -ne 0) { throw 'CourseDesk MCP exited unexpectedly.' }
    $responses = $read.Result.Trim().Split([char]10)
    $hello = $responses[0] | ConvertFrom-Json
    if ($hello.id -ne 1 -or $hello.result.resultType -ne 'complete' -or $null -eq $hello.result.ttlMs -or
        !$hello.result.cacheScope) { throw 'MCP discovery failed. Use the script and CourseDesk.exe from the same package.' }
    $response = $responses[-1] | ConvertFrom-Json
    if ($response.error) { throw $response.error.message }
    if ($response.id -ne 2 -or !$response.result) { throw 'No MCP receipt. Check desk_status before retrying.' }
    if ($response.result.isError) { throw $response.result.content[0].text }
    if ($Json) {
        $value = $response.result.structuredContent
        if ($ListTools) { $value = @($response.result.tools) }
        # Preserve non-ASCII results through Windows PowerShell stdout pipes.
        [regex]::Replace((ConvertTo-Json -InputObject $value -Depth 50 -Compress), '[^\x00-\x7f]', {
            param($match)
            '\u{0:x4}' -f [int][char]$match.Value
        })
    } elseif ($ListTools) { $response.result.tools }
    else { $response.result.structuredContent }
} finally {
    if (!$process.HasExited) { try { $process.Kill() } catch {} }
    $process.Dispose()
}
