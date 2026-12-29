using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace CourseDesk
{
    internal sealed class SpeechLine
    {
        public int First { get; set; }
        public int Last { get; set; }
        public string Text { get; set; }
        public bool Review { get; set; }
    }
    internal sealed class SpeechPage
    {
        public string Source { get; set; }
        public string Terms { get; set; }
        public int Cursor { get; set; }
        public List<SpeechLine> Lines { get; set; } = new List<SpeechLine>();
    }
    internal sealed class SpeechEnvelope
    {
        public string Checksum { get; set; }
        public SpeechPage Page { get; set; }
    }

    internal sealed partial class NoteVault
    {
        private const string LocalTexts = "本地转写";
        private const int Rate = SpeechWorker.Rate;
        // Keep the existing page format and checksums. An isolated VAD hit may
        // just be a cough or tap. Keep its playable range, never invent words.
        private const string UnclearSound = "【短音未辨清】";
        private static bool HasWords(SpeechPage page) =>
            page.Lines.Any(line => !String.IsNullOrWhiteSpace(line.Text) && !(line.Review && line.Text == UnclearSound));

        private static void CheckDecodedLine(SpeechLine line)
        {
            if (!String.IsNullOrWhiteSpace(line.Text)) return;
            if (line.Last <= line.First || line.Last - line.First > 2 * Rate)
                throw new InvalidOperationException("检测到讲话却未能生成文字，已暂停在该段之前。请回听原音后重试。");
            line.Text = UnclearSound;
            line.Review = true;
        }
        private static string ReceiptId(Map clip) => Key(clip, clip.ContainsKey("receiptId") ? "receiptId" : "audioId");
        private static string Fingerprint(Map clip) => Digest(SpeechModel.Revision + "|" +
            Key(clip, "lessonId") + "|" + ReceiptId(clip) + "|" + (Field(clip, "receiptStamp") ?? Field(clip, "audioStamp")));
        private static int Samples(Map clip) => checked((int)((Int64.Parse(Field(clip, "audioStamp").Split('-')[1]) - 44) / 2));
        private static string PageName(Map clip) => ReceiptId(clip) + "." + Fingerprint(clip).Substring(0, 16) + ".json";
        private static JavaScriptSerializer Serializer() => new JavaScriptSerializer { MaxJsonLength = 8100000, RecursionLimit = 10 };
        private static SpeechPage ReadPage(string path, Map clip, out string prior)
        {
            prior = null;
            if (!File.Exists(path)) return null;
            var saved = Serializer().Deserialize<SpeechEnvelope>(ReadSmall(path, 8000000));
            if (saved == null || Digest(Serializer().Serialize(saved.Page)) != saved.Checksum)
                throw new InvalidDataException("本地转写进度被修改，已保留原文件。");
            var page = saved.Page;
            if (page == null || page.Source != Fingerprint(clip) || page.Cursor < 0 || page.Cursor > Samples(clip) ||
                page.Lines == null || page.Terms == null || page.Terms.Length > 300) throw new InvalidDataException("转写进度与录音不匹配。");
            int previous = 0;
            foreach (var s in page.Lines)
            {
                if (s.First < previous || s.Last <= s.First || s.Last - s.First > 25 * Rate || s.Last > page.Cursor ||
                    String.IsNullOrWhiteSpace(s.Text) || s.Text.Length > 3200) throw new InvalidDataException("本地分段数据无效。");
                previous = s.Last;
            }
            prior = saved.Checksum;
            return page;
        }

        private static string Timestamp(int sample)
        {
            int t = sample / Rate;
            return String.Format("[{0:00}:{1:00}:{2:00}]", t / 3600, t / 60 % 60, t % 60);
        }

        // Keep both sources. A local result may fill a missing original for
        // the review index, but never changes an actual WeChat draft.
        private static void AttachTranscripts(DirectoryLocks locks, string home, List<Map> clips, bool details)
        {
            string dir = Subdir(locks, home, LocalTexts);
            foreach (var clip in clips.Where(c => true.Equals(c["valid"])))
            {
                bool wechat = clip.TryGetValue("hasTranscript", out var present) && true.Equals(present);
                clip["hasWechat"] = wechat;
                if (details && wechat) clip["wechatText"] = Field(clip, "transcript");
                if (dir == null) continue;
                try
                {
                    var page = ReadPage(Path.Combine(dir, PageName(clip)), clip, out _);
                    if (page == null) continue;
                    bool complete = page.Cursor == Samples(clip) && HasWords(page);
                    clip["localSeconds"] = page.Cursor / (double)Rate;
                    clip["localSegments"] = page.Lines.Count;
                    clip["localReview"] = page.Lines.Count(s => s.Review);
                    clip["hasLocal"] = complete;
                    if (complete && !wechat)
                    {
                        clip["hasTranscript"] = true;
                        clip["localSource"] = true;
                    }
                    if (!details) continue;
                    clip["localLines"] = page.Lines.Select(l => new { from = l.First / (double)Rate,
                        to = l.Last / (double)Rate, text = l.Text, review = l.Review }).ToArray();
                    var text = String.Join("\n", page.Lines.Select(l => Timestamp(l.First) + " " + (l.Review ? "（需回听）" : "") + l.Text));
                    clip["localText"] = text;
                    if (complete && !wechat) clip["transcript"] = text;
                }
                catch (Exception) { clip["localError"] = true; }
            }
        }

        private Map CheckAudio(Map request, string id, out string home)
        {
            if (!(request["lessons"] is System.Collections.IList lessons) || lessons.Count != 1)
                throw new InvalidOperationException("请先选择单一课次。");
            request["details"] = true;
            var clips = new List<Map>();
            StudyInventory(request, clips);
            var clip = clips.SingleOrDefault(c => true.Equals(c["valid"]) && Field(c, "audioId") == id);
            if (clip == null) throw new InvalidOperationException("录音已移动或未通过核验，请刷新课程库。");
            home = Path.Combine(Folder, LocalName(Field(request, "folder"), 64));
            return clip;
        }
        private static void Unchanged(FileStream audio, Map clip, string path)
        {
            if (audio == null || ExportId(path) != Key(clip, "audioId") ||
                Info(audio.SafeFileHandle, false).Modified + "-" + audio.Length != Field(clip, "audioStamp"))
                throw new InvalidOperationException("原音已变化，转写已停止，请重新核对录音。");
        }
        private static void Chunks(FileStream stream, int first, int count, byte[] bytes, int offset = 0)
        {
            stream.Position = 44L + first * 2L;
            int size = count * 2;
            while (size > 0)
            {
                int n = stream.Read(bytes, offset, size);
                if (n == 0) throw new EndOfStreamException("原始 WAV 不完整。");
                offset += n; size -= n;
            }
        }

        // Return only a bounded, independently playable WAV excerpt. The UI
        // never gets a local file URL, a data directory mapping or an arbitrary
        // file read primitive.
        internal string Listen(Map request)
        {
            string id = Key(request, "audioId");
            var clip = CheckAudio(request, id, out string home);
            int first = checked((int)Math.Round(Number(request, "offset") * Rate));
            int length = Math.Min(Samples(clip) - first, (int)Math.Round(Number(request, "seconds") * Rate));
            if (first < 0 || length <= 0 || length > 45 * Rate) throw new InvalidOperationException("请选择不超过 45 秒的录音。");
            var path = Path.Combine(home, Wavs, LocalName(Field(clip, "file")));
            using (var locks = new DirectoryLocks(Path.GetDirectoryName(path)))
            using (var input = OpenWave(path, id))
            using (var output = new MemoryStream())
            {
                Unchanged(input, clip, path);
                var b = new byte[length * 2];
                Chunks(input, first, length, b);
                Unchanged(input, clip, path);
                using (var writer = new BinaryWriter(output, Encoding.ASCII, true))
                {
                    writer.Write(Encoding.ASCII.GetBytes("RIFF")); writer.Write(36 + b.Length);
                    writer.Write(Encoding.ASCII.GetBytes("WAVEfmt ")); writer.Write(16);
                    writer.Write((short)1); writer.Write((short)1); writer.Write(Rate);
                    writer.Write(2 * Rate); writer.Write((short)2); writer.Write((short)16);
                    writer.Write(Encoding.ASCII.GetBytes("data")); writer.Write(b.Length); writer.Write(b);
                }
                return Convert.ToBase64String(output.ToArray());
            }
        }

        internal object Transcribe(Map request, SpeechService engine, CancellationToken stop)
        {
            string id = Key(request, "audioId");
            var clip = CheckAudio(request, id, out string home);
            if (true.Equals(request["missingOnly"]) && true.Equals(clip["hasWechat"])) return new { skipped = true };
            string terms = SpeechService.Vocabulary(Field(request, "terms"));
            var wave = Path.Combine(home, Wavs, LocalName(Field(clip, "file")));
            string dir = Path.Combine(home, LocalTexts);
            string path = Path.Combine(dir, PageName(clip));
            using (var locks = new DirectoryLocks(Path.Combine(home, Wavs)))
            using (var input = OpenWave(wave, id))
            {
                Unchanged(input, clip, wave);
                CreatePinned(locks, dir);
                var page = ReadPage(path, clip, out var previous) ?? new SpeechPage { Source = Fingerprint(clip), Terms = terms };
                int end = Samples(clip);
                if (page.Cursor == end && HasWords(page)) return new { skipped = true };
                if (page.Cursor == end)
                {
                    // An empty recording or a page containing only review
                    // markers is retryable. Never append duplicate time spans.
                    page.Cursor = 0;
                    page.Lines.Clear();
                }
                bool parallel = request.TryGetValue("parallel", out var fast) && true.Equals(fast);
                engine.Prepare(page.Terms, parallel, stop);
                Action<int> save = cursor =>
                {
                    stop.ThrowIfCancellationRequested();
                    Unchanged(input, clip, wave);
                    page.Cursor = cursor;
                    string body = Serializer().Serialize(page);
                    var digest = Digest(body);
                    if (Utf8.GetByteCount(body) > 7999900) throw new InvalidOperationException("单份本地转写过长，请先分段。");
                    lock (studyGate)
                    {
                        ReadPage(path, clip, out var current);
                        if (previous != current)
                            throw new InvalidOperationException("本地转写进度已被外部修改，已停止写入。");
                        Commit(path, Serializer().Serialize(new SpeechEnvelope { Checksum = digest, Page = page }), previous != null);
                        previous = digest;
                    }
                    engine.Progress(id, cursor / (double)Rate, end / (double)Rate, page.Lines.Count);
                };
                while (page.Cursor < end)
                {
                    stop.ThrowIfCancellationRequested();
                    int first = page.Cursor;
                    int count = Math.Min(end - first, SpeechWorker.MaxWindow);
                    var bytes = new byte[count * 2];
                    Chunks(input, first, count, bytes);
                    // Keep the trailing speech of a window for the next request
                    // so a fixed 64-second read rarely cuts a spoken sentence.
                    var spans = engine.Split(bytes, stop);
                    bool more = first + count < end;
                    if (more && spans.Count > 0)
                    {
                        var tail = spans[spans.Count-1];
                        if (tail[1] > count - Rate / 2 && tail[0] > 2 * Rate)
                        {
                            count = tail[0]; spans.RemoveAt(spans.Count-1);
                        }
                    }
                    foreach (var line in engine.DecodeSegments(bytes, spans, stop))
                    {
                        line.First += first; line.Last += first;
                        CheckDecodedLine(line);
                        page.Lines.Add(line);
                        save(line.Last);
                    }
                    if (first + count > page.Cursor) save(first + count);
                }
                if (!HasWords(page))
                    throw new InvalidOperationException("没有检测到可转写的语音，请核对 WAV。");
                return new { rows = page.Lines.Count, review = page.Lines.Count(s => s.Review) };
            }
        }
    }
}
