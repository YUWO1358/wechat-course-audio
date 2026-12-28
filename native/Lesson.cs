using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using NativeUI;
using System.Runtime.InteropServices;

internal static partial class Program
{
    // One browser port owns one recording. There is no standalone stop or
    // export action, and the browser cannot supply a window, path or note ID.
    static object MonitorLesson(IntPtr window, string session, DateTime started, BinaryReader input, BinaryWriter output)
    {
        if (String.IsNullOrEmpty(session)) throw new Exception("无法辨认本节录音会话。");
        Reply(output, new { state = "recording" });
        var command = Task.Run(() => ReadAction(input));
        while (!command.Wait(1800))
        {
            if (Audio.Check() != "recording" || session != Audio.Session)
                throw new Exception("微信录音已中断或切换。");
        }
#if COURSE_DESKTOP
        // Closing a lesson without export is only allowed on its owning
        // desktop pipe. Never look up or read any note in this mode.
        bool stopOnly = command.Result == "stopLesson";
        // Only the desktop companion can attest that a checked, finished
        // WAV exists. A browser finish must still produce a full summary.
        bool copyOriginal = command.Result == "finishBackedText";
        bool backed = copyOriginal || command.Result == "finishBacked";
#else
        bool stopOnly = false;
        bool backed = false;
        bool copyOriginal = false;
#endif
        if (!stopOnly && !backed && command.Result != "finish")
            throw new Exception("未收到本节录音结束指令。");
#if COURSE_DESKTOP
        // Restore only our original window and only while the exact same
        // WeType capture still owns the virtual input. Never launch a new
        // recorder or target another recording to get out of a failed stop.
        if (Recorder(true) == window && IsIconic(window))
        {
            if (Audio.Check() != "recording" || Audio.Session != session || Recorder(true) != window)
                throw new Exception("录音笔或录音会话已切换，未操作窗口。");
            ShowWindowAsync(window, 9);
            var wait = Stopwatch.StartNew();
            while (IsIconic(window) && wait.ElapsedMilliseconds < 2000) Thread.Sleep(80);
            Thread.Sleep(300); // Let the original toolbar repaint.
        }
#endif
        if (Recorder() != window || Audio.Check() != "recording" || Audio.Session != session)
            throw new Exception("原录音笔窗口或录音会话已切换。");
        Point32 first = StopButton(window);
        // Keep only the accessibility IDs, never the text of any pre-existing
        // document. A summary must appear after ending this recording.
        int[][] previousIds = null;
        if (!stopOnly)
        {
            // Failed document discovery must not keep the microphone open.
            // A missing baseline precludes export, not a session-verified stop.
            try { previousIds = Probe(() => Documents(window).Select(d => d.GetRuntimeId()).ToArray(), 1400); }
            catch (Exception) { previousIds = null; }
        }
        Thread.Sleep(160);
        if (!first.Equals(StopButton(window))) throw new Exception("录音控件位置已改变。");
        ClickRecorder(window, first, session);
        for (int i = 0; i < 30; i++)
        {
            Thread.Sleep(300);
            if (Audio.Check() == "ready")
            {
#if COURSE_DESKTOP
                if (stopOnly)
                {
                    if (Recorder() != window) throw new Exception("微信录音笔窗口已切换，未确认本节已结束。");
                    return new { state = "stopped" };
                }
#endif
                try
                {
                    if (previousIds == null || previousIds.Any(id => id == null || id.Length == 0))
                        throw new Exception("未能核验原笔记面板，未读取摘要。");
                    return GeneratedNotes(window, previousIds, backed, copyOriginal, started);
                }
                catch (Exception error)
                {
                    string message = error.Message.StartsWith("微信录音已结束，", StringComparison.Ordinal)
                        ? error.Message : "微信录音已结束，" + error.Message;
                    return new { state = "error", recordingStopped = true, message };
                }
            }
            if (Audio.Session != session) break;
        }
        throw new Exception("未能确认微信录音已结束。");
    }

