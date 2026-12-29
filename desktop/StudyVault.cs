using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    internal sealed partial class NoteVault
    {
        // A receipt belongs to a single finalized file. It is committed before
        // the WeChat export starts, independently of the workbench's playhead.
        private const string Records = "录制记录", Wavs = "音频", Drafts = "微信草稿", Texts = "转录原文", Reviews = "复习笔记";
        private readonly object studyGate = new object();
        private readonly Dictionary<string, Map> inspected = new Dictionary<string, Map>();
        private static string Field(Map map, string name) => map != null && map.TryGetValue(name, out var v) ? v as string : null;
        private static string Key(Map map, string name)
        {
            string value = Field(map, name);
            if (!DeskCommands.Id(value)) throw new InvalidOperationException("没有可核对的课次编号。");
            return value;
        }

        private static string LocalName(string value, int length = 150)
        {
            CheckName(value);
            if (value.Length > length) throw new InvalidOperationException("课程文件名过长。");
            return value;
        }

        private static string Digest(string value)
        {
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(value))).Replace("-", "").ToLowerInvariant();
        }

        private static double Number(Map data, string key)
        {
            if (!data.TryGetValue(key, out var raw) || raw == null) throw new InvalidOperationException("缺少录音区间。");
            double value = Convert.ToDouble(raw);
            if (Double.IsNaN(value) || Double.IsInfinity(value) || value < 0 || value > 134216)
                throw new InvalidOperationException("录音区间无效。");
            return Math.Round(value, 3);
        }

        private static void CreatePinned(DirectoryLocks locks, string path)
        {
            Directory.CreateDirectory(path);
            locks.Pin(path);
        }

        private static string ReadSmall(string path, int maxBytes)
        {
            using (var input = OpenWave(path, null))
            {
                if (input.Length > maxBytes) throw new InvalidOperationException("课程记录过长，请在原文件中查看。");
                using (var reader = new StreamReader(input, Utf8, true)) return reader.ReadToEnd();
            }
        }

        private static void Commit(string path, string text, bool replace)
        {
            var temp = Path.Combine(Path.GetDirectoryName(path), "." + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                var bytes = Utf8.GetBytes(text);
                using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    file.Write(bytes, 0, bytes.Length);
                    file.Flush(true);
                }
                if (replace) File.Replace(temp, path, null);
                else File.Move(temp, path);
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }

        internal void ArchiveWave(string relative, string audioId, Map range)
        {
            if (range == null) return;
            var parts = (relative ?? "").Split('/');
            if (parts.Length != 3 || parts[1] != Wavs || !DeskCommands.Id(audioId) ||
                !parts[2].EndsWith(".wav", StringComparison.OrdinalIgnoreCase) || parts[2].Contains("（未完成）"))
                throw new InvalidOperationException("无法确认已完成的音频文件。");
            var course = LocalName(parts[0], 64);
            var name = LocalName(parts[2]);
            var lessonId = Key(range, "lessonId");
            double from = Number(range, "from"), to = Number(range, "to"), duration = Number(range, "duration");
            if (to <= from || to > duration + .5) throw new InvalidOperationException("音频没有可核对的视频范围。");
            string home = Path.Combine(Folder, course);
            using (var locks = new DirectoryLocks(home))
            {
                locks.Pin(Path.Combine(home, Wavs));
                var wave = Path.Combine(home, Wavs, name);
                using (var input = OpenWave(wave, audioId))
                {
                    if (input == null || input.Length <= 44) throw new InvalidOperationException("音频文件已变化。");
                    var info = Info(input.SafeFileHandle, false);
                    string dir = Path.Combine(home, Records);
                    CreatePinned(locks, dir);
                    var entry = new { lessonId, audioId, name, from, to, duration, bytes = input.Length, modified = info.Modified };
                    Commit(Path.Combine(dir, lessonId + "." + audioId + ".json"), new JavaScriptSerializer().Serialize(entry), false);
                }
            }
        }

        // Inspect the entire PCM payload once per file version. Exact digital
        // dropouts are reported separately from quiet classroom discussion.
        private Map InspectWave(FileInfo file, string id)
        {
            using (var input = OpenWave(file.FullName, id))
            {
                if (input == null) return null;
                var original = Info(input.SafeFileHandle, false);
                string cacheKey = id + "." + original.Modified + "." + input.Length;
                if (inspected.TryGetValue(cacheKey, out var cached)) return cached;
                var wave = DeskMcp.DescribeWave(file, false, id);
                if (wave == null || !true.Equals(wave["sizeMatchesHeader"]) || input.Length <= 44) return null;
                long run = 0, longest = 0, read = 0;
                bool heard = false;
                input.Position = 44;
                byte[] buffer = new byte[65536];
                for (int n; (n = input.Read(buffer, 0, buffer.Length)) > 0;)
                {
                    if ((n & 1) != 0) return null;
                    read += n;
                    for (int i = 0; i < n; i += 2)
                    {
                        int sample = (short)(buffer[i] | (buffer[i + 1] << 8));
                        if (sample == 0) { if (++run > longest) longest = run; }
                        else { run = 0; if (sample > 64 || sample < -64) heard = true; }
                    }
                }
                if (read + 44 != input.Length || Info(input.SafeFileHandle, false).Modified != original.Modified) return null;
                var result = new Map { ["heard"] = heard, ["zeroSeconds"] = Math.Round(longest / 16000.0, 3),
                    ["seconds"] = read / 32000.0, ["modified"] = original.Modified, ["bytes"] = input.Length };
                if (inspected.Count >= 3000) inspected.Clear();
                return inspected[cacheKey] = result;
            }
        }

        private static readonly Regex LegacyRange = new Regex(
            @"^第\s*\d+\s*段\s+视频\s+(\d{1,3}:\d\d:\d\d)\s*[–—-]\s*(\d{1,3}:\d\d:\d\d)\s+音频\s+([^\r\n]+\.wav)[ \t]*\r?$",
            RegexOptions.Multiline | RegexOptions.CultureInvariant);
        private static readonly Regex DraftPart = new Regex(
            @"^<!-- CourseDesk ([0-9a-f]{32}) ([0-9a-f]{32}) (summary|pending) (text|none) -->\r?\n([\s\S]*?)^<!-- /CourseDesk -->",
            RegexOptions.Multiline | RegexOptions.CultureInvariant);
        private static double Clock(string text)
        {
            var parts = text.Split(':').Select(Int32.Parse).ToArray();
            if (parts.Length == 2) return parts[0] < 60 && parts[1] < 60 ? parts[0] * 60 + parts[1] : -1;
            return parts[1] < 60 && parts[2] < 60 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : -1;
        }

        private static string Subdir(DirectoryLocks locks, string home, string label)
        {
            var path = Path.Combine(home, label);
            if (!Directory.Exists(path)) return null;
            locks.Pin(path);
            return path;
        }

        private static string OptionalText(string directory, string name)
        {
            if (directory == null) return "";
            var path = Path.Combine(directory, LocalName(name, 200));
            return File.Exists(path) ? ReadSmall(path, 4000000) : "";
        }

        private static bool ExpectedFile(FileInfo f, string extension) =>
            (f.Attributes & FileAttributes.ReparsePoint) == 0 && f.Extension.Equals(extension, StringComparison.OrdinalIgnoreCase);

        internal object StudyInventory(Map request, List<Map> observed = null)
        {
            var course = LocalName(Field(request, "folder"), 64);
            if (!(request["lessons"] is IList lessons) || lessons.Count == 0 || lessons.Count > 300)
                throw new InvalidOperationException("请按教学班查看课程。");
            bool details = request.TryGetValue("details", out var verbose) && verbose is true && lessons.Count == 1;
            lock (studyGate)
            {
                var clips = observed ?? new List<Map>();
                var issues = new List<string>();
                var files = new List<object>();
                var keys = new HashSet<string>(lessons.Cast<Map>().Select(row => Key(row, "lessonId")));
                var home = Path.Combine(Folder, course);
                if (!Directory.Exists(home)) return new { clips, issues, files, unmatched = 0 };
                using (var locks = new DirectoryLocks(home))
                {
                    var notes = Subdir(locks, home, Drafts);
                    var transcripts = Subdir(locks, home, Texts);
                    var review = Subdir(locks, home, Reviews);
                    var records = Subdir(locks, home, Records);
                    var wav = Subdir(locks, home, Wavs);
                    var waves = new Dictionary<string, FileInfo>();
                    var named = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    if (wav != null)
                    foreach (var file in new DirectoryInfo(wav).EnumerateFiles("*.wav").Where(f => ExpectedFile(f, ".wav")))
                    {
                        var id = ExportId(file.FullName);
                        if (id == null || file.Name.Contains("（未完成）")) continue;
                        waves[id] = file;
                        named[file.Name] = id;
                    }
                    var used = new HashSet<string>();
                    var drafts = new Dictionary<string, Match>();
                    var summaries = new Dictionary<string, string>();
                    if (notes != null)
                    foreach (var file in new DirectoryInfo(notes).EnumerateFiles("*.md").Where(f => ExpectedFile(f, ".md")))
                    {
                        if (file.Length > 4000000) continue;
                        try
                        {
                            string md = ReadSmall(file.FullName, 4000000);
                            foreach (Match part in DraftPart.Matches(md))
                            {
                                if (!keys.Contains(part.Groups[1].Value)) continue;
                                drafts[part.Groups[2].Value] = part;
                            }
                            if (file.Name.EndsWith(" · 微信摘要.md", StringComparison.Ordinal)) summaries[file.Name] = md;
                        }
                        catch (Exception) { issues.Add("draft"); }
                    }
                    Action<Map, bool, string, string> inspect = (part, legacy, receiptPath, raw) =>
                    {
                        string id = Key(part, "audioId"), lesson = Key(part, "lessonId");
                        if (!keys.Contains(lesson) || !used.Add(id)) return;
                        double start = Number(part, "from"), end = Number(part, "to");
                        if (end <= start) throw new InvalidOperationException();
                        var row = new Map { ["lessonId"] = lesson, ["from"] = start, ["to"] = end, ["audioId"] = id,
                            ["duration"] = legacy ? 0 : Number(part, "duration"), ["legacy"] = legacy, ["valid"] = false };
                        clips.Add(row);
                        string localId = id;
                        if (!waves.TryGetValue(id, out var wave))
                        {
                            row["issue"] = "missing";
                            if (legacy || !File.Exists(ProofPath(receiptPath))) return;
                            var name = LocalName(Field(part, "name"));
                            if (!named.TryGetValue(name, out localId) || used.Contains(localId)) return;
                            wave = waves[localId];
                            row["issue"] = "changed";
                            if (!CheckTransfer(receiptPath, raw, part, wave.FullName, localId, false, default)) return;
                            // The local file identity remains mandatory for playback and new
                            // writes. Old checkpoints and WeChat drafts use the source receipt.
                            row["receiptId"] = id;
                            row["receiptStamp"] = Convert.ToInt64(part["modified"]) + "-" + Convert.ToInt64(part["bytes"]);
                            row["audioId"] = localId;
                            row.Remove("issue");
                            used.Add(localId);
                        }
                        var status = InspectWave(wave, localId);
                        if (status == null || !legacy && (Convert.ToInt64(part["bytes"]) != (long)status["bytes"] ||
                            localId == id && Convert.ToInt64(part["modified"]) != (long)status["modified"]))
                        { row["issue"] = "changed"; return; }
                        double seconds = (double)status["seconds"];
                        row["audioSeconds"] = Math.Round(seconds, 3);
                        row["audioStamp"] = status["modified"].ToString() + "-" + status["bytes"].ToString();
                        row["zeroSeconds"] = status["zeroSeconds"];
                        if (details) row["file"] = wave.Name;
                        if (!true.Equals(status["heard"])) { row["issue"] = "silent"; return; }
                        if (Math.Abs(seconds - (end - start)) > Math.Max(2.5, (end - start) * .008))
                        { row["issue"] = "length"; return; }
                        row["valid"] = true;
                        if (legacy)
                        {
                            row["hasSummary"] = part["hasSummary"];
                            row["hasTranscript"] = part["hasTranscript"];
                            if (details) { row["summary"] = part["summary"]; row["transcript"] = part["transcript"]; }
                        }
                        else if (drafts.TryGetValue(id, out var match) && match.Groups[1].Value == lesson)
                        {
                            string content = match.Groups[5].Value;
                            var parsed = Regex.Match(content, @"^### 摘要\r?\n+([\s\S]*?)\r?\n+### 转写原文\r?\n+([\s\S]*?)\s*$");
                            if (!parsed.Success) return;
                            string summary = parsed.Groups[1].Value.Trim(), transcript = parsed.Groups[2].Value.Trim();
                            bool hasSummary = match.Groups[3].Value == "summary" && summary.Length > 0;
                            bool hasText = match.Groups[4].Value == "text" && transcript.Length > 0 && transcript != "未提供转写原文。";
                            row["hasSummary"] = hasSummary;
                            row["hasTranscript"] = hasText;
                            if (details) { row["summary"] = hasSummary ? summary : ""; row["transcript"] = hasText ? transcript : ""; }
                        }
                    };
                    if (records != null)
                    foreach (var file in new DirectoryInfo(records).EnumerateFiles("*.json").Where(f => ExpectedFile(f, ".json")))
                    {
                        if (file.Name.Length != 70 || !keys.Contains(file.Name.Substring(0, 32))) continue;
                        try
                        {
                            string raw = ReadSmall(file.FullName, 8192);
                            var part = new JavaScriptSerializer { RecursionLimit = 5 }.Deserialize<Map>(raw);
                            if (file.Name != Key(part, "lessonId") + "." + Key(part, "audioId") + ".json") throw new InvalidOperationException();
                            inspect(part, false, file.FullName, raw);
                        }
                        catch (Exception) { issues.Add("receipt"); }
                    }
                    foreach (Map lesson in lessons)
                    {
                        string id = Key(lesson, "lessonId"), stem = LocalName(Field(lesson, "stem"));
                        if (!true.Equals(lesson["legacy"])) continue;
                        try
                        {
                            string txt = OptionalText(transcripts, stem + " · 转录.txt");
                            var ranges = LegacyRange.Matches(txt);
                            summaries.TryGetValue(stem + " · 微信摘要.md", out var md);
                            var heads = Regex.Matches(md ?? "", @"^## 第\s*\d+\s*段 · 视频 ((?:\d{1,3}:)?\d\d:\d\d) [–—-] ((?:\d{1,3}:)?\d\d:\d\d)([^\n]*)", RegexOptions.Multiline);
                            for (int i = 0; i < ranges.Count; i++)
                            {
                                var match = ranges[i];
                                string name = LocalName(match.Groups[3].Value);
                                if (!named.TryGetValue(name, out string audioId)) { issues.Add("legacyAudio"); continue; }
                                int next = i + 1 == ranges.Count ? txt.Length : ranges[i + 1].Index;
                                string transcript = txt.Substring(match.Index + match.Length, next - match.Index - match.Length).Trim();
                                var head = heads.Cast<Match>().FirstOrDefault(h => Clock(h.Groups[1].Value) == Clock(match.Groups[1].Value)
                                    && Clock(h.Groups[2].Value) == Clock(match.Groups[2].Value));
                                string summary = "";
                                if (head != null && !head.Value.Contains("阶段稿"))
                                {
                                    int first = head.Index + head.Length;
                                    var following = head.NextMatch();
                                    summary = md.Substring(first, (following.Success ? following.Index : md.Length) - first).Trim();
                                }
                                inspect(new Map { ["audioId"] = audioId, ["lessonId"] = id,
                                    ["from"] = Clock(match.Groups[1].Value), ["to"] = Clock(match.Groups[2].Value),
                                    ["hasTranscript"] = Regex.IsMatch(transcript, @"(?m)^\[\d{2}:\d\d:\d\d\]\s*\S"),
                                    ["transcript"] = transcript, ["hasSummary"] = !String.IsNullOrWhiteSpace(summary), ["summary"] = summary }, true, null, null);
                            }
                        }
                        catch (Exception) { issues.Add("legacy"); }
                    }
                    AttachTranscripts(locks, home, clips, details);
                    foreach (var dir in new[] { review, transcripts, notes })
                    {
                        if (dir == null) continue;
                        foreach (var file in new DirectoryInfo(dir).EnumerateFiles().Where(f => ExpectedFile(f, ".md") || ExpectedFile(f, ".txt"))
                            .Where(f => f.Length > 0).OrderBy(f => f.Name).Take(900))
                            files.Add(new { group = Path.GetFileName(dir), name = file.Name, id = ExportId(file.FullName),
                                size = file.Length, modified = file.LastWriteTimeUtc.ToString("o") });
                    }
                    return new { clips, files, issues = issues.Distinct().ToArray(), unmatched = waves.Keys.Count(id => !used.Contains(id)) };
                }
            }
        }

        // Only artifacts created by this app and unchanged since generation
        // may be replaced. A user's edits and any legacy course notes survive.
        internal string WriteStudy(Map data)
        {
            var folder = LocalName(Field(data, "folder"), 64);
            var group = Field(data, "group");
            string name = LocalName(Field(data, "name"), 190), body = Field(data, "content");
            if (String.IsNullOrWhiteSpace(body) || body.Length > 2200000 ||
                !(group == Reviews && name.EndsWith(".md", StringComparison.Ordinal) ||
                  group == Texts && name.EndsWith(".txt", StringComparison.Ordinal))) throw new InvalidOperationException("整理稿的类型或内容无效。");
            var home = Path.Combine(Folder, folder);
            string directory = Path.Combine(home, group);
            lock (studyGate)
            using (var locks = new DirectoryLocks(Folder))
            {
                CreatePinned(locks, home);
                CreatePinned(locks, directory);
                var content = body.TrimEnd() + "\n";
                // Keep transcripts plain for text editors. Reuse identical
                // files and retain earlier versions when the text changes.
                string managed = group == Texts ? content : content + "<!-- CourseDesk sha256=" + Digest(content) + " -->\n";
                for (int i = 0; i < 40; i++)
                {
                    string candidate = i == 0 ? name : Path.GetFileNameWithoutExtension(name) + " (" + (i + 1) + ")" + Path.GetExtension(name);
                    var path = Path.Combine(directory, candidate);
                    bool exists = File.Exists(path);
                    if (exists)
                    {
                        var prior = ReadSmall(path, 10000000);
                        if (managed == prior) return candidate;
                        if (group == Texts) continue;
                        var mark = Regex.Match(prior, @"<!-- CourseDesk sha256=([0-9a-f]{64}) -->\n\z");
                        if (!mark.Success || Digest(prior.Substring(0, mark.Index)) != mark.Groups[1].Value) continue;
                    }
                    Commit(path, managed, exists);
                    return candidate;
                }
                throw new InvalidOperationException("同名整理稿过多，请先核对笔记库。");
            }
        }

        internal string ReadStudy(Map data)
        {
            var folder = LocalName(Field(data, "folder"), 64);
            string dir = Field(data, "group"), name = LocalName(Field(data, "name"), 200);
            if (!(dir == Reviews || dir == Texts || dir == Drafts) ||
                !(name.EndsWith(".md", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".txt", StringComparison.OrdinalIgnoreCase)))
                throw new InvalidOperationException("请选择课程笔记。");
            var home = Path.Combine(Folder, folder, dir);
            using (var locks = new DirectoryLocks(home))
            using (var input = OpenWave(Path.Combine(home, name), Key(data, "fileId")))
            {
                if (input == null || input.Length > 6000000) throw new InvalidOperationException("文件已移动或过长，请在笔记库打开。");
                using (var reader = new StreamReader(input, Utf8, true))
                {
                    var text = reader.ReadToEnd();
                    if (text.Length > 2000000) throw new InvalidOperationException("笔记内容过长，请在笔记库打开。");
                    return Regex.Replace(text, @"(?m)^<!-- (?:/)?CourseDesk[^\n]*-->\r?\n?", "");
                }
            }
        }
    }
}
