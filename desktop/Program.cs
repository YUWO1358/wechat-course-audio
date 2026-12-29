using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace CourseDesk
{
    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "--check-window") return WindowCheck.Probe();
            if (args.Length == 1 && args[0] == "--check-speech-runtime") return SpeechRuntimeCheck.Probe();
            // Do not require the WebView2 bindings to diagnose a missing DLL.
            if (args.Length == 1 && (args[0] == "--diagnose" || args[0] == "--diagnose-json" || args[0] == "--diagnose-prompt"))
                return PackageCheck.Run(args[0]);
            if (args.Length == 0 || (args.Length == 1 && args[0] == "--controlled"))
            {
                var missing = PackageCheck.MissingStartupFile();
                if (missing != null)
                {
                    if (args.Length == 0) MessageBox.Show("启动文件缺失或无法读取。\n" + missing +
                        "\n请完整解压到新目录，再打开「检查运行环境.cmd」。原笔记库无需移动。", "课程音频转送");
                    return 2;
                }
            }
            bool interactive = args.Length == 0 || args.Length == 1 && args[0] == "--controlled";
            bool testing = args.Length == 1 && args[0].StartsWith("--self-test", StringComparison.Ordinal);
            if ((interactive || testing) && WindowCheck.LongPath && WindowCheck.Check() == "failed")
            {
                if (args.Length == 0) WindowCheck.Explain();
                return 3;
            }
            try { return Run(args); }
            catch (Exception error) when (args.Length == 0 || (args.Length == 1 && args[0] == "--controlled"))
            {
                // A wrong-architecture binding or blocked profile can fail in
                // the constructor, before the window's Loaded handler exists.
                if (args.Length == 0) MessageBox.Show(StartupError(error), "课程音频转送",
                    MessageBoxButton.OK, MessageBoxImage.Warning);
                return 2;
            }
        }

        internal static string UserDataRoot()
        {
            var profile = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData,
                Environment.SpecialFolderOption.DoNotVerify);
            // Avoid creating profiles under the arbitrary working directory of
            // an MCP client if Windows cannot resolve the user data directory.
            if (String.IsNullOrWhiteSpace(profile) || !Path.IsPathRooted(profile) ||
                !Path.GetPathRoot(profile).EndsWith(@"\", StringComparison.Ordinal))
                throw new UnauthorizedAccessException();
            return Path.Combine(profile, "WeChatCourseDesk");
        }

        internal static string StartupError(Exception error)
        {
            Exception cause = error.GetBaseException();
            int code = cause.HResult & 0xffff;
            string next;
            if (cause is UnauthorizedAccessException || cause is System.Security.SecurityException || code == 5)
                next = "请核对当前账户能否访问应用数据目录、解压目录和笔记库。请勿改用管理员身份录课。";
            else if (cause is PathTooLongException || code == 206)
                next = "目录路径过长。请将安装包完整解压到层级较浅的新目录。";
            else if (code == 112 || code == 39)
                next = "磁盘空间不足。请为应用数据和笔记库留出可用空间。";
            else if (cause.GetType().Name == nameof(WebView2RuntimeNotFoundException) ||
                cause is NotImplementedException || cause is NotSupportedException)
                next = "请按「开始使用.html」里的微软官方入口核对 Edge WebView2 运行时和版本。";
            else if (cause is BadImageFormatException || cause is DllNotFoundException || cause is FileLoadException ||
                cause is FileNotFoundException || code == 126 || code == 193)
                next = "无法加载程序组件。请核对 Windows x64 和程序文件，完整解压到新目录。";
            else next = "请核对安装文件、应用数据目录与运行时。";
            return "工作台未能启动（0x" + cause.HResult.ToString("X8") + "）。\n" + next +
                "\n可双击「检查运行环境.cmd」预览排障提示词，原笔记库无需移动。";
        }

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
        private static int Run(string[] args)
        {
            if (args.Length == 1 && args[0] == "--speech-worker") return SpeechWorker.Run();
            if (args.Length == 1 && args[0] == "--mcp") return DeskMcp.Run();
            if (args.Length == 1 && args[0] == "--mcp-control") return DeskMcp.Run(true);
            bool controlTest = args.Length == 1 && args[0] == "--self-test-control";
            bool controlled = args.Length == 1 && args[0] == "--controlled";
            int probeRate = args.Length == 1 && args[0] == "--self-test-long" ? 1 :
                args.Length == 1 && args[0] == "--self-test-fast" ? 16 : 0;
            bool test = controlTest || probeRate > 0 || args.Length == 1 && args[0] == "--self-test";
            string version = System.Diagnostics.FileVersionInfo.GetVersionInfo(typeof(Desk).Assembly.Location).FileVersion;
            using (var instance = new Mutex(false, test ? null : @"Local\WeChatCourseDesk", out var first))
            using (var currentVersion = new EventWaitHandle(false, EventResetMode.AutoReset,
                test ? null : @"Local\WeChatCourseDesk.Running." + version, out var otherVersion))
            using (var bringToFront = new EventWaitHandle(false, EventResetMode.AutoReset,
                test ? null : @"Local\WeChatCourseDesk.Activate", out var created))
            {
                if (!test && !first)
                {
                    if (created || otherVersion)
                    {
                        if (controlled) return 2;
                        MessageBox.Show("另一个版本正在运行。请先确认录音和笔记已保存，退出原窗口后再启动新版。", "课程音频转送");
                    }
                    else bringToFront.Set();
                    return 0;
                }
                var app = new Application();
                var window = new Desk(test, probeRate, controlled, controlTest);
                var wait = ThreadPool.RegisterWaitForSingleObject(bringToFront, (s, timedOut) =>
                    window.Dispatcher.BeginInvoke(new Action(() =>
                    {
                        if (!window.IsVisible) return;
                        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
                        window.Activate();
                    })), null, Timeout.Infinite, false);
                try
                {
                    int result = app.Run(window);
                    return test ? Environment.ExitCode : result;
                }
                finally { wait.Unregister(null); }
            }
        }
    }

    internal sealed partial class Desk : Window
    {
        private const string Home = "https://desk.example/index.html";
        private readonly WebView2CompositionControl shell = new WebView2CompositionControl();
        private readonly Border opening = new Border { Background = System.Windows.Media.Brushes.White };
        private static WebView2 NewBrowser() => new WebView2 {
            Visibility = Visibility.Hidden, HorizontalAlignment = HorizontalAlignment.Left,
            VerticalAlignment = VerticalAlignment.Top
        };
        private WebView2 browser = NewBrowser();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 4000000 };
        private readonly Recorder recorder = new Recorder();
        private System.Windows.Forms.NotifyIcon tray;
        private bool minimizeToTray;
        private readonly string root;
        private readonly bool test;
        private NoteVault vault;
        private SpeechService speech;
        private bool closing, closed, routed, capturing, finishing;
        private Task releasing;
        private CancellationTokenSource libraryCheck;
        private int generation, context;
        private int capturedGeneration;
        private string capturedPage;
        private long lease;
        private CoreWebView2 Site => browser.CoreWebView2;
        private CoreWebView2 Ui => shell.CoreWebView2;
        [DllImport("kernel32.dll")]
        private static extern uint SetThreadExecutionState(uint flags);
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        private void SetWindowTone(bool dark)
        {
            // COLORREF is in BGR order. These attributes only affect our own
            // native window and are ignored on older builds of Windows.
            const int darkMode = 20, captionColor = 35, textColor = 36;
            var hwnd = new System.Windows.Interop.WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            var contrast = SystemParameters.HighContrast;
            var mode = dark && !contrast ? 1 : 0;
            int caption = contrast ? -1 : dark ? 0x201C1B : 0xFCFAF9;
            int label = contrast ? -1 : dark ? 0xF7F7F7 : 0x211E1D;
            DwmSetWindowAttribute(hwnd, darkMode, ref mode, sizeof(int));
            DwmSetWindowAttribute(hwnd, captionColor, ref caption, sizeof(int));
            DwmSetWindowAttribute(hwnd, textColor, ref label, sizeof(int));
        }

        public Desk(bool selfTest, int probeRate, bool controlled, bool testControls)
        {
            test = selfTest;
            controlTest = testControls;
            controlRequested = controlled || controlTest;
            lectureRate = probeRate;
            root = test ? Path.GetFullPath(Path.Combine("tests", ".run", "desktop-" + Guid.NewGuid().ToString("N")))
                : Program.UserDataRoot();
            Title = "课程音频转送";
            Width = Math.Min(1360, SystemParameters.WorkArea.Width);
            Height = Math.Min(860, SystemParameters.WorkArea.Height);
            MinWidth = Math.Min(960, Width);
            MinHeight = Math.Min(610, Height);
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            if (test) { ShowInTaskbar = false; ShowActivated = false; Left = -12000; WindowStartupLocation = WindowStartupLocation.Manual; }
            var grid = new Grid();
            grid.Children.Add(shell);
            grid.Children.Add(browser);
            var starting = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center };
            var ink = new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromRgb(0, 108, 230));
            var openingLabel = new TextBlock { Text = "正在打开工作台", FontSize = 18,
                Foreground = ink, TextAlignment = TextAlignment.Center, TextWrapping = TextWrapping.Wrap, MaxWidth = 440 };
            starting.Children.Add(openingLabel);
            starting.Children.Add(new ProgressBar { IsIndeterminate = true, Foreground = ink, Height = 3, Width = 180,
                Margin = new Thickness(0, 16, 0, 0), BorderThickness = new Thickness(0) });
            opening.Child = starting;
            grid.Children.Add(opening);
            Content = grid;
            Loaded += async (sender, e) =>
            {
                _ = WatchStartup(openingLabel);
                try { await Initialize(); }
                catch (Exception error) { Fail(Program.StartupError(error)); }
            };
            recorder.Interrupted += message => Dispatcher.BeginInvoke(new Action(() => Interrupt(message)));
            StateChanged += (sender, e) => UpdateTray();
            Closing += async (sender, e) =>
            {
                if (closed) return;
                e.Cancel = true;
                if (closing) return;
                if (channels.Count > 0 && !test && MessageBox.Show(this, "关闭会停止分路录音。已写入的音频将保留并标记为未完成。确定退出吗？",
                    Title, MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
                if (routed && !test && MessageBox.Show(this, "关闭会结束本次录音，尚未导出的摘要请到微信查看。确定退出吗？",
                    Title, MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
                closing = true;
                libraryCheck?.Cancel();
                speech?.Dispose();
                CloseControls();
                CloseCatalogue();
                await Task.Yield();
                try { await Release(); }
                catch (Exception error) { if (!test) MessageBox.Show(error.Message, Title); }
                closed = true;
                DisposeTray();
                browser.Dispose();
                campusLink?.Dispose();
                shell.Dispose();
                recorder.Dispose();
                Close();
            };
        }

        // Minimization is optional. Keep the window and both WebViews alive,
        // and leave Close on its normal save / device-restore path.
        private void UpdateTray()
        {
            if (test || closing) return;
            if (!minimizeToTray || WindowState != WindowState.Minimized)
            {
                if (!ShowInTaskbar) ShowInTaskbar = true;
                if (tray != null) tray.Visible = false;
                return;
            }
            try
            {
                if (tray == null)
                {
                    var menu = new System.Windows.Forms.ContextMenuStrip();
                    tray = new System.Windows.Forms.NotifyIcon { ContextMenuStrip = menu,
                        Icon = System.Drawing.Icon.ExtractAssociatedIcon(typeof(Desk).Assembly.Location) };
                    if (tray.Icon == null) throw new InvalidOperationException();
                    EventHandler restore = (s, e) => Dispatcher.BeginInvoke(new Action(() =>
                    {
                        if (closing) return;
                        WindowState = WindowState.Normal;
                        Activate();
                    }));
                    tray.DoubleClick += restore;
                    menu.Items.Add("返回工作台", null, restore);
                }
                tray.Text = "课程音频转送 · 双击返回工作台";
                tray.Visible = true;
                ShowInTaskbar = false;
            }
            catch
            {
                ShowInTaskbar = true;
                DisposeTray();
            }
        }

        private void DisposeTray()
        {
            if (tray == null) return;
            tray.Visible = false;
            tray.ContextMenuStrip?.Dispose();
            tray.Icon?.Dispose();
            tray.Dispose();
            tray = null;
        }

        private async Task WatchStartup(TextBlock label)
        {
            await Task.Delay(15000);
            if (closing || opening.Visibility != Visibility.Visible) return;
            if (!test)
            {
                label.Text = "首次启动可能需要一些时间。若仍未打开，可双击安装目录里的「检查运行环境.cmd」。";
                await Task.Delay(45000);
                if (closing || opening.Visibility != Visibility.Visible) return;
            }
            Fail("工作台未能完成加载。请核对 WebView2 运行时及安装文件，打开「检查运行环境.cmd」查看结果。");
        }

        private void Fail(string message)
        {
            if (closed || closing) return;
            if (test) { TestDone(false, message); return; }
            MessageBox.Show(message, Title, MessageBoxButton.OK, MessageBoxImage.Warning);
            Close();
        }

        private async Task Initialize()
        {
            Directory.CreateDirectory(root);
            vault = new NoteVault(root, test);
            speech = new SpeechService(vault, root, progress =>
                Dispatcher.BeginInvoke(new Action(() => Send(progress))));
            var local = await CoreWebView2Environment.CreateAsync(null, Path.Combine(root, "Console"));
            if (closing) return;
            await shell.EnsureCoreWebView2Async(local);
            if (closing) return;
            Ui.SetVirtualHostNameToFolderMapping("desk.example", Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ui"),
                CoreWebView2HostResourceAccessKind.Deny);
            Ui.Settings.AreBrowserAcceleratorKeysEnabled = false;
            Ui.Settings.AreDefaultContextMenusEnabled = false;
            Ui.Settings.AreDevToolsEnabled = false;
            Ui.Settings.IsZoomControlEnabled = false;
            Ui.Settings.IsPinchZoomEnabled = false;
            Ui.Profile.PreferredColorScheme = CoreWebView2PreferredColorScheme.Auto;
            Ui.NavigationStarting += (s, e) => { e.Cancel = e.Uri != Home || Ui.Source == Home; };
            Ui.NewWindowRequested += (s, e) => e.Handled = true;
            Ui.WebMessageReceived += Receive;
            Ui.ProcessFailed += (s, e) => { if (!closing) { Interrupt("工作台连接中断。"); Fail("工作台进程异常，请重启。"); } };
            Ui.NavigationCompleted += (s, e) => { if (!e.IsSuccess) Fail("无法加载工作台，请检查 ui 目录。"); };
            // Keep the local library responsive while the independent course profile starts.
            browserFaulted = true;
            rebuilding = InitializeBrowser();
            Ui.Navigate(Home);

        }

        private static bool Allowed(string value, bool platform)
        {
            if (!Uri.TryCreate(value, UriKind.Absolute, out var u) || u.Scheme != "https"
                || u.UserInfo != "" || !u.IsDefaultPort || u.Host == "desk.example") return false;
            if (!platform) return true; // School single sign-on and redirects stay inside the remote view.
            switch (u.IdnHost)
            {
                case "look.tongji.edu.cn":
                case "www.bilibili.com": case "m.bilibili.com": case "bilibili.com":
                case "www.youtube.com": case "m.youtube.com": case "youtube.com": return true;
                default: return false;
            }
        }

        private async Task<Map> DevTools(string method, object args, CoreWebView2 target = null)
        {
            var operation = (target ?? Site).CallDevToolsProtocolMethodAsync(method, json.Serialize(args));
            if (await Task.WhenAny(operation, Task.Delay(9000)) != operation)
                throw new TimeoutException("播放器未响应，请刷新后重试。");
            return json.Deserialize<Map>(await operation);
        }

        private async Task<object> Evaluate(string code)
        {
            var epoch = generation;
            if (browserFaulted || visit == null || !visit.Ready)
                throw new InvalidOperationException("课程网页还未就绪，请重新打开回放。");
            if (!Allowed(Site.Source, true)) throw new InvalidOperationException("请先打开同济、B 站或 YouTube 课程页面。");
            if (context == 0)
            {
                var tree = (Map)(await DevTools("Page.getFrameTree", new { }))["frameTree"];
                var frame = (Map)tree["frame"];
                if (epoch != generation || !Allowed((string)frame["url"], true)) throw new InvalidOperationException("课程页仍在跳转。");
                var world = await DevTools("Page.createIsolatedWorld", new { frameId = frame["id"], worldName = "CourseDeskPlayer" });
                if (epoch != generation) throw new InvalidOperationException("课程页已切换，请重新识别。");
                context = Convert.ToInt32(world["executionContextId"]);
            }
            var reply = await DevTools("Runtime.evaluate", new { expression = code, contextId = context,
                returnByValue = true, awaitPromise = true, userGesture = true });
            if (epoch != generation || !Allowed(Site.Source, true))
                throw new InvalidOperationException("页面已切换，请重新识别。");
            if (reply.ContainsKey("exceptionDetails")) throw new InvalidOperationException("课程页未能完成操作，请刷新后重试。");
            var result = (Map)reply["result"];
            return result.TryGetValue("value", out var value) ? value : null;
        }

        private void Send(object message)
        {
            if (closing) return;
            try { if (Ui != null && Ui.Source == Home) Ui.PostWebMessageAsJson(json.Serialize(message)); }
            catch (Exception) { if (routed) _ = Release(); }
        }

        private async void Receive(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (closing || e.Source != Home || Ui.Source != Home) return;
            int id = 0;
            try
            {
                var data = json.Deserialize<Map>(e.WebMessageAsJson);
                if (data.TryGetValue("action", out var action) && (string)action == "statusChanged")
                {
                    controlPipe?.Changed();
                    return;
                }
                if (data.TryGetValue("action", out var kind) && (string)kind == "deskReply")
                {
                    ReceiveControl(data);
                    return;
                }
                id = Convert.ToInt32(data["id"]);
                var value = await Request((string)data["action"], data);
                Send(new { id, value });
            }
            catch (Exception error) { Send(new { id, error = error.Message }); }
        }

        private CampusNetwork CurrentNetwork() => test ? TestNetwork() : CampusNetwork.Read();

        private async Task<object> Request(string action, Map data)
        {
            if (libraryCheck != null && (action == "folder" || action == "route" || action == "audioOpen" ||
                action == "speechRecognize" || action == "prepareLibraryTransfer"))
                throw new InvalidOperationException("请先完成或停止迁移校验。");
            switch (action)
            {
                case "appearance":
                    SetWindowTone((bool)data["dark"]);
                    break;
                case "minimizeToTray":
                    minimizeToTray = data.TryGetValue("enabled", out var trayEnabled) && trayEnabled is true;
                    UpdateTray();
                    break;
                case "appReady": opening.Visibility = Visibility.Collapsed; break;
                case "init":
                    return new { folder = vault.Folder, test, lectureRate, controlTest, controlRequested,
                        version = "v" + DeskMcp.Version, mcpCommand = McpConnection.Binary };
                case "testMcpConnection":
                    return await McpConnection.Test((bool)data["control"]);
                case "checkEnvironment":
                    return await Task.Run(() => PackageCheck.Inspect());
                case "controlReady":
                    StartControls();
                    break;
                case "place":
                    // Hidden WebView2 instances may defer video preload. Keep
                    // the same player alive outside the client while the
                    // queue is on screen, without giving it input or focus.
                    bool background = data.TryGetValue("background", out var behind) && behind is true;
                    browser.IsHitTestVisible = browser.Focusable = !background;
                    if (background)
                    {
                        browser.Margin = new Thickness(-1400, 0, 0, 0);
                        browser.Width = 1280;
                        browser.Height = 760;
                        browser.Visibility = Visibility.Visible;
                        break;
                    }
                    if (!(bool)data["visible"]) { browser.Visibility = Visibility.Hidden; break; }
                    browser.Margin = new Thickness(Convert.ToDouble(data["x"]), Convert.ToDouble(data["y"]), 0, 0);
                    browser.Width = Math.Max(1, Convert.ToDouble(data["w"]));
                    browser.Height = Math.Max(1, Convert.ToDouble(data["h"]));
                    browser.Visibility = Visibility.Visible;
                    break;
                case "networkStatus":
                    var network = CurrentNetwork();
                    return new { available = network.Available, supported = network.Supported, hint = network.Hint };
                case "networkCheck":
                    if (routed) throw new InvalidOperationException("请先结束当前录音。");
                    if (test) return "首页连接检测通过（模拟）";
                    var check = CurrentNetwork();
                    string preference = (string)data["mode"];
                    if (preference != "system" && (check.Available || preference == "campus"))
                        PrepareCampus(check, preference);
                    return await check.CheckAsync(preference, check.Supported ? campusLink : null);
                case "navigate":
                    await OpenPage(Convert.ToInt32(data["ticket"]), (string)data["url"], "open",
                        data.TryGetValue("mode", out var mode) ? mode as string : "system",
                        data.TryGetValue("retry", out var retry) ? retry as string : "");
                    break;
                case "nav": await OpenPage(Convert.ToInt32(data["ticket"]), "", (string)data["direction"]); break;
                case "stopLoading":
                    if (!capturing) CancelLoad(Convert.ToInt32(data["ticket"]));
                    break;
                case "run": return await Evaluate((string)data["script"]);
                case "catalogueOpen": await OpenCatalogue((string)data["key"], (string)data["source"]); break;
                case "catalogueRun": return await ReadCatalogue((string)data["key"], (string)data["script"], false);
                case "cataloguePick": return await ReadCatalogue((string)data["key"], (string)data["script"], true);
                case "catalogueClose": CloseCatalogue((string)data["key"]); break;
                case "audioOpen": await OpenCatalogue((string)data["key"], (string)data["url"], data); break;
                case "audioRun": return await ReadCatalogue((string)data["key"], (string)data["script"], false, true);
                case "audioDrain": return await DrainAudio((string)data["key"], (string)data["script"]);
                case "audioRotate": return RotateAudio((string)data["key"], (string)data["audioId"],
                    Convert.ToDouble(data["duration"]), data["range"] as Map);
                case "audioFinish": return CompleteAudio((string)data["key"], Convert.ToDouble(data["duration"]),
                    data.TryGetValue("range", out var audioRange) ? audioRange as Map : null);
                case "audioClose": CloseAudio((string)data["key"]); break;
                case "pulse":
                    // The WebView timer can be throttled when the workbench is
                    // in the background. Let the native host pace playback checks.
                    await Task.Delay(Math.Max(100, Math.Min(1000, Convert.ToInt32(data["ms"]))));
                    return true;
                case "hold":
                    if (!routed || !capturing) throw new InvalidOperationException("录音已中断，请在微信中核对本段。");
                    Silence();
                    break;
                case "mute":
                    if (!routed && !browserFaulted && Site != null) Site.IsMuted = (bool)data["quiet"] || test;
                    break;
                case "folder":
                    if (speech.Busy) throw new InvalidOperationException("请先暂停转写，再更换笔记库。");
                    if (!routed && channels.Count == 0 && !test) return vault.Choose();
                    return vault.Folder;
                case "speechStatus": return speech.Status();
                case "speechInstall":
                    string modelPack = null;
                    if (data.TryGetValue("offline", out var offline) && true.Equals(offline))
                    {
                        var dialog = new Microsoft.Win32.OpenFileDialog {
                            Title = "选择离线语音模型包", Filter = "CourseDesk 模型 (*.zip)|*.zip", CheckFileExists = true
                        };
                        string bundled = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, SpeechModel.PackageName);
                        if (File.Exists(bundled))
                        {
                            dialog.InitialDirectory = AppDomain.CurrentDomain.BaseDirectory;
                            dialog.FileName = SpeechModel.PackageName;
                        }
                        if (dialog.ShowDialog(this) != true) return null;
                        modelPack = dialog.FileName;
                    }
                    return await speech.Begin("install", null, modelPack);
                case "speechVerify": return await speech.Begin("verify");
                case "speechRecognize": return await speech.Begin("transcribe", data);
                case "speechStop": speech.Stop(); break;
                case "speechListen": return await Task.Run(() => vault.Listen(data));
                case "open": if (!test) vault.Open(); break;
                case "checkFolder": vault.CheckWritable(); break;
                case "stopLibraryTransfer": libraryCheck?.Cancel(); break;
                case "prepareLibraryTransfer":
                    if (routed || capturing || finishing || channels.Count != 0 || speech.Busy)
                        throw new InvalidOperationException("请先结束录制，暂停转写后再生成迁移校验。");
                    if (vault.PendingCount() != 0)
                        throw new InvalidOperationException("请先核对并处理待补存笔记。换电脑后无法解开当前用户的暂存文件。");
                    using (var transferStop = new CancellationTokenSource())
                    {
                        libraryCheck = transferStop;
                        try
                        {
                            return await Task.Run(() => vault.PrepareTransfer((string)data["folder"], transferStop.Token,
                                progress => Dispatcher.BeginInvoke(new Action(() => Send(progress)))));
                        }
                        catch (OperationCanceledException) { return new { stopped = true }; }
                        catch (Exception) { throw new InvalidOperationException("迁移校验未完成。请核对笔记库位置、读取权限和磁盘空间，再重试。"); }
                        finally { libraryCheck = null; }
                    }
                case "studyInventory": return await Task.Run(() => vault.StudyInventory(data));
                case "writeStudy": return await Task.Run(() => vault.WriteStudy(data));
                case "readStudy": return await Task.Run(() => vault.ReadStudy(data));
                case "deviceState":
                    if (routed || releasing != null && !releasing.IsCompleted) return "inUse";
                    if (test) return "ready";
                    try { return Audio.HasSnapshot() ? "pending" : "ready"; }
                    catch { return "unknown"; }
                case "studyReady":
                    if (test) return "ready";
                    if (routed || capturing || finishing || channels.Count > 0 || Audio.HasSnapshot()) return "blocked";
                    if (await Task.Run(Audio.WeTypeInput) != "idle") return "blocked";
                    try
                    {
                        await recorder.ProbeAsync();
                        await recorder.InspectAsync(true);
                        return "ready";
                    }
                    catch { return "audioOnly"; }
                case "safeForFallback":
                    if (test) return !routed && !capturing;
                    return !routed && !capturing && !finishing && !Audio.HasSnapshot() && await Task.Run(Audio.WeTypeInput) == "idle";
                case "save":
                    string saved = vault.SaveOrKeep((string)data["folder"], (string)data["stem"], (string)data["content"],
                        (bool)data["append"], data.TryGetValue("recovery", out var recovery) ? (string)recovery : null);
                    if (data.TryGetValue("receipt", out var receipt) && receipt is true)
                        return new { path = saved, noteId = vault.LastNoteId };
                    return saved;
                case "pendingNotes": return vault.PendingCount();
                case "retrySave":
                    if (routed) throw new InvalidOperationException("请先结束当前录音。");
                    return vault.RetryOne();
                case "probe": return test ? "虚拟扬声器和麦克风已就绪（模拟）" : await recorder.ProbeAsync();
                case "inspect": return test ? "测试录音笔" : await recorder.InspectAsync();
                case "recover": if (!test && !routed) await recorder.RecoverAsync(); break;
                case "route":
                    if (routed || channels.Count > 0) throw new InvalidOperationException("请先结束当前任务。");
                    CloseCatalogue();
                    Site.IsMuted = true;
                    routed = true;
                    ++lease;
                    if (!test) { SetThreadExecutionState(0x80000001); await recorder.RouteAsync(); }
                    else TestStep("route");
                    break;
                case "start":
                    if (!routed || capturing) throw new InvalidOperationException("录音设备未就绪。");
                    long current = lease;
                    capturedGeneration = generation;
                    capturedPage = Site.Source;
                    if (!Allowed(capturedPage, true)) throw new InvalidOperationException("请先确认课程页面。");
                    CableBackup.Target target = null;
                    if (data.TryGetValue("backup", out var requested) && requested is Map options)
                    {
                        if (String.IsNullOrEmpty(vault.Folder) || !NoteVault.IsCourseFolder(options["folder"] as string) ||
                            !NoteVault.IsCourseFolder(options["stem"] as string))
                            throw new InvalidOperationException("请先选好课程库，检查课名和日期。");
                        target = new CableBackup.Target { Root = vault.Folder, Course = (string)options["folder"], Title = (string)options["stem"] };
                    }
                    if (!test) await recorder.StartAsync(target);
                    else
                    {
                        TestStep("start");
                        if (controlTest && target != null) OpenTestWave(target);
                    }
                    if (lease != current || closing) throw new InvalidOperationException("录音任务已取消。");
                    capturing = true;
                    return new { audioKey = controlTest ? testWave?.Identity : recorder.BackupIdentity };
                case "transfer":
                    if (!capturing || !routed || capturedGeneration != generation || capturedPage != Site.Source)
                        throw new InvalidOperationException("启动期间课程已切换，已停止本节录音。");
                    Site.IsMuted = test;
                    break;
                case "finish":
                    if (!capturing) throw new InvalidOperationException("录音已中断。");
                    Silence();
                    capturing = false;
                    if (!test)
                    {
                        finishing = true;
                        string audioId = recorder.BackupIdentity;
                        Map range = data.TryGetValue("range", out var bound) ? bound as Map : null;
                        try { return await recorder.FinishAsync((bool)data["save"], data.TryGetValue("partial", out var partial) && partial is true,
                            result => vault.ArchiveWave(result.path, audioId, range),
                            range != null && data.TryGetValue("copyOriginal", out var copy) && copy is true); }
                        finally { finishing = false; }
                    }
                    TestStep((bool)data["save"] ? "finish" : "stop");
                    if (controlTest && testWave != null) return EndTestWave(data);
                    return "离线模拟摘要，仅用于测试。";
                case "cancel":
                    if (controlTest) { testWave?.Dispose(); testWave = null; }
                    CloseAudio();
                    var release = Release();
                    CancelLoad();
                    await release;
                    break;
                case "restore": await Release(); break;
                case "sample": return test && lectureRate > 0 || Site.IsDocumentPlayingAudio;
                case "testProgress":
                    if (test && lectureRate > 0) File.AppendAllText(Path.Combine(root, "probe.txt"),
                        DateTime.UtcNow.ToString("O") + " " + data["event"] + " " + data["seconds"] + "\n");
                    break;
                case "snapshot": if (test) await Snapshot(); break;
                case "testBrowserFailure": if (test) BrowserUnavailable(); break;
                case "testVault": if (test) TestVaultRecovery(); break;
                case "testAudio": if (test) TestAudioFiles(); break;
                case "testStatus":
                    if (test) return new { waiting = slowRequests, replied = slowResponses, visible = browser.IsVisible,
                        muted = Site?.IsMuted ?? true, campus = browserArguments.Length > 0 };
                    break;
                case "testDone": if (test) TestDone((bool)data["success"], (string)data["message"]); break;
                default: throw new InvalidOperationException("未知操作。");
            }
            return null;
        }

        private async void Interrupt(string reason)
        {
            if (closing) return;
            var release = Release();
            CancelLoad();
            Send(new { type = "interrupt", error = reason });
            try { await release; }
            catch (Exception e) { Send(new { type = "interrupt", error = e.Message }); }
        }

        private void Silence()
        {
            try { if (Site != null) Site.IsMuted = true; }
            catch (Exception) when (browserFaulted || closing) { /* The player process has exited. */ }
        }

        private Task Release()
        {
            ++lease;
            capturing = false;
            try { if (Site != null) Site.IsMuted = true; } catch (Exception) { /* Restore even if the browser crashed. */ }
            if (releasing != null && !releasing.IsCompleted) return releasing;
            if (!routed) return Task.CompletedTask;
            return releasing = ReleaseDevices();
        }

        private async Task ReleaseDevices()
        {
            try
            {
                if (!test) await recorder.RestoreAsync(); else TestStep("restore");
            }
            finally { routed = false; if (!test) SetThreadExecutionState(0x80000000); }
        }
    }
}