    static Bitmap Capture(IntPtr window, bool sidebar)
    {
        Rect32 rect;
        if (!GetClientRect(window, out rect) || rect.Right < 460 || rect.Bottom < 380
            || rect.Right > 7680 || rect.Bottom > 4320) throw new Exception("请检查录音笔窗口大小。");
        var image = new Bitmap(sidebar ? Math.Min(800, rect.Right) : rect.Right,
            sidebar ? Math.Min(600, rect.Bottom) : rect.Bottom, PixelFormat.Format32bppRgb);
        try
        {
            using (var g = Graphics.FromImage(image))
            {
                IntPtr dc = g.GetHdc();
                try { if (!PrintWindow(window, dc, 3)) throw new Exception("无法核验录音笔界面。"); }
                finally { g.ReleaseHdc(dc); }
            }
            return image;
        }
        catch { image.Dispose(); throw; }
    }

    static bool Red(Color c) { return c.R > 210 && c.G < 134 && c.B < 146 && c.G > 35; }
    static bool White(Color c) { return c.R > 230 && c.G > 230 && c.B > 230; }

    // Recognise a single red disc with a white square in the control strip.
    // Match the whole outline, never a fixed coordinate or a red pixel alone.
    static Point32 StopButton(IntPtr window)
    {
        using (var b = Capture(window, false))
        {
            int x0 = b.Width, y0 = b.Height, x1 = -1, y1 = -1;
            for (int y = b.Height - Math.Min(245, b.Height / 3); y < b.Height; y++)
            for (int x = b.Width - Math.Min(250, b.Width / 3); x < b.Width; x++)
            {
                if (!Red(b.GetPixel(x, y))) continue;
                x0 = Math.Min(x0, x);
                x1 = Math.Max(x1, x);
                y0 = Math.Min(y0, y);
                y1 = Math.Max(y1, y);
            }
            int w = x1 - x0 + 1, h = y1 - y0 + 1;
            if (w < 17 || w > 86 || Math.Abs(w - h) > 3)
                throw new Exception("未能确认唯一的红色结束按钮。");
            var center = new Point32 { X = (x0 + x1) / 2, Y = (y0 + y1) / 2 };
            for (int i = -1; i <= 1; i++)
            for (int j = -1; j <= 1; j++)
            {
                if (!White(b.GetPixel(center.X + i * w / 12, center.Y + j * h / 12)))
                    throw new Exception("未能确认结束按钮中的白色方块。");
                if ((i != 0 || j != 0) && !Red(b.GetPixel(center.X + i * w / 4, center.Y + j * h / 4)))
                    throw new Exception("录音笔结束按钮不完整。");
                if (i*j != 0 && Red(b.GetPixel(center.X + i * w * 42 / 100, center.Y + j * h * 42 / 100)))
                    throw new Exception("结束按钮外形不匹配。");
            }
            return center;
        }
    }

    // The newly created note must be selected directly below the teal header.
    // Never select a note for the user.
    static bool FirstSelected(IntPtr window, string expected = null)
    {
        using (var b = Capture(window, true))
        {
            Rectangle header = RecorderHeader(b);
            if (header.IsEmpty) return false;
            int left = header.Left, top = header.Top, width = header.Width;
            int selected = 0, total = 0;
            for (int y = top + width * 49 / 100; y < Math.Min(b.Height, top + width * 67 / 100); y += 3)
            for (int x = left + 8; x < left + width - 8; x += 4)
            {
                var c = b.GetPixel(x,y);
                if (c.R >= 220 && c.G >= 242 && c.B >= 235 && c.G - c.R >= 4 && c.B > c.R) selected++;
                total++;
            }
            if (total <= 30 || selected * 3 <= total) return false;
            if (expected == null) return true;
            // Only read the heading of the selected first row. The embedded
            // document can briefly retain the previous note while repainting.
            var box = new Rectangle(left + width / 40, top + width * 46 / 100,
                width * 85 / 100, width * 16 / 100);
            if (box.Bottom > b.Height || box.Right > b.Width) return false;
            using (var crop = b.Clone(box, PixelFormat.Format32bppRgb))
            {
#if COURSE_DESKTOP
                return DesktopHeading(crop, expected);
#else
                return HeadingMatches(Recognize(crop, 2).Text, expected)
                    || HeadingMatches(Recognize(crop, 1).Text, expected)
                    || HeadingMatches(Recognize(crop, 3).Text, expected)
                    || HeadingMatches(Recognize(crop, 4).Text, expected);
#endif
            }
        }
    }

