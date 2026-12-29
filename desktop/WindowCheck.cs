using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Controls;

namespace CourseDesk
{
    // Some display drivers terminate the process during WPF's first layout,
    // even before the Loaded event. Never try to catch a native crash in WPF.
    internal static class WindowCheck
    {
        [DllImport("kernel32.dll")] private static extern uint SetErrorMode(uint mode);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int MessageBoxW(IntPtr owner, string text, string title, uint flags);

        // This is a probe threshold, not a restriction on install paths.
        internal static bool LongPath => Encoding.UTF8.GetByteCount(typeof(WindowCheck).Assembly.Location) >= 240;

        internal static int Probe()
        {
            SetErrorMode(0x0001 | 0x0002 | 0x8000);
            try
            {
                var app = new Application();
                var window = new Window { ShowInTaskbar = false, ShowActivated = false };
                var button = new Button { Visibility = Visibility.Collapsed };
                window.Content = button;
                window.Measure(new Size(320, 220));
                GC.KeepAlive(app);
                return 0;
            }
            catch { return 1; }
        }

        internal static string RunChild(string argument, Func<int,string> decode)
        {
            try
            {
                var start = new ProcessStartInfo(typeof(WindowCheck).Assembly.Location, argument) {
                    WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory, UseShellExecute = false, CreateNoWindow = true
                };
                using (var child = Process.Start(start))
                {
                    if (child == null) return "blocked";
                    if (!child.WaitForExit(12000))
                    {
                        try { child.Kill(); } catch { }
                        return "timeout";
                    }
                    return decode(child.ExitCode);
                }
            }
            catch { return "blocked"; }
        }

        internal static string Check() => RunChild("--check-window", code => code == 0 ? "ready" : "failed");
        internal static string Advice => "工作台窗口未能初始化。请先把程序 ZIP 完整解压到层级较浅、名称较短的新目录，再双击「检查运行环境.cmd」。" +
            "保留原笔记库和旧目录。仍然失败时，请核对 Windows 和显示驱动，或打开「开始使用.html」查看安装问题。";

        // A native message box does not need the WPF subsystem that just failed.
        internal static void Explain() => MessageBoxW(IntPtr.Zero, Advice, "课程工作台 · 窗口检查", 0x30);
    }
}
