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
internal static class Program
{
    [StructLayout(LayoutKind.Sequential)] struct Point32 { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect32 { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect32 rect);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr h, StringBuilder title, int max);
    delegate bool WindowCallback(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr arg);
    [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, Point32 point, uint flags);
    [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref Point32 point, uint count);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

    static IntPtr Recorder()
    {
        var matches = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr _)
        {
            if (!IsWindowVisible(h) || IsIconic(h)) return true;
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
        return matches.Count == 1 ? matches[0] : IntPtr.Zero;
    }

    // The native sidebar is not part of the embedded document's accessibility tree.
    // Only the top-left toolbar is sent to the local Windows OCR engine, never to disk.
    static Point32? StartButton(IntPtr h)
    {
        Rect32 r;
        if (!GetClientRect(h, out r) || r.Right < 300 || r.Bottom < 200) return null;
        int w = Math.Min(r.Right / 2, 480), height = Math.Min(r.Bottom / 3, 210);
        using (var bmp = new Bitmap(w, height, PixelFormat.Format32bppRgb))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                IntPtr dc = g.GetHdc();
                try { if (!PrintWindow(h, dc, 3)) return null; }
                finally { g.ReleaseHdc(dc); }
            }
            // Isolate the white button in the turquoise header. On high-DPI
            // displays the microphone icon can otherwise merge with the text.
            var bounds = new Rectangle();
            for (int y = 8; y < height; y++)
            {
                int left = -1, right = -1, count = 0;
                for (int x = 0; x < w; x += 2)
                {
                    Color c = bmp.GetPixel(x, y);
                    if (c.G < 160 || c.B < 105 || c.G - c.R < 75) continue;
                    if (left < 0) left = x;
                    right = x;
                    count++;
                }
                if (count > 55 && right-left > bounds.Width)
                    bounds = new Rectangle(left, y, right - left, 1);
            }
            if (bounds.Width < 130) return null;
            int unit = bounds.Width;
            int top = bounds.Top + unit * 17 / 100;
            var roi = new Rectangle(bounds.Left + unit * 40 / 100, top, unit * 37 / 100, unit * 20 / 100);
            if (roi.Bottom > height) return null;
            using (var label = bmp.Clone(roi, PixelFormat.Format32bppRgb))
            {
                for (int x = 0; x < label.Width; x++)
                for (int y = 0; y < label.Height; y++)
                {
                    Color c = label.GetPixel(x, y);
                    label.SetPixel(x, y, c.R < 175 && c.G < 210 && c.G-c.R > 25 ? Color.Black : Color.White);
                }
                const int scale = 4;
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
                    var result = engine.RecognizeAsync(input).AsTask().GetAwaiter().GetResult();
                    var lines = result.Lines.Where(l => Regex.Replace(l.Text, @"\s", "").TrimStart('♩', '♪') == "开始录音").ToArray();
                    if (lines.Length != 1) return null;
                    var words = lines[0].Words;
                    int x = (int)((words.First().BoundingRect.Left + words.Last().BoundingRect.Right) / (2 * scale));
                    int y = (int)((words.First().BoundingRect.Top + words.First().BoundingRect.Bottom) / (2 * scale));
                    if (x < 1 || y < 1 || x >= roi.Width || y >= roi.Height) return null;
                    return new Point32 { X = x + roi.Left, Y = y + roi.Top };
                }
            }
        }
    }

    static void ClickStart(IntPtr window, Point32 point)
    {
        if (Recorder() != window || Audio.Check() != "ready") throw new Exception("录音笔或设备状态已变化，未重复启动。");
        int owner;
        GetWindowThreadProcessId(window, out owner);
        var target = window;
        for (int i = 0; i < 12; i++)
        {
            IntPtr child = ChildWindowFromPointEx(target, point, 7);
            if (child == IntPtr.Zero || child == target) break;
            int pid;
            GetWindowThreadProcessId(child, out pid);
            if (pid != owner) throw new Exception("录音控件无法确认，请手动开始录音。");
            MapWindowPoints(target, child, ref point, 1);
            target = child;
        }
        var pos = new IntPtr((point.Y << 16) | (point.X & 65535));
        if (!PostMessage(target, 0x0201, new IntPtr(1), pos) || !PostMessage(target, 0x0202, IntPtr.Zero, pos))
            throw new Exception("未能操作录音笔，请手动开始录音。");
    }

    static readonly JavaScriptSerializer json = new JavaScriptSerializer();

    static string ReadAction(BinaryReader input)
    {
        int size = input.ReadInt32();
        if (size < 1 || size > 256) throw new Exception("请求长度不正确。");
        var request = json.Deserialize<Dictionary<string,string>>(Encoding.UTF8.GetString(input.ReadBytes(size)));
        return request["action"];
    }

    static void Reply(BinaryWriter output, object result)
    {
        byte[] response = Encoding.UTF8.GetBytes(json.Serialize(result));
        output.Write(response.Length);
        output.Write(response);
        output.Flush();
    }

    static string Run(string action, BinaryReader input, BinaryWriter output)
    {
        if (action != "check" && action != "start" && action != "inspect") throw new Exception("未知操作。");
        if (action != "inspect")
        {
            string current = Audio.Check();
            if (action == "check") return current;
            if (current == "recording") throw new Exception("微信已有录音，请先结束原录音。");
        }
        if (Recorder() == IntPtr.Zero)
        {
            if (action == "inspect") throw new Exception("请先打开微信输入法 AI 录音笔。");
            Process.Start(new ProcessStartInfo("wetype://voiceRecorder") { UseShellExecute = true });
        }
        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 6500)
        {
            IntPtr window = Recorder();
            if (window != IntPtr.Zero)
            {
                var point = StartButton(window);
                if (point.HasValue)
                {
                    if (action == "inspect") return "found";
                    var confirmed = StartButton(window);
                    if (!confirmed.HasValue || !point.Value.Equals(confirmed.Value)) continue;
                    // The browser must still be on the same lesson and explicitly confirm
                    // this attempt. Closing the port or cancelling cannot grant consent.
                    Reply(output, new { state = "confirm" });
                    var approval = Task.Run(() => ReadAction(input));
                    if (!approval.Wait(1800) || approval.Result != "confirm" || timer.ElapsedMilliseconds > 9000)
                        throw new Exception("课程启动已取消或确认超时。");
                    ClickStart(window, point.Value);
                    for (int i = 0; i < 20; i++)
                    {
                        Thread.Sleep(250);
                        if (Audio.Check() == "recording") return "recording";
                    }
                    throw new Exception("未检测到微信从 CABLE Output 录音，请查看录音笔。");
                }
            }
            Thread.Sleep(350);
        }
        throw new Exception("找不到唯一的「开始录音」按钮，请打开微信输入法录音笔并检查当前状态。");
    }

    static void Main(string[] args)
    {
        SetProcessDPIAware();
        var input = new BinaryReader(Console.OpenStandardInput());
        var output = new BinaryWriter(Console.OpenStandardOutput());
        object result;
        try
        {
            if (args.Length == 0 || !Regex.IsMatch(args[0], @"^chrome-extension://[a-p]{32}/$"))
                throw new Exception("请从扩展启动。");
            var action = ReadAction(input);
            using (var gate = new Mutex(false, @"Local\WeChatCourseAudio.Recorder"))
            {
                if (!gate.WaitOne(0)) throw new Exception("录音助手正在处理上次操作。");
                try { result = new { state = Run(action, input, output) }; }
                finally { gate.ReleaseMutex(); }
            }
        }
        catch (Exception e) { result = new { state = "error", message = e.Message }; }
        try { Reply(output, result); }
        catch (IOException) { /* The browser already closed the port. */ }
    }
}