    static bool HeadingMatches(string visible, string expected)
    {
        string a = Regex.Replace(visible ?? "", @"[^\p{L}\p{Nd}]", "").ToLowerInvariant();
        string b = Regex.Replace(expected ?? "", @"[^\p{L}\p{Nd}]", "").ToLowerInvariant();
        int n = Math.Min(12, Math.Min(a.Length, b.Length));
        if (n < 6 && Math.Max(a.Length, b.Length) > n + 1) return false;
        if (n < 4) return n >= 2 && a == b;
        int matches = 0;
        for (int i = 0; i < n; i++) if (a[i] == b[i]) matches++;
        return matches >= n - n / 6;
    }

    // Use the Windows COM client directly. Mixing the WPF client with the
    // WebView accessibility provider can yield a window with no children.
    static readonly Lazy<IUIAutomation> automation = new Lazy<IUIAutomation>(() => new CUIAutomation8());

    static IUIAutomationElement[] Documents(IntPtr window)
    {
        var client = automation.Value;
        var root = client.ElementFromHandle(window);
        const int controlType = 30003, document = 50030;
        var condition = client.CreatePropertyCondition(controlType, document);
        var docs = root.FindAll(TreeScope.TreeScope_Descendants, condition);
        return Enumerable.Range(0, docs.Length).Select(i => docs.GetElement(i))
            .Where(d => d.CurrentIsOffscreen == 0 && d.CurrentAutomationId == "RootWebArea").ToArray();
    }

    static string SummaryText(IUIAutomationElement doc)
    {
        const int textPattern = 10014;
        var pattern = doc.GetCurrentPattern(textPattern) as IUIAutomationTextPattern;
        var text = pattern == null ? "" : pattern.DocumentRange.GetText(-1);
        if (String.IsNullOrWhiteSpace(text))
        {
            var condition = automation.Value.CreatePropertyCondition(30003, 50020);
            var nodes = doc.FindAll(TreeScope.TreeScope_Descendants, condition);
            text = String.Join("\n", Enumerable.Range(0, nodes.Length).Select(i => nodes.GetElement(i).CurrentName));
        }
        if (text.Length > 130000) throw new Exception("微信笔记过长，请手动补存。");
        return text.Trim();
    }

