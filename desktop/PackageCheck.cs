using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using System.Windows;
using System.Windows.Controls;

namespace CourseDesk
{
    // Keep this path independent of WebView2, native audio, the user profile and
    // the current working directory. A broken UI must not break its diagnostic.
    internal static class PackageCheck
    {
        private const string IndexName = "PackageFiles.json";
        private const string Edge = @"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
        private static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
        private static readonly Dictionary<string, string[]> Layout = LoadLayout();

        private static Dictionary<string, string[]> LoadLayout()
        {
            using (var reader = new StreamReader(typeof(PackageCheck).Assembly.GetManifestResourceStream("CourseDesk.package-layout.json")))
                return new JavaScriptSerializer().Deserialize<Dictionary<string, string[]>>(reader.ReadToEnd());
        }

        private static string RegistryValue(string path, string name, RegistryView view = RegistryView.Registry64,
            RegistryHive hive = RegistryHive.LocalMachine)
        {
            try
            {
                using (var origin = RegistryKey.OpenBaseKey(hive, view))
                using (var key = origin.OpenSubKey(path))
                    return key?.GetValue(name)?.ToString() ?? "";
            }
            catch { return ""; }
        }

        private static bool HasWebView()
        {
            foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
                foreach (var view in new[] { RegistryView.Registry32, RegistryView.Registry64 })
                    if (Version.TryParse(RegistryValue(Edge, "pv", view, hive), out var pv) && pv.Major > 0) return true;
            return false;
        }

        // Only ever pass compile-time names, never names supplied by a manifest.
        private static string LocalFile(string name)
        {
            string path = Root;
            foreach (var part in name.Split('/'))
            {
                path = Path.Combine(path, part);
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("Linked package component.");
            }
            return path;
        }
        internal static string MissingStartupFile()
        {
            foreach (var name in Layout["startup"])
            {
                try { if (new FileInfo(LocalFile(name)).Length > 0) continue; }
                catch { }
                return name;
            }
            return null;
        }

        internal sealed class Report
        {
            public string Version { get; set; }
            public bool Windows64 { get; set; }
            public bool Running64 { get; set; }
            public string Architecture { get; set; }
            public int WindowsBuild { get; set; }
            public bool Framework48OrLater { get; set; }
            public bool WebView2Detected { get; set; }
            public bool VisualCppX64Registered { get; set; }
            public string WindowRuntime { get; set; }
            public string SpeechRuntime { get; set; }
            public string ParallelAdvice { get; set; } = "notTested";
            public int FilesChecked { get; set; }
            public string Edition { get; set; } = "unknown";
            public string InventoryIssue { get; set; } = "";
            public List<string> MissingOrChanged { get; } = new List<string>();
            public bool FilesMatch => FilesChecked > 0 && InventoryIssue.Length == 0 && MissingOrChanged.Count == 0;
            public string Summary { get; set; }
        }

