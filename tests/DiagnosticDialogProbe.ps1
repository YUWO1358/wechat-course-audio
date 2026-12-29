# Windows PowerShell STA. Inspect the WPF dialog without opening a window
# or using WebView, any user profile, or the system clipboard.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string] $App)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$assembly = [Reflection.Assembly]::LoadFrom((Get-Item -LiteralPath $App).FullName)
$type = $assembly.GetType('CourseDesk.PackageCheck',$true)
$flags = [Reflection.BindingFlags]'NonPublic,Static'
$result = $type.GetMethod('Inspect',$flags).Invoke($null,@())
# Simulate an isolated render failure. Exercise only the returned guidance,
# without opening a fallback message box or reproducing a native driver crash.
$result.WindowRuntime = 'failed'
$advice = $type.GetMethod('Summary',$flags).Invoke($null,@($result))
if ($advice -notmatch '窗口未能初始化' -or $advice -notmatch '保留原笔记库' -or $advice -notmatch '较浅') {
    throw 'Missing display compatibility advice.'
}
$result.Summary = 'private-marker for UI test only'
$result.MissingOrChanged.Add('private-marker.txt')
$window = $type.GetMethod('CheckDialog',$flags).Invoke($null,@($result))
try {
    $panel = $window.Content
    $buttons = $panel.Children[1].Children
    $preview = $buttons[0]
    $copy = $buttons[1]
    $box = $panel.Children[3]
    if (!$box.IsReadOnly -or $box.Text -notmatch 'private-marker' -or $copy.Visibility -ne 'Collapsed') {
        throw 'Unexpected initial state.'
    }
    foreach ($size in @(@(640,490),@(440,330),@(354,300))) {
        $width = $size[0]
        $height = $size[1]
        foreach ($expanded in @($true,$false)) {
            $preview.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
            $panel.Measure([Windows.Size]::new($width,$height))
            $panel.Arrange([Windows.Rect]::new(0,0,$width,$height))
            $panel.UpdateLayout()
            if ($panel.DesiredSize.Width -gt $width -or $box.ActualHeight -lt 30) { throw "Dialog overflow at $width." }
            if ($expanded) {
                if ($copy.Visibility -ne 'Visible' -or $box.Text -match 'private-marker' -or
                    $box.Text -notmatch 'ProblemCount' -or $box.Text -notmatch 'SpeechRuntime' -or
                    $box.Text -notmatch '"WindowRuntime":"failed"') { throw 'Unsafe or missing preview.' }
            } elseif ($copy.Visibility -ne 'Collapsed' -or $box.Text -notmatch 'private-marker') {
                throw 'Failed to return to the local report.'
            }
        }
    }
    Write-Output 'PASS hidden WPF dialog - three sizes, preview, privacy, return'
} finally { $window.Close() }