    static object GeneratedNotes(IntPtr window, int[][] previousIds, bool backed, bool copyOriginal, DateTime started)
    {
        var timer = Stopwatch.StartNew();
        string previous = "";
        int[] note = null;
        int steady = 0, transientFailures = 0;
#if COURSE_DESKTOP
        // A half-hour recording can still be generating after twelve
        // minutes. Without a backup allow a longer wait for the full text.
        int deadline = backed ? 720 : 1200;
        int emptyFrames = 0, changes = 0;
        bool generating = false;
#else
        const int deadline = 720;
#endif
        while (timer.Elapsed.TotalSeconds < deadline)
        {
#if COURSE_DESKTOP
            // Leave the full document alone while the native toolbar still
            // identifies an unfinished preview. No polling of its changing text.
            Thread.Sleep(generating ? 4200 : 1100);
#else
            Thread.Sleep(1100);
#endif
            if (Recorder() != window || Audio.Check() != "ready") throw new Exception("录音笔窗口或设备已切换。");
            if (!FirstSelected(window))
            {
                // The first row may mount after the spinner on long lessons.
                // Never move the selection or accept a different document.
                if (note == null && timer.Elapsed.TotalSeconds < 20) continue;
                throw new Exception("无法确认选中了刚刚结束的笔记，未读取内容。");
            }
            string text;
            string title;
            try
            {
                var docs = Documents(window);
                if (docs.Length != 1)
                {
#if COURSE_DESKTOP
                    // The WebView can disappear for a few frames before the
                    // finished note mounts. Never accept an ambiguous panel.
                    if (docs.Length == 0 && note != null && backed && copyOriginal && ++emptyFrames <= 4)
                    {
                        steady = 0;
                        previous = "";
                        generating = false;
                        continue;
                    }
#endif
                    if (note != null || docs.Length > 1) throw new Exception("笔记面板发生变化，已停止导出。");
                    continue;
                }
                var id = docs[0].GetRuntimeId();
                if (id == null || id.Length == 0 || previousIds.Any(old => id.SequenceEqual(old)))
                {
                    if (note != null) throw new Exception("当前笔记已切换。");
                    continue;
                }
                bool changed = note != null && !note.SequenceEqual(id);
#if COURSE_DESKTOP
                emptyFrames = 0;
                if (changed)
                {
                    // Accept only the newly generated replacement for this
                    // specific first row. Never navigate to a different row.
                    if (!backed || !copyOriginal || changes >= 2 || !FirstNoteTime(window, started))
                        throw new Exception("当前笔记已切换。");
                    steady = 0;
                    previous = "";
                }
#else
                if (changed) throw new Exception("当前笔记已切换。");
#endif
                title = docs[0].CurrentName;
                if (note == null || changed)
                {
                    if (String.IsNullOrWhiteSpace(title) || !FirstSelected(window, title))
                    {
#if COURSE_DESKTOP
                        // While the row is being repainted do not repeatedly
                        // read a provisional heading at the final-note cadence.
                        generating = backed && copyOriginal;
#endif
                        continue;
                    }
                }
#if COURSE_DESKTOP
                if (changed) changes++;
#endif
                note = id;
#if COURSE_DESKTOP
                generating = backed && copyOriginal && !FinalSummaryToolbar(window);
                if (generating)
                {
                    previous = "";
                    steady = 0;
                    continue;
                }
#endif
                text = SummaryText(docs[0]);
                transientFailures = 0;
            }
            catch (COMException)
            {
                steady = 0;
                previous = "";
                if (++transientFailures <= 3) continue;
                throw new Exception("微信笔记面板未响应，请在录音笔核对后手动补存。");
            }
            if (text.Length < 16 || Regex.IsMatch(text, "正在生成|总结全文中|正在总结|生成中|生成失败|内容过短|内容太短|暂无法生成|重新生成摘要中"))
            {
                steady = 0;
                previous = "";
                continue;
            }
            steady = text == previous ? steady + 1 : 0;
            previous = text;
            if (steady >= 4 && FirstSelected(window, title) && Recorder() == window)
            {
#if COURSE_DESKTOP
                if (backed && copyOriginal && !FinalSummaryToolbar(window)) continue;
                if (changes != 0 && !FirstNoteTime(window, started)) throw new Exception("本次录音时间无法确认。");
                string transcript = "";
                if (backed && copyOriginal)
                {
                    try { transcript = ExportOriginal(window, note, title, text); }
                    // The WAV and verified summary are independently useful.
                    catch (Exception) { transcript = ""; }
                }
                return new { state = "notes", summary = text, transcript };
#else
                return new { state = "notes", summary = text, transcript = "" };
#endif
            }
        }
#if COURSE_DESKTOP
        // No note text is returned here. Verify the same window, a stopped
        // session and a fresh, stable first-row document before handing back
        // a distinct receipt. Never treat an OCR or pipe error as a timeout.
        if (backed && UnfinishedDocument(window, previousIds, note))
            return new { state = "pendingSummary" };
        throw new Exception("微信录音已结束，未取得完整的微信摘要。请在录音笔核对本段。");
#else
        throw new Exception("未取得完整的微信摘要，请在录音笔查看生成状态。");
#endif
    }

#if COURSE_DESKTOP

    static bool UnfinishedDocument(IntPtr window, int[][] previousIds, int[] expected)
    {
        for (int i = 0; i < 2; i++)
        {
            if (i > 0) Thread.Sleep(450);
            if (Recorder() != window || Audio.Check() != "ready" || !FirstSelected(window)) return false;
            var docs = Documents(window);
            if (docs.Length != 1) return false;
            var id = docs[0].GetRuntimeId();
            if (id == null || id.Length == 0 || previousIds.Any(old => old != null && id.SequenceEqual(old)) ||
                (expected != null && !expected.SequenceEqual(id))) return false;
            expected = id;
        }
        return Recorder() == window && Audio.Check() == "ready" && FirstSelected(window);
    }
#endif
}
