#if COURSE_DESKTOP
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;

// This is a continuation of a finished, backed, desktop lesson, never a
// separate native message. No caller can supply coordinates or a note name.
internal static partial class Program
{
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr block);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr block);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr block);

    // A selected title may use green ink on a pale green background. Keep
    // only the last working OCR settings. Recheck the pixels, the selection
    // and the document identity on every verification, including after Copy.
    [ThreadStatic] static int headingScale, headingFilter;
    static bool DesktopHeading(Bitmap crop, string expected)
    {
        if (String.IsNullOrWhiteSpace(expected)) return false;
        if (headingScale > 0 && ReadHeading(crop, expected, headingFilter, new[] { headingScale })) return true;
        if (ReadHeading(crop, expected, 0, new[] { 2, 1, 3, 4 })) return true;
        // Limit the fallback to full headings. Keep HeadingMatches' original
        // character checks even when colour contrast or scale has changed.
        if (Regex.Replace(expected, @"[^\p{L}\p{Nd}]", "").Length < 6) return false;
        if (ReadHeading(crop, expected, -1, new[] { 2, 1, 3, 4 })) return true;
        if (ReadHeading(crop, expected, 0, new[] { 5, 6, 7, 8 })) return true;
        foreach (int cutoff in new[] { 100, 185, 145, 210 })
            if (ReadHeading(crop, expected, cutoff, new[] { 1, 2, 3, 4 })) return true;
        return false;
    }

    static bool ReadHeading(Bitmap crop, string expected, int filter, int[] scales)
    {
        using (var ink = filter == 0 ? null : (Bitmap)crop.Clone())
        {
            if (ink != null)
            {
                for (int y = 0; y < ink.Height; y++)
                for (int x = 0; x < ink.Width; x++)
                {
                    var c = ink.GetPixel(x, y);
                    int v = filter < 0 ? 255 - Math.Max(0, c.G - c.R - 12) * 3 : 128 + (c.R - filter) * 3;
                    v = Math.Max(0, Math.Min(255, v));
                    ink.SetPixel(x, y, Color.FromArgb(v, v, v));
                }
            }
            foreach (int scale in scales)
            {
                if (Math.Max(crop.Width, crop.Height) * scale > Windows.Media.Ocr.OcrEngine.MaxImageDimension) continue;
                if (!HeadingMatches(Recognize(ink ?? crop, scale).Text, expected)) continue;
                headingFilter = filter;
                headingScale = scale;
                return true;
            }
            return false;
        }
    }

    // WeType replaces its preview document (including its title and runtime ID)
    // when the final note arrives. Bind that change to the visible session time.
    // These dates are captured by the recorder itself, never supplied by MCP.
    static bool MatchesNoteTime(string label, DateTime started)
    {
        if (started == default(DateTime) || String.IsNullOrWhiteSpace(label)) return false;
        string compact = Regex.Replace(label, @"\s", "").Replace('：', ':');
        var m = Regex.Match(compact, @"^(?:生成中[·•.，,、]?)?(\d{1,2})月(\d{1,2})日(\d{1,2}):(\d{2})$");
        int month, day, hour, minute;
        return m.Success && int.TryParse(m.Groups[1].Value, out month)
            && int.TryParse(m.Groups[2].Value, out day) && int.TryParse(m.Groups[3].Value, out hour)
            && int.TryParse(m.Groups[4].Value, out minute)
            && started.Month == month && started.Day == day && started.Hour == hour && started.Minute == minute;
    }

    static bool FirstNoteTime(IntPtr window, DateTime started)
    {
        if (window == IntPtr.Zero || started == default(DateTime) || !FirstSelected(window)) return false;
        using (var image = Capture(window, true))
        {
            var h = RecorderHeader(image);
            if (h.IsEmpty || h.Width < 130) return false;
            int u = h.Width;
            var row = new Rectangle(h.Left + u * 6 / 224, h.Top + u * 128 / 224, u * 207 / 224, u * 25 / 224);
            if (row.Bottom > image.Height || row.Right > image.Width) return false;
            using (var date = image.Clone(row, PixelFormat.Format32bppRgb))
            foreach (var scale in new[] { 2, 3, 1, 4 })
                if (MatchesNoteTime(Recognize(date, scale).Text, started)) return true;
        }
        return false;
    }

    static void VerifyOriginal(IntPtr window, int[] id, string title, string summary)
    {
        if (window == IntPtr.Zero || id == null || id.Length == 0 || String.IsNullOrWhiteSpace(title)
            || Recorder() != window || Audio.WeTypeInput() != "idle" || !FirstSelected(window, title))
            throw new InvalidOperationException("无法核验录音笔和已结束的录音。");
        var docs = Documents(window);
        if (docs.Length != 1 || !id.SequenceEqual(docs[0].GetRuntimeId())
            || title != docs[0].CurrentName || summary != SummaryText(docs[0]))
            throw new InvalidOperationException("当前录音笔记已变化。");
    }

    // Use a narrow area relative to the measured sidebar and right margin.
    // The returned point must be inside the actual recognised glyphs.
    static Point32? NoteLabel(Bitmap image, Rectangle header, int x, int y, int width, int height, string expected)
    {
        int unit = header.Width;
        int center = x < 0 ? image.Width - header.Left : header.Right;
        var rect = new Rectangle(center + (x - width / 2) * unit / 224, header.Top + (y - height / 2) * unit / 224,
            width * unit / 224, height * unit / 224);
        if (rect.Left <= header.Right || rect.Right > image.Width || rect.Top < 0 || rect.Bottom > image.Height) return null;
        using (var crop = image.Clone(rect, PixelFormat.Format32bppRgb))
        {
            foreach (int scale in new[] { 2, 1, 3 })
            {
                var result = Recognize(crop, scale);
                if (result.Lines.Count != 1 || Regex.Replace(result.Text, @"\s", "") != expected) continue;
                var words = result.Lines[0].Words;
                if (words.Count == 0) continue;
                int dx = (int)((words.First().BoundingRect.Left + words.Last().BoundingRect.Right) / (2 * scale));
                int dy = (int)((words.First().BoundingRect.Top + words.First().BoundingRect.Bottom) / (2 * scale));
                if (Math.Abs(dx - rect.Width / 2) > rect.Width / 5 || Math.Abs(dy - rect.Height / 2) > rect.Height / 4) continue;
                return new Point32 { X = rect.Left + dx, Y = rect.Top + dy };
            }
        }
        // At fractional display scales the tight crop may clip a stroke.
        // Include adjacent white space but accept only a unique exact label
        // whose centre still falls inside the original button.
        var wider = Rectangle.Inflate(rect, unit * 35 / 224, unit * 12 / 224);
        wider = Rectangle.Intersect(wider, Rectangle.FromLTRB(header.Right + 1, 0, image.Width, image.Height));
        if (wider.IsEmpty) return null;
        Point32? point = null;
        using (var extra = image.Clone(wider, PixelFormat.Format32bppRgb))
        foreach (var line in Recognize(extra, 2).Lines)
        {
            var words = line.Words;
            for (int i = 0; i < words.Count; i++)
            {
                string value = "";
                for (int j = i; j < words.Count && value.Length < expected.Length; j++)
                {
                    value += words[j].Text.Trim();
                    if (value != expected) continue;
                    int cx = wider.X + (int)((words[i].BoundingRect.Left + words[j].BoundingRect.Right) / 4);
                    int cy = wider.Y + (int)((words[i].BoundingRect.Top + words[i].BoundingRect.Bottom) / 4);
                    if (!rect.Contains(cx, cy) || Math.Abs(cx - (rect.Left + rect.Width / 2)) > rect.Width / 5 ||
                        Math.Abs(cy - (rect.Top + rect.Height / 2)) > rect.Height / 4) continue;
                    if (point.HasValue) return null;
                    point = new Point32 { X = cx, Y = cy };
                }
            }
        }
        return point;
    }

    // During generation a provisional summary can be stable for minutes.
    // The upper right action remains disabled until the final text is ready.
    static bool FinalSummaryToolbar(IntPtr window)
    {
        using (var image = Capture(window, false))
        {
            var header = RecorderHeader(image);
            int u = header.Width;
            if (header.IsEmpty || u < 130) return false;
            int left = image.Width - header.Left - u * 85 / 224, right = image.Width - header.Left - u * 12 / 224;
            int top = header.Top + u * 31 / 224, bottom = header.Top + u * 64 / 224;
            if (left <= header.Right || top <= 0 || bottom >= image.Height || right >= image.Width) return false;
            int ink = 0;
            bool light = image.GetPixel(left, top).GetBrightness() > .5;
            for (int y = top; y <= bottom; y++)
            for (int x = left; x < right; x++)
            {
                var c = image.GetPixel(x, y);
                if (light ? c.R < 84 && c.G < 84 && c.B < 84 : c.R > 171 && c.G > 171 && c.B > 171) ink++;
            }
            return ink >= Math.Max(4, 12 * u * u / (224 * 224));
        }
    }

    sealed class NoteBar
    {
        public Point32 Button, Back;
        public Size Size;
        public string Prefix;
    }

    static NoteBar ReadNoteBar(IntPtr window, bool original)
    {
        using (var image = Capture(window, false))
        {
            var h = RecorderHeader(image);
            if (h.IsEmpty || image.Width - h.Right - h.Left < h.Width * 3 / 2) return null;
            if (!original)
            {
                var show = NoteLabel(image, h, -136, 48, 40, 30, "原文");
                if (!show.HasValue || !NoteLabel(image, h, -49, 48, 80, 36, "分享").HasValue) return null;
                return new NoteBar { Size = image.Size, Button = show.Value };
            }
            var copy = NoteLabel(image, h, -37, 48, 40, 30, "复制") ?? NoteLabel(image, h, -49, 48, 80, 36, "复制");
            var back = NoteLabel(image, h, 86, 48, 42, 30, "返回") ?? NoteLabel(image, h, 75, 48, 80, 36, "返回");
            if (!back.HasValue || !copy.HasValue || !NoteLabel(image, h, 80, 112, 113, 44, "转写原文").HasValue) return null;
            // The original is rendered by a native overlay. Compare its first
            // line with the new clipboard data, never transcribe using OCR.
            int u = h.Width;
            var line = new Rectangle(h.Right + u * 26 / 224, h.Top + u * 151 / 224,
                Math.Min(u * 240 / 224, image.Width - h.Right - u / 3), u * 30 / 224);
            if (line.Bottom > image.Height) return null;
            string prefix;
            using (var crop = image.Clone(line, PixelFormat.Format32bppRgb)) prefix = Recognize(crop, 2).Text;
            if (!UsablePrefix(prefix))
            {
                // Some lectures start with a short greeting on its own line.
                line.Height = Math.Min(image.Height - line.Top, u * 150 / 224);
                line.Width = Math.Min(image.Width - line.Left - u / 12, u * 460 / 224);
                using (var crop = image.Clone(line, PixelFormat.Format32bppRgb)) prefix = Recognize(crop, 1).Text;
            }
            return new NoteBar { Size = image.Size, Button = copy.Value, Back = back.Value, Prefix = prefix };
        }
    }

    static NoteBar StableNoteBar(IntPtr window, bool original)
    {
        NoteBar previous = null;
        for (int i = 0; i < 5; i++)
        {
            if (i > 0) Thread.Sleep(175);
            if (Recorder() != window || !FirstSelected(window)) break;
            var current = ReadNoteBar(window, original);
            if (previous != null && current != null && previous.Size == current.Size &&
                current.Button.Equals(previous.Button) && current.Back.Equals(previous.Back) && current.Prefix == previous.Prefix)
                return current;
            previous = current;
        }
        throw new InvalidOperationException(original ? "未核验转写原文页。" : "未核验原文入口。");
    }

    static void ClickNoteBar(IntPtr window, NoteBar bar, bool back)
    {
        Rect32 rect;
        if (Recorder() != window || !GetClientRect(window, out rect) || rect.Right != bar.Size.Width
            || rect.Bottom != bar.Size.Height || Audio.WeTypeInput() != "idle" || !FirstSelected(window))
            throw new InvalidOperationException("录音笔状态已改变。");
        var point = back ? bar.Back : bar.Button;
        if (point.X <= 0 || point.Y <= 0) throw new InvalidOperationException("无效的录音笔按钮。");
        ClickOwnedControl(window, point);
    }

    static bool OwnedClipboard(IntPtr window)
    {
        int source, owner;
        return GetWindowThreadProcessId(window, out source) != 0 && source > 0
            && GetWindowThreadProcessId(GetClipboardOwner(), out owner) != 0 && owner == source;
    }

    static string NewOriginal(IntPtr window, uint before)
    {
        var wait = Stopwatch.StartNew();
        while (wait.ElapsedMilliseconds < 2500)
        {
            Thread.Sleep(60);
            uint current = GetClipboardSequenceNumber();
            if (current == before || current == 0) continue;
            if (!OwnedClipboard(window)) throw new InvalidOperationException("复制来源不一致。");
            if (!OpenClipboard(IntPtr.Zero)) continue;
            try
            {
                if (current != GetClipboardSequenceNumber() || !OwnedClipboard(window))
                    throw new InvalidOperationException("复制内容已改变。");
                IntPtr block = GetClipboardData(13); // CF_UNICODETEXT
                if (block == IntPtr.Zero) continue;
                ulong bytes = GlobalSize(block).ToUInt64();
                if (bytes < 2 || bytes > 270000) throw new InvalidOperationException("原文长度异常。");
                IntPtr ptr = GlobalLock(block);
                if (ptr == IntPtr.Zero) continue;
                try
                {
                    int n = 0, bound = (int)(bytes / 2);
                    while (n < bound && Marshal.ReadInt16(ptr, n * 2) != 0) n++;
                    if (n == bound || n > 130000 || current != GetClipboardSequenceNumber() || !OwnedClipboard(window))
                        throw new InvalidOperationException("未取得稳定的原文。");
                    return Marshal.PtrToStringUni(ptr, n).Trim();
                }
                finally { GlobalUnlock(block); }
            }
            finally { CloseClipboard(); }
        }
        throw new InvalidOperationException("没有收到原文复制结果。");
    }

    static bool UsablePrefix(string prefix)
    {
        return Regex.Replace(prefix ?? "", @"[^\p{L}\p{Nd}]", "").Length >= 6;
    }

    static bool FirstLineMatches(string visible, string original)
    {
        if (HeadingMatches(visible, original)) return true;
        // One OCR character can split into two. Limit alignment to a short
        // prefix and require a matching start plus at least twelve glyphs.
        string a = Regex.Replace(visible, @"[^\p{L}\p{Nd}]", "");
        string b = Regex.Replace(original, @"[^\p{L}\p{Nd}]", "");
        int m = Math.Min(26, a.Length), n = Math.Min(m + 2, b.Length);
        if (m < 12 || n < 12 || !String.Equals(a.Substring(0, 5), b.Substring(0, 5), StringComparison.Ordinal)) return false;
        int[,] aligned = new int[m + 1, n + 1];
        for (int i = 1; i <= m; i++)
        for (int j = 1; j <= n; j++)
            aligned[i, j] = a[i - 1] == b[j - 1] ? 1 + aligned[i - 1, j - 1] : Math.Max(aligned[i - 1, j], aligned[i, j - 1]);
        return aligned[m, n] >= 12 && 4 * aligned[m, n] >= 3 * m;
    }

    static bool MatchesOriginal(string text, string prefix, string summary)
    {
        return !String.IsNullOrWhiteSpace(text) && text.Length >= 16 && text.Length <= 130000
            && !String.IsNullOrWhiteSpace(summary) && text != summary
            && UsablePrefix(prefix)
            && FirstLineMatches(prefix, text) && !Regex.IsMatch(text, @"^(转写中|转写失败|暂无内容|正在转写|无法生成)|(?:展开全文|加载更多|仅展示部分内容)$");
    }

    static string ExportOriginal(IntPtr window, int[] id, string title, string summary)
    {
        VerifyOriginal(window, id, title, summary);
        var entry = ReadNoteBar(window, true) != null ? null : StableNoteBar(window, false);
        VerifyOriginal(window, id, title, summary);
        if (entry != null) ClickNoteBar(window, entry, false);
        Thread.Sleep(425);
        try
        {
            var view = StableNoteBar(window, true);
            VerifyOriginal(window, id, title, summary);
            if (!UsablePrefix(view.Prefix))
                throw new InvalidOperationException("未核验原文首行。");
            uint before = GetClipboardSequenceNumber();
            if (before == 0)
            {
                // A new Windows session may start with an empty clipboard.
                // Never read existing content. NewOriginal still requires a
                // changed nonzero sequence owned by this recorder process.
                if (!OpenClipboard(IntPtr.Zero)) throw new InvalidOperationException("剪贴板不可用。");
                try
                {
                    before = GetClipboardSequenceNumber();
                    if (before == 0 && GetClipboardOwner() != IntPtr.Zero) throw new InvalidOperationException("剪贴板来源未知。");
                }
                finally { CloseClipboard(); }
            }
            ClickNoteBar(window, view, false);
            string text = NewOriginal(window, before);
            VerifyOriginal(window, id, title, summary);
            if (!MatchesOriginal(text, view.Prefix, summary)) throw new InvalidOperationException("原文与页面不一致。");
            return text;
        }
        finally
        {
            // Never touch another note to fix a failed export.
            try
            {
                var back = StableNoteBar(window, true);
                VerifyOriginal(window, id, title, summary);
                ClickNoteBar(window, back, true);
                Thread.Sleep(350);
            }
            catch (Exception) { }
        }
    }
}
#endif
