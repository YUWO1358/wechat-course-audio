using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;

// One operation per native messaging process. No URL, title, path or coordinates
// are accepted from the browser. Only interact with WeType's own recorder window.
internal static partial class Program
{
    [StructLayout(LayoutKind.Sequential)] struct Point32 { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect32 { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect32 rect);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int command);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr h, StringBuilder title, int max);
    delegate bool WindowCallback(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr arg);
    [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, Point32 point, uint flags);
    [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref Point32 point, uint count);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

    const string Minimized = "微信输入法 AI 录音笔已最小化，请还原窗口后重试。";
    const string MissingWindow = "未找到微信输入法 AI 录音笔窗口，请打开录音笔后重试。";

    static IntPtr Recorder(bool includeMinimized = false)
    {
        var matches = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr _)
        {
            if (!IsWindowVisible(h)) return true;
            var title = new StringBuilder(64);
            GetWindowText(h, title, 64);
            if (title.ToString() != "录音笔" && title.ToString() != "AI 录音笔") return true;
            int pid;
            GetWindowThreadProcessId(h, out pid);
            using (var app = Process.GetProcessById(pid))
            {
                if (app.ProcessName != "wetype_update") return true;
                string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tencent", "WeType") + "\\";
                if (app.MainModule.FileName.StartsWith(root, StringComparison.OrdinalIgnoreCase)) matches.Add(h);
            }
            return true;
        }, IntPtr.Zero);
        if (matches.Count > 1) throw new Exception("找到多个微信录音笔窗口，请只保留一个。");
        if (matches.Count == 0) return IntPtr.Zero;
        if (!includeMinimized && IsIconic(matches[0])) throw new Exception(Minimized);
        return matches[0];
    }

    // The native sidebar is not part of the embedded document's accessibility tree.
    // Only the top-left toolbar is sent to the local Windows OCR engine, never to disk.
    static Point32? StartButton(IntPtr h)
    {
        Rect32 r;
        if (!GetClientRect(h, out r) || r.Right < 300 || r.Bottom < 200) return null;
        // PrintWindow uses physical pixels. At 200% scaling the button crop
        // reaches past y=220 and the full header is wider than 480 pixels.
        int w = Math.Min(r.Right / 2, 800), height = Math.Min(r.Bottom / 3, 390);
        using (var bmp = new Bitmap(w, height, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                IntPtr dc = g.GetHdc();
                try { if (!PrintWindow(h, dc, 3)) return null; }
                finally { g.ReleaseHdc(dc); }
            }
            return StartLabel(bmp);
        }
    }

    // Only measure a continuous turquoise run in the sidebar. Green icons
    // in the adjacent document must not stretch the header across the window.
    static Rectangle RecorderHeader(Bitmap bmp)
    {
        var best = Rectangle.Empty;
        int limit = Math.Min(800, bmp.Width);
        for (int y = 5; y < Math.Min(170, bmp.Height); y += 2)
        {
            int left = -1;
            for (int x = 0; x <= limit; x += 2)
            {
                if (x < limit)
                {
                    Color c = bmp.GetPixel(x, y);
                    if (c.G >= 160 && c.B >= 105 && c.G - c.R >= 75)
                    {
                        if (left < 0) left = x;
                        continue;
                    }
                }
                if (left >= 0 && left < 120 && x - left >= 130 && x - left > best.Width)
                    best = new Rectangle(left, y, x - left, 1);
                left = -1;
            }
        }
        return best;
    }

    static Point32? StartLabel(Bitmap bmp)
    {
        Rectangle bounds = RecorderHeader(bmp);
        if (bounds.IsEmpty) return null;
        int unit = bounds.Width;
        // The icon ends just before the label. At 100% scaling its right
        // edge used to be read as a fifth character. Keep the whole label.
        var roi = new Rectangle(bounds.Left + unit * 43 / 100, bounds.Top + unit * 17 / 100,
            unit * 32 / 100, unit * 20 / 100);
        if (roi.Bottom > bmp.Height || roi.Right > bmp.Width) return null;
        using (var label = bmp.Clone(roi, PixelFormat.Format32bppRgb))
        {
            // Small green glyphs lose strokes when thresholded before
            // upscaling. Preserve antialiasing in a monochrome first pass.
            int white = 0;
            for (int x = 0; x < label.Width; x++)
            for (int y = 0; y < label.Height; y++)
            {
                Color c = label.GetPixel(x, y);
                if (White(c)) white++;
                int v = c.G > c.R + 8 ? c.R : 255;
                label.SetPixel(x, y, Color.FromArgb(v, v, v));
            }
            if (white < roi.Width * roi.Height / 3) return null;
            foreach (int scale in new[] { 3, 4 })
            {
                Point32? match = MatchStartLabel(label, scale, roi);
                if (match.HasValue) return match;
            }
            // Retain the high-contrast pass for larger display scales.
            for (int x = 0; x < label.Width; x++)
            for (int y = 0; y < label.Height; y++)
            {
                Color c = bmp.GetPixel(x + roi.X, y + roi.Y);
                label.SetPixel(x, y, c.R < 175 && c.G < 210 && c.G-c.R > 25 ? Color.Black : Color.White);
            }
            return MatchStartLabel(label, 4, roi);
        }
    }

    static Point32? MatchStartLabel(Bitmap label, int scale, Rectangle roi)
    {
        var result = Recognize(label, scale);
        if (result.Lines.Count != 1 || Regex.Replace(result.Lines[0].Text, @"\s", "") != "开始录音") return null;
        var words = result.Lines[0].Words;
        if (words.Count == 0) return null;
        int centerX = (int)((words.First().BoundingRect.Left + words.Last().BoundingRect.Right) / (2 * scale));
        int centerY = (int)((words.First().BoundingRect.Top + words.First().BoundingRect.Bottom) / (2 * scale));
        if (centerX < 1 || centerY < 1 || centerX >= roi.Width || centerY >= roi.Height) return null;
        return new Point32 { X = centerX + roi.Left, Y = centerY + roi.Top };
    }

    static OcrResult Recognize(Bitmap label, int scale)
    {
        using (var enlarged = new Bitmap(label, label.Width * scale, label.Height * scale))
        using (var input = new SoftwareBitmap(BitmapPixelFormat.Bgra8, enlarged.Width, enlarged.Height, BitmapAlphaMode.Ignore))
        {
            var bits = enlarged.LockBits(new Rectangle(0, 0, enlarged.Width, enlarged.Height),
                ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            byte[] data = new byte[bits.Stride * bits.Height];
            try { Marshal.Copy(bits.Scan0, data, 0, data.Length); }
            finally { enlarged.UnlockBits(bits); }
            input.CopyFromBuffer(data.AsBuffer());
            var engine = OcrEngine.TryCreateFromLanguage(new Windows.Globalization.Language("zh-Hans-CN"));
            if (engine == null) throw new Exception("Windows 缺少简体中文文字识别组件，请手动开始录音。");
            return engine.RecognizeAsync(input).AsTask().GetAwaiter().GetResult();
        }
    }

    static void ClickRecorder(IntPtr window, Point32 point, string session = null)
    {
        if (Audio.Check() != (session == null ? "ready" : "recording")
            || (session != null && Audio.Session != session) || Recorder() != window)
            throw new Exception("录音笔或设备状态已变化，已取消操作。");
        ClickOwnedControl(window, point);
    }

    static void ClickOwnedControl(IntPtr window, Point32 point)
    {
        int owner;
        if (GetWindowThreadProcessId(window, out owner) == 0 || owner <= 0)
            throw new Exception("录音笔窗口已关闭，请重新打开。");
        var target = window;
        for (int i = 0; i < 12; i++)
        {
            IntPtr child = ChildWindowFromPointEx(target, point, 7);
            if (child == IntPtr.Zero || child == target) break;
            int pid;
            GetWindowThreadProcessId(child, out pid);
            if (pid != owner) throw new Exception("录音控件无法确认，请检查微信录音笔。");
            MapWindowPoints(target, child, ref point, 1);
            target = child;
        }
        var pos = new IntPtr((point.Y << 16) | (point.X & 65535));
        if (!PostMessage(target, 0x0201, new IntPtr(1), pos) || !PostMessage(target, 0x0202, IntPtr.Zero, pos))
            throw new Exception("未能操作录音笔，请检查微信录音笔。");
    }

    static readonly JavaScriptSerializer json = new JavaScriptSerializer();

    static string ReadAction(BinaryReader input)
    {
        bool speakers;
        return ReadAction(input, out speakers);
    }

    static string ReadAction(BinaryReader input, out bool speakers)
    {
        int size = input.ReadInt32();
        if (size < 1 || size > 256) throw new Exception("请求长度不正确。");
        var request = json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(input.ReadBytes(size)));
        object value;
        speakers = request.TryGetValue("speakers", out value) && value is bool && (bool)value;
        return request["action"] as string;
    }

    static void Reply(BinaryWriter output, object result)
    {
        byte[] response = Encoding.UTF8.GetBytes(json.Serialize(result));
        output.Write(response.Length);
        output.Write(response);
        output.Flush();
    }

    static int Remaining(Stopwatch timer, int limit)
    {
        return (int)Math.Max(0L, limit - timer.ElapsedMilliseconds);
    }

    // PrintWindow, OCR and Core Audio can block. Only read-only probes run
    // on the worker thread, so a timed-out operation can never send a click.
    static T Probe<T>(Func<T> read, int milliseconds)
    {
        if (milliseconds <= 0) return default(T);
        var task = Task.Run(read);
        if (Task.WaitAny(new Task[] { task }, milliseconds) < 0) return default(T);
        return task.GetAwaiter().GetResult();
    }

    static bool SameButton(Point32 first, Point32? next)
    {
        return next.HasValue && Math.Abs(first.X - next.Value.X) <= 3 && Math.Abs(first.Y - next.Value.Y) <= 3;
    }

    static DateTime StartRecording(IntPtr window, Point32 point, BinaryReader input, BinaryWriter output)
    {
        DateTime started;
        Reply(output, new { state = "confirm" });
        var approval = Task.Run(() => ReadAction(input));
        if (Task.WaitAny(new Task[] { approval }, 4000) < 0)
            throw new Exception("浏览器确认课程超时，未点击「开始录音」。");
        if (approval.Status != TaskStatus.RanToCompletion || approval.Result != "confirm")
            throw new Exception("课程启动已取消，未点击「开始录音」。");

        // Revalidate after the browser's potentially slow player check. Leave
        // the search loop before requesting consent, even if the click fails.
        try
        {
            if (Recorder() != window) throw new Exception("录音笔窗口已切换。");
            var latest = Probe(() => StartButton(window), 2000);
            if (!SameButton(point, latest)) throw new Exception("「开始录音」按钮已变化或无法识别，未点击。");
            started = DateTime.Now;
            ClickRecorder(window, latest.Value);
        }
        catch (Exception error)
        {
            throw new Exception("浏览器已确认课程，微信录音笔启动失败。" + error.Message);
        }

        var timer = Stopwatch.StartNew();
        while (Remaining(timer, 7000) > 0)
        {
            Thread.Sleep(Math.Min(250, Remaining(timer, 7000)));
            string state;
            try { state = Probe(Audio.Check, Remaining(timer, 7000)); }
            catch (Exception error)
            {
                throw new Exception("已点击「开始录音」，核验微信录音失败。" + error.Message);
            }
            if (state == "recording") return started;
            if (state == null) break;
        }
        throw new Exception("已点击「开始录音」，7 秒内未检测到微信从 CABLE Output 录音，请查看录音笔。");
    }

    static object Run(string action, BinaryReader input, BinaryWriter output)
    {
#if COURSE_DESKTOP
        bool openOnly = action == "openRecorder";
#else
        const bool openOnly = false;
#endif
        bool inspect = action == "inspect" || openOnly;
        if (action != "check" && action != "start" && !inspect && action != "lesson") throw new Exception("未知操作。");
        if (!inspect)
        {
            string current = Audio.Check();
            if (action == "check") return new { state = current };
            if (current == "recording") throw new Exception("微信已有录音，请先结束原录音。");
        }
        var timer = Stopwatch.StartNew();
        int limit = openOnly ? 9500 : inspect ? 6500 : 12000;
        IntPtr initial = Recorder(true);
        if (initial == IntPtr.Zero || IsIconic(initial))
        {
            if (action == "inspect") throw new Exception(initial == IntPtr.Zero ? MissingWindow : Minimized);
            // Only restore the unique, validated recorder. The desktop
            // open-only operation exits at inspection and never starts audio.
            if (initial != IntPtr.Zero && Recorder(true) == initial && IsIconic(initial))
                ShowWindowAsync(initial, 9); // SW_RESTORE
            else if (initial == IntPtr.Zero)
            {
                try { Process.Start(new ProcessStartInfo("wetype://voiceRecorder") { UseShellExecute = true }); }
                catch (System.ComponentModel.Win32Exception)
                {
                    throw new Exception("未能打开微信输入法 AI 录音笔，请手动打开后重试。");
                }
            }
        }
        while (Remaining(timer, limit) > 0)
        {
            IntPtr window = Recorder(true);
            if (window != IntPtr.Zero && !IsIconic(window))
            {
                var point = Probe(() => StartButton(window), Remaining(timer, limit));
                if (point.HasValue)
                {
                    if (inspect) return new { state = "found" };
                    var confirmed = Probe(() => StartButton(window), Remaining(timer, limit));
                    if (SameButton(point.Value, confirmed) && Recorder() == window)
                    {
                        var started = StartRecording(window, confirmed.Value, input, output);
                        if (action == "lesson") return MonitorLesson(window, Audio.Session, started, input, output);
                        return new { state = "recording" };
                    }
                }
            }
            Thread.Sleep(Math.Min(350, Remaining(timer, limit)));
        }
        if (Recorder() == IntPtr.Zero) throw new Exception(MissingWindow);
        throw new Exception("已找到微信录音笔窗口，未能稳定识别唯一的「开始录音」按钮，请确认按钮可见。");
    }

    // The device port lives across all lessons. The recorder uses its own
    // mutex, so ending one recording does not release the device defaults.
    static object Devices(string action, bool speakers, BinaryReader input, BinaryWriter output, string speakerName = null)
    {
        using (var gate = new Mutex(false, @"Local\WeChatCourseAudio.Devices"))
        {
            try
            {
                if (!gate.WaitOne(0)) throw new Exception("另一个任务正在使用虚拟设备，请先结束该任务。");
            }
            catch (AbandonedMutexException) { /* We own it now. Recover before switching again. */ }
            try
            {
                if (action == "recover") Audio.Recover();
#if COURSE_DESKTOP
                else if (action == "recoverInput") Audio.Recover(true);
#endif
                else if (action == "resetInput") Audio.ResetInput(speakerName);
                else
                {
                    using (var lease = Audio.Route(speakers))
                    {
                        Reply(output, new { state = "routed" });
                        string release = ReadAction(input);
#if COURSE_DESKTOP
                        // EOF, cancellation or an unconfirmed stop must leave
                        // capture on CABLE even if WeType is briefly suspended.
                        if (release == "restore") lease.PermitInput = true;
                        else if (release != "holdInput") throw new Exception("已取消设备切换。");
#else
                        if (release != "restore") throw new Exception("已取消设备切换。");
#endif
                    }
                }
                return new { state = "restored" };
            }
            finally { gate.ReleaseMutex(); }
        }
    }

    static void Main(string[] args)
    {
        SetProcessDPIAware();
        var input = new BinaryReader(Console.OpenStandardInput());
        var output = new BinaryWriter(Console.OpenStandardOutput());
        object result;
        try
        {
#if COURSE_DESKTOP
            if (args.Length != 1 || args[0] != "desktop")
                throw new Exception("请从桌面端启动。");
#else
            if ((args.Length == 1 && (args[0] == "--devices" || args[0] == "--restore-microphone"))
                || (args.Length == 2 && args[0] == "--restore-defaults"))
            {
                // Local maintenance only. The extension never receives hardware names
                // or an operation to set a physical microphone.
                if (args[0] != "--devices") Devices("resetInput", false, input, output, args.Length == 2 ? args[1] : null);
                Console.OutputEncoding = new UTF8Encoding(false);
                Console.WriteLine(json.Serialize(Audio.Defaults()));
                return;
            }
            if (args.Length == 0 || !Regex.IsMatch(args[0], @"^chrome-extension://[a-p]{32}/$"))
                throw new Exception("请从扩展启动。");
#endif
            bool speakers;
            var action = ReadAction(input, out speakers);
            bool devices = action == "route" || action == "recover";
#if COURSE_DESKTOP
            devices = devices || action == "recoverInput";
#endif
            if (devices)
                result = Devices(action, speakers, input, output);
            else
            using (var gate = new Mutex(false, @"Local\WeChatCourseAudio.Recorder"))
            {
                if (!gate.WaitOne(0)) throw new Exception("录音助手正在处理上次操作。");
                try
                {
                    if (action == "probe") result = new { state = Audio.CanRoute(speakers) };
                    else result = Run(action, input, output);
                }
                finally { gate.ReleaseMutex(); }
            }
        }
        catch (Exception e)
        {
            if (args.Length > 0 && args[0].StartsWith("--"))
            {
                Console.Error.WriteLine(e.Message);
                Environment.ExitCode = 1;
                return;
            }
            result = new { state = "error", message = e.Message };
        }
        try { Reply(output, result); }
        catch (IOException) { /* The browser already closed the port. */ }
    }
}