        private static bool Matches(string name, string expected)
        {
            try
            {
                using (var file = File.OpenRead(LocalFile(name)))
                using (var sha = new SHA256Cng())
                    return file.Length > 0 && String.Equals(BitConverter.ToString(sha.ComputeHash(file)).Replace("-", ""),
                        expected, StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }
        private static string DeclaredEdition()
        {
            // The independent first line of metadata keeps a truncated
            // offline inventory from accidentally passing as a smaller kit.
            try
            {
                using (var reader = File.OpenText(LocalFile("开始使用.html")))
                {
                    var buffer = new char[512];
                    string prefix = new string(buffer, 0, reader.ReadBlock(buffer, 0, buffer.Length));
                    return Regex.Match(prefix, "name=\"coursedesk-edition\" content=\"(desktop|guided|offline)\"").Groups[1].Value;
                }
            }
            catch { return ""; }
        }

        private static void CheckFiles(Report result)
        {
            var hashes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var required = Layout["startup"].Concat(Layout["extras"]).ToList();
            string declared = DeclaredEdition();
            bool offline = declared == "offline", guided = declared == "guided";
            result.InventoryIssue = "missing";
            try
            {
                var file = new FileInfo(LocalFile(IndexName));
                result.InventoryIssue = "malformed";
                if (file.Length == 0 || file.Length > 262144) return;
                var json = new JavaScriptSerializer { MaxJsonLength = 262144, RecursionLimit = 8 };
                var rows = json.Deserialize<Dictionary<string, object>[]>(File.ReadAllText(file.FullName));
                if (rows == null) return;
                foreach (var row in rows)
                {
                    if (row == null || !row.TryGetValue("name", out var key) || !(key is string name)
                        || !row.TryGetValue("sha256", out var value) || !(value is string hash)
                        || !Regex.IsMatch(hash, @"^[a-fA-F0-9]{64}\z")) return;
                    if (hashes.ContainsKey(name)) { result.InventoryIssue = "duplicate"; return; }
                    if (Layout["offline"][0] == name) offline = true;
                    else if (Layout["offline"].Contains(name)) guided = true;
                    else if (!required.Contains(name)) { result.InventoryIssue = "unexpected"; return; }
                    hashes.Add(name, hash);
                }
            }
            catch { return; }
            if (offline) required.AddRange(Layout["offline"]);
            else if (guided) required.AddRange(Layout["offline"].Skip(1));
            result.Edition = offline ? "offline" : guided ? "guided" : "desktop";
            result.InventoryIssue = hashes.Count != required.Count ? "incomplete" :
                declared != "" && declared != result.Edition ? "malformed" : "";
            foreach (var name in required)
            {
                if (hashes.TryGetValue(name, out var expected))
                {
                    result.FilesChecked++;
                    if (Matches(name, expected)) continue;
                }
                result.MissingOrChanged.Add(name);
            }
        }

        internal static Report Inspect()
        {
            int.TryParse(RegistryValue(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber"), out var build);
            int.TryParse(RegistryValue(@"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full", "Release"), out var framework);
            var cpu = RegistryValue(@"SYSTEM\CurrentControlSet\Control\Session Manager\Environment", "PROCESSOR_ARCHITECTURE");
            var result = new Report {
                Version = FileVersionInfo.GetVersionInfo(typeof(PackageCheck).Assembly.Location).ProductVersion,
                Windows64 = Environment.Is64BitOperatingSystem, Running64 = Environment.Is64BitProcess,
                Architecture = cpu == "AMD64" || cpu == "ARM64" || cpu == "x86" ? cpu : "unknown",
                WindowsBuild = build, Framework48OrLater = framework >= 528040, WebView2Detected = HasWebView(),
                VisualCppX64Registered = RegistryValue(@"SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64", "Installed") == "1"
            };
            CheckFiles(result);
            if (result.Edition == "unknown") result.MissingOrChanged.Add(IndexName);
            result.WindowRuntime = WindowCheck.Check();
            result.SpeechRuntime = result.FilesMatch ? SpeechRuntimeCheck.Check() : "skipped";
            if (result.SpeechRuntime == "ready")
                result.ParallelAdvice = SpeechService.CanStartDual ? "dualOptional" : "single";
            result.Summary = Summary(result);
            return result;
        }

        private static string Summary(Report r)
        {
            var parts = new List<string> {
                "CourseDesk " + r.Version + "   ·   Windows " + (r.WindowsBuild > 0 ? r.WindowsBuild.ToString() : "版本待核对") + "   ·   " + r.Architecture,
                "安装文件　" + (r.FilesMatch ? "已核对 " + r.FilesChecked + " 项，文件与清单一致" :
                    r.InventoryIssue.Length > 0 ? "清单缺失、不完整或格式异常" : "有文件缺失、损坏或无法读取"),
                ".NET Framework 4.8 或更高　" + (r.Framework48OrLater ? "已检测到" : "未检测到"),
                "窗口初始化　" + (r.WindowRuntime == "ready" ? "通过" : r.WindowRuntime == "failed" ? "失败" : "未验证"),
                "WebView2 运行时　" + (r.WebView2Detected ? "已检测到" : "未检测到注册信息"),
                "VC++ x64 运行库　" + (r.VisualCppX64Registered ? "已检测到" : "未检测到注册信息"),
                "本地识别引擎　" + SpeechRuntimeCheck.Describe(r.SpeechRuntime)
            };
            if (r.WindowRuntime == "failed") parts.Add(WindowCheck.Advice);
            if (r.ParallelAdvice != "notTested") parts.Add("本地转写建议　" +
                (r.ParallelAdvice == "dualOptional" ? "可试双路。默认单路，实际速度与音频和电脑负载有关。" :
                    "建议单路。双路需至少 4 个逻辑处理器和 8 GiB 可用内存。"));
            if (r.MissingOrChanged.Count > 0)
                parts.Add("需核对　" + String.Join("、", r.MissingOrChanged.Take(4)) +
                    (r.MissingOrChanged.Count > 4 ? " 等 " + r.MissingOrChanged.Count + " 项" : ""));
            if (!r.FilesMatch) parts.Add("请核对下载包校验值，完整解压到新目录，保留旧版和原笔记库。");
            if (!r.Windows64 || (r.WindowsBuild > 0 && r.WindowsBuild < 10240) || r.Architecture == "ARM64")
                parts.Add("本包面向 Windows 10/11 x64。在其他架构上请先核对兼容性。");
            if (!r.Framework48OrLater || !r.WebView2Detected)
                parts.Add("若工作台无法启动，请按「开始使用.html」核对缺少的组件。");
            if (!r.VisualCppX64Registered && r.SpeechRuntime != "ready")
                parts.Add("若本地识别无法加载，再检查 VC++ x64 运行库。");
            parts.Add("只读检查不测试账号、网络、实际录音或转写效果。");
            return String.Join(Environment.NewLine, parts);
        }

        private static string SupportPrompt(Report r)
        {
            // Mirror diagnosticFacts in ui/prompts.js, never serialize Summary,
            // raw exception messages or file / course names into the prompt.
            string facts = new JavaScriptSerializer().Serialize(new {
                r.Version, r.Architecture, r.Edition, r.WindowRuntime, r.SpeechRuntime, r.ParallelAdvice, r.InventoryIssue, r.Windows64, r.Running64,
                r.Framework48OrLater, r.WebView2Detected, r.VisualCppX64Registered, r.FilesMatch, r.WindowsBuild,
                r.FilesChecked, ProblemCount = r.MissingOrChanged.Count
            });
            using (var reader = new StreamReader(typeof(PackageCheck).Assembly.GetManifestResourceStream("CourseDesk.support.txt")))
                return reader.ReadToEnd().Replace("__COURSEDESK_REPORT__", facts);
        }

        private static Window CheckDialog(Report result)
        {
            var area = SystemParameters.WorkArea;
            var window = new Window {
                Title = "课程工作台 · 检查运行环境", WindowStartupLocation = WindowStartupLocation.CenterScreen,
                Width = Math.Min(680, area.Width), Height = Math.Min(530, area.Height),
                MinWidth = Math.Min(390, area.Width), MinHeight = Math.Min(300, area.Height),
                FontFamily = new System.Windows.Media.FontFamily("Microsoft YaHei UI, Segoe UI"), FontSize = 14
            };
            var root = new DockPanel { Margin = new Thickness(18), LastChildFill = true };
            var title = new TextBlock { Text = "当前电脑的检查结果", FontWeight = FontWeights.SemiBold,
                FontSize = 19, Margin = new Thickness(0, 0, 0, 10) };
            const string privacy = "排障提示词只含版本、系统、组件状态、转写建议和校验统计。";
            var info = new TextBlock { Text = privacy,
                TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 10) };
            var box = new TextBox {
                Text = result.Summary, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, Padding = new Thickness(10),
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
            };
            TextBlock.SetLineHeight(box, 24);
            var buttons = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right };
            Func<string,Button> button = label => new Button { Content = label, MinHeight = 33,
                Padding = new Thickness(12, 4, 12, 4), Margin = new Thickness(5, 3, 0, 0) };
            var preview = button("预览排障提示词");
            var copy = button("复制完整提示词");
            var close = button("关闭");
            copy.Visibility = Visibility.Collapsed;
            bool showing = false;
            preview.Click += (o, e) =>
            {
                showing = !showing;
                preview.Content = showing ? "返回结果" : "预览排障提示词";
                title.Text = showing ? "给 AI 的排障提示词" : "当前电脑的检查结果";
                info.Text = showing ? "请先核对内容。点击复制只写入本机剪贴板，请自行粘贴给可信的 AI。" :
                    privacy;
                box.Text = showing ? SupportPrompt(result) : result.Summary;
                box.ScrollToHome();
                copy.Visibility = showing ? Visibility.Visible : Visibility.Collapsed;
            };
            copy.Click += (o, e) =>
            {
                if (!showing) return;
                try { Clipboard.SetText(box.Text); info.Text = "已复制。请在自己的 AI 客户端中粘贴。"; }
                catch { box.Focus(); box.SelectAll(); info.Text = "已选中全文，请按 Ctrl+C 手动复制。"; }
            };
            close.IsCancel = true;
            close.Click += (o, e) => window.Close();
            buttons.Children.Add(preview); buttons.Children.Add(copy); buttons.Children.Add(close);
            DockPanel.SetDock(title, Dock.Top);
            DockPanel.SetDock(buttons, Dock.Bottom);
            DockPanel.SetDock(info, Dock.Bottom);
            root.Children.Add(title); root.Children.Add(buttons); root.Children.Add(info); root.Children.Add(box);
            window.Content = root;
            return window;
        }

        internal static int Run(string mode)
        {
            var result = Inspect();
            if (mode == "--diagnose-json")
            {
                using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
                    output.WriteLine(Regex.Replace(new JavaScriptSerializer().Serialize(result),
                        @"[^\x00-\x7f]", m => @"\u" + ((int)m.Value[0]).ToString("x4")));
            }
            else if (mode == "--diagnose-prompt")
            {
                using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
                    output.WriteLine(SupportPrompt(result));
            }
            else if (result.WindowRuntime == "failed") WindowCheck.Explain();
            else CheckDialog(result).ShowDialog();
            return 0;
        }
    }
}
