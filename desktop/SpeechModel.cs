using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Threading;
using System.Web.Script.Serialization;

namespace CourseDesk
{
    // The manifest is compiled into the trusted program. ZIPs cannot supply
    // paths, executables, a different model version, or their own checksums.
    internal sealed class SpeechModel
    {
        internal const string Revision = "qwen3-asr-06-int8-20260325-v1";
        internal const string PackageName = "CourseDesk-Qwen3-ASR-0.6B-int8-v1.zip";
        private sealed class Asset
        {
            public string Name { get; set; }
            public string Url { get; set; }
            public string Sha256 { get; set; }
            public long Size { get; set; }
        }
        private readonly Asset[] assets;
        internal readonly string Home;
        private volatile bool needsRepair;
        internal bool NeedsRepair => needsRepair;
        internal long Total => assets.Sum(a => a.Size);
        internal SpeechModel(string root)
        {
            Home = Path.Combine(root, "Speech", Revision);
            using (var reader = new StreamReader(typeof(SpeechModel).Assembly.GetManifestResourceStream("CourseDesk.speech-model.json")))
                assets = new JavaScriptSerializer().Deserialize<Asset[]>(reader.ReadToEnd());
        }
        private string PathOf(Asset asset) => Path.Combine(Home, asset.Name.Replace('/', '\\'));
        private static bool Regular(string path)
        {
            if (!File.Exists(path)) return false;
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("模型目录包含链接，请选用普通文件。");
            return true;
        }
        internal bool Present()
        {
            if (!Directory.Exists(Home)) return false;
            if (!Directory.Exists(Path.Combine(Home, "tokenizer"))) return false;
            using (NoteVault.LockFolder(Path.Combine(Home, "tokenizer")))
                return assets.All(a => Regular(PathOf(a)) && new FileInfo(PathOf(a)).Length == a.Size);
        }
        private static bool Valid(string file, Asset asset)
        {
            if (!Regular(file) || new FileInfo(file).Length != asset.Size) return false;
            using (var stream = NoteVault.OpenWave(file, null))
            using (var sha = new SHA256Cng())
                return String.Equals(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", ""), asset.Sha256, StringComparison.OrdinalIgnoreCase);
        }
        internal void Verify(CancellationToken stop)
        {
            if (!Present()) throw new InvalidOperationException("请先在「下载与 AI 配置」安装本地语音模型。");
            using (NoteVault.LockFolder(Path.Combine(Home, "tokenizer")))
            foreach (var asset in assets)
            {
                stop.ThrowIfCancellationRequested();
                if (Valid(PathOf(asset), asset)) continue;
                needsRepair = true;
                throw new InvalidOperationException("模型校验未通过，请重新下载或导入模型包。");
            }
            needsRepair = false;
        }

        // Accept the original archive layout only. GetEntry returns the first
        // entry, which could otherwise differ from the entry whose size passed.
        private void ValidateArchive(ZipArchive zip)
        {
            if (zip.Entries.Count < assets.Length || zip.Entries.Count > assets.Length + 1 ||
                zip.Entries.Select(e => e.FullName).Distinct(StringComparer.OrdinalIgnoreCase).Count() != zip.Entries.Count ||
                zip.Entries.Any(e => e.FullName != "SpeechNotices.txt" &&
                    !assets.Any(a => a.Name == e.FullName && a.Size == e.Length)) ||
                assets.Any(a => zip.GetEntry(a.Name) == null))
                throw new InvalidDataException("请选择原始模型包 " + PackageName + "，无需解压。");
        }

        // Roll back just an interrupted HTTP range. A complete but bad file
        // never replaces a good one, and is not used again as a partial.
        private static void Copy(Stream input, FileStream output, long length, CancellationToken stop, Action<long> progress)
        {
            var buffer = new byte[131072];
            while (length > 0)
            {
                stop.ThrowIfCancellationRequested();
                int n = input.Read(buffer, 0, (int)Math.Min(length, buffer.Length));
                if (n == 0) throw new EndOfStreamException("模型文件不完整，请重试。");
                output.Write(buffer, 0, n);
                length -= n;
                progress(output.Position);
            }
            if (input.ReadByte() != -1) throw new InvalidDataException("模型大小与清单不符。");
        }
        private const int Block = 16 * 1024 * 1024;

        // A server can ignore Range and return the complete object. Skip the
        // already cached prefix instead of overwriting it during a retry.
        private static void Receive(Stream input, FileStream file, long size, long to, bool whole,
            long length, string contentRange, CancellationToken stop, Action<long> progress)
        {
            long from = file.Length;
            if (!whole && !String.Equals(contentRange, "bytes " + from + "-" + to + "/" + size, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("下载范围不匹配，请改用离线包。");
            long expected = whole ? size : to - from + 1;
            if (length >= 0 && length != expected)
                throw new InvalidDataException("下载长度不匹配，请重试或改用离线包。");
            file.Position = from;
            if (whole && from > 0)
            {
                var skip = new byte[131072];
                for (long left = from; left > 0;)
                {
                    stop.ThrowIfCancellationRequested();
                    int n = input.Read(skip, 0, (int)Math.Min(left, skip.Length));
                    if (n == 0) throw new EndOfStreamException("模型文件不完整，请重试。");
                    left -= n;
                }
                expected -= from;
            }
            try
            {
                Copy(input, file, expected, stop, progress);
                file.Flush(true);
            }
            catch
            {
                // A complete response interrupted at a non-block boundary
                // can restart from the last full block. Final SHA-256 is mandatory.
                file.SetLength(whole ? Math.Max(from, file.Position / Block * Block) : from);
                throw;
            }
        }
        private static void Fetch(Asset asset, FileStream file, CancellationToken stop, Action<long> progress)
        {
            while (file.Length < asset.Size)
            {
                stop.ThrowIfCancellationRequested();
                long from = file.Length, to = Math.Min(from + Block, asset.Size) - 1;
                var url = asset.Url + (asset.Size > Block ? "?download=true&chunk=" + from / Block : "");
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.UserAgent = "CourseDesk/0.4";
                req.Timeout = 45000;
                req.ReadWriteTimeout = 60000;
                if (asset.Size > Block || from > 0) req.AddRange(from, to);
                using (stop.Register(req.Abort))
                using (var response = (HttpWebResponse)req.GetResponse())
                {
                    if (response.ResponseUri.Scheme != Uri.UriSchemeHttps)
                        throw new InvalidDataException("下载地址异常。");
                    bool whole = response.StatusCode == HttpStatusCode.OK;
                    if (!whole && response.StatusCode != HttpStatusCode.PartialContent)
                        throw new InvalidDataException("下载未返回模型文件，请重试或改用离线包。");
                    using (var input = response.GetResponseStream())
                        Receive(input, file, asset.Size, to, whole, response.ContentLength, response.Headers["Content-Range"], stop, progress);
                }
            }
        }

        internal void Install(string zipPath, CancellationToken stop, Action<string, long> progress)
        {
            using (var zip = zipPath == null ? null : ZipFile.OpenRead(zipPath))
            {
                if (zip != null) ValidateArchive(zip);
                stop.ThrowIfCancellationRequested();
                var tokenizer = Path.Combine(Home, "tokenizer");
                Directory.CreateDirectory(tokenizer);
                using (NoteVault.LockFolder(tokenizer))
                {
                    long done = 0;
                    foreach (var asset in assets)
                    {
                        stop.ThrowIfCancellationRequested();
                        var dst = PathOf(asset);
                        progress(asset.Name, done);
                        if (!Valid(dst, asset))
                        {
                            var part = dst + ".part";
                            if (Regular(dst)) needsRepair = true;
                            bool ready = Valid(part, asset);
                            if (!ready)
                            using (var file = NoteVault.OpenLocalPart(part))
                            {
                                // Reset corrupt or oversized partials only through
                                // the validated, exclusive handle. Keep shorter ones.
                                if (file.Length >= asset.Size) file.SetLength(0);
                                Action<long> next = n => progress(asset.Name, done + n);
                                if (zip == null) Fetch(asset, file, stop, next);
                                else
                                {
                                    file.SetLength(0);
                                    using (var input = zip.GetEntry(asset.Name).Open())
                                        Copy(input, file, asset.Size, stop, next);
                                    file.Flush(true);
                                }
                            }
                            stop.ThrowIfCancellationRequested();
                            if (!ready && !Valid(part, asset))
                            {
                                using (var file = NoteVault.OpenLocalPart(part)) file.SetLength(0);
                                throw new InvalidDataException("模型校验失败，请重试或重新获取离线包。");
                            }
                            if (Regular(dst)) File.Replace(part, dst, null);
                            else File.Move(part, dst);
                        }
                        done += asset.Size;
                        progress(asset.Name, done);
                    }
                    needsRepair = false;
                }
            }
        }
    }
}
