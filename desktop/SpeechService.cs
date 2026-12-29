using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    internal sealed class SpeechService : IDisposable
    {
        private readonly NoteVault vault;
        private readonly SpeechModel model;
        private readonly Action<object> notify;
        private readonly object gate = new object();
        private CancellationTokenSource active;
        private Worker first, second;
        private volatile bool dual;
        private bool downgraded;
        private string terms;
        private bool closed;
        private string operation;
        internal bool Busy { get { lock (gate) return active != null; } }
        internal SpeechService(NoteVault vault, string root, Action<object> notify)
        {
            this.vault = vault;
            model = new SpeechModel(root);
            this.notify = notify;
        }
        internal object Status()
        {
            lock (gate) return new { installed = model.Present() && !model.NeedsRepair,
                needsRepair = model.NeedsRepair, busy = active != null, operation,
                parallelAvailable = CanStartDual || dual, version = SpeechModel.Revision, size = model.Total, package = SpeechModel.PackageName };
        }
        internal static string Vocabulary(string words)
        {
            var entries = Regex.Split((words ?? "").Trim(), @"[、，,；;\r\n]+")
                .Select(s => s.Trim()).Where(s => s.Length != 0).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            string value = String.Join(",", entries);
            if (entries.Length > 60 || value.Length > 300 || entries.Any(s => s.Length > 32 || s.Any(Char.IsControl)))
                throw new InvalidOperationException("每个专业词最多 32 字，共 60 词、300 字以内。");
            return value;
        }
        internal Task<object> Begin(string kind, Map data = null, string zip = null)
        {
            CancellationTokenSource source;
            lock (gate)
            {
                if (active != null || closed) throw new InvalidOperationException("请先等待当前模型操作结束。");
                active = source = new CancellationTokenSource();
                operation = kind;
            }
            return Task.Run<object>(() =>
            {
                var token = source.Token;
                try
                {
                    if (kind == "transcribe") return vault.Transcribe(data, this, token);
                    CloseChild();
                    if (kind == "verify") model.Verify(token);
                    else if (kind == "install")
                    {
                        var watch = Stopwatch.StartNew();
                        model.Install(zip, token, (name, bytes) =>
                        {
                            if (watch.ElapsedMilliseconds < 250 && bytes < model.Total && bytes != 0) return;
                            watch.Restart();
                            notify(new { type = "modelProgress", name, bytes, total = model.Total });
                        });
                    }
                    else throw new ArgumentException();
                    return new { installed = true };
                }
                catch (Exception ex)
                {
                    CloseChild();
                    if (token.IsCancellationRequested) throw new InvalidOperationException("已暂停，已保存的分段和已下载的文件会保留。");
                    if (ex is System.Net.WebException) throw new InvalidOperationException("下载未完成，可稍后续传，或选择离线模型包。");
                    if (ex is EndOfStreamException && kind == "transcribe")
                        throw new InvalidOperationException("识别进程已退出。请检查模型、可用内存和运行库后继续。");
                    throw;
                }
                finally
                {
                    lock (gate)
                    {
                        if (closed) CloseChild();
                        active = null; operation = null;
                        source.Dispose();
                    }
                }
            });
        }
        internal void Stop()
        {
            lock (gate)
            {
                if (active != null) active.Cancel();
                else CloseChild();
            }
        }
        public void Dispose()
        {
            lock (gate) { closed = true; Stop(); }
        }

        // The installer reports a recommendation, never the user's CPU or memory size.
        internal static bool CanStartDual => EnoughMemory();
        internal static bool CanRunPair(int processors, ulong availableBytes, ulong minimumGiB)
            => processors >= 4 && availableBytes >= (minimumGiB << 30);

        private static bool EnoughMemory(ulong minimumGiB = 8)
        {
            try
            {
                return CanRunPair(Environment.ProcessorCount,
                    new Microsoft.VisualBasic.Devices.ComputerInfo().AvailablePhysicalMemory, minimumGiB);
            }
            catch { return false; }
        }
        internal void Progress(string audioId, double seconds, double duration, int lines)
            => notify(new { type = "localProgress", audioId, seconds, duration, lines, workers = second == null ? 1 : 2 });

        internal void Prepare(string vocabulary, bool parallel, CancellationToken stop)
        {
            stop.ThrowIfCancellationRequested();
            bool preferDual = parallel && !downgraded && (dual || CanStartDual);
            if (first != null && first.Alive && terms == vocabulary && dual == preferDual)
            {
                if (dual && !EnoughMemory(2)) UseSingle(stop);
                return;
            }
            CloseChild();
            model.Verify(stop);
            stop.ThrowIfCancellationRequested();
            terms = vocabulary;
            dual = preferDual && CanStartDual;
            first = new Worker();
            first.Open(model.Home, vocabulary, dual ? 2 : 4);
        }

        private void CloseChild()
        {
            first?.Dispose();
            second?.Dispose();
            first = second = null;
            dual = false;
            downgraded = false;
        }

        private void UseSingle(CancellationToken stop)
        {
            stop.ThrowIfCancellationRequested();
            second?.Dispose();
            second = null;
            dual = false;
            downgraded = true;
        }

        // Failure of a secondary child should not discard a perfectly usable
        // first recognizer. Do not swallow invalid results or cancellations.
        private bool SpareAvailable(CancellationToken stop)
        {
            if (second != null) return true;
            try
            {
                second = new Worker();
                second.Open(model.Home, terms, 2);
                return true;
            }
            catch (Exception ex) when (ex is IOException || ex is System.ComponentModel.Win32Exception) { }
            UseSingle(stop);
            return false;
        }

        internal List<int[]> Split(byte[] audio, CancellationToken stop) => first.Split(audio, stop);

        // Only independent speech spans run concurrently. Commit in sample
        // order, so a pause always represents a contiguous verified prefix.
        internal IEnumerable<SpeechLine> DecodeSegments(byte[] audio, List<int[]> spans, CancellationToken stop)
        {
            for (int i = 0; i < spans.Count; i++)
            {
                stop.ThrowIfCancellationRequested();
                if (dual && (second != null && !second.Alive || !EnoughMemory(2))) UseSingle(stop);
                var a = spans[i];
                if (dual && i + 1 < spans.Count && SpareAvailable(stop))
                {
                    var b = spans[++i];
                    var primary = Task.Run(() => first.Decode(audio, a, stop), stop);
                    var spare = Task.Run(() => second.Decode(audio, b, stop), stop);
                    SpeechLine[] lines;
                    try { lines = Task.WhenAll(primary, spare).GetAwaiter().GetResult(); }
                    catch (IOException) when (primary.Status == TaskStatus.RanToCompletion && !stop.IsCancellationRequested)
                    {
                        UseSingle(stop);
                        lines = new[] { primary.Result, null };
                    }
                    yield return lines[0];
                    stop.ThrowIfCancellationRequested();
                    yield return lines[1] ?? first.Decode(audio, b, stop);
                }
                else yield return first.Decode(audio, a, stop);
            }
        }

        private sealed class Worker : IDisposable
        {
            private Process child;
            private BinaryWriter writer;
            private BinaryReader reader;
            internal bool Alive => child != null && !child.HasExited;

            internal void Open(string home, string vocabulary, int threads)
            {
                var exe = typeof(SpeechService).Assembly.Location;
                var start = new ProcessStartInfo(exe, "--speech-worker") {
                    WorkingDirectory = home, UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
                };
                child = Process.Start(start);
                child.ErrorDataReceived += (sender, e) => { }; // Drain native logs; keep them out of the UI and disk.
                child.BeginErrorReadLine();
                var enc = new UTF8Encoding(false, true);
                writer = new BinaryWriter(child.StandardInput.BaseStream, enc, true);
                reader = new BinaryReader(child.StandardOutput.BaseStream, enc, true);
                writer.Write(vocabulary); writer.Write((byte)threads); writer.Flush();
            }
            public void Dispose()
            {
                var proc = child;
                child = null;
                if (proc == null) return;
                try
                {
                    if (!proc.HasExited && writer != null) { writer.Write((byte)0); writer.Flush(); }
                }
                catch (Exception) { }
                try { if (!proc.HasExited && !proc.WaitForExit(700)) proc.Kill(); } catch (Exception) { }
                reader = null; writer = null;
                proc.Dispose();
            }

            private T Exchange<T>(int mode, byte[] audio, int first, int last, Func<T> reply, CancellationToken stop)
            {
                var process = child;
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop))
                using (timeout.Token.Register(() => { try { if (!process.HasExited) process.Kill(); } catch (Exception) { } }))
                {
                    timeout.CancelAfter(TimeSpan.FromMinutes(4));
                    stop.ThrowIfCancellationRequested();
                    writer.Write((byte)mode); writer.Write(last - first);
                    writer.Write(audio, first * 2, (last - first) * 2); writer.Flush();
                    var result = reply();
                    stop.ThrowIfCancellationRequested();
                    return result;
                }
            }

            internal List<int[]> Split(byte[] audio, CancellationToken stop)
            {
                return Exchange(1, audio, 0, audio.Length / 2, () =>
                {
                    int n = reader.ReadInt32(), previous = 0;
                    if (n < 0 || n > 512) throw new InvalidDataException("分段数量异常。");
                    var parts = new List<int[]>();
                    for (int i = 0; i < n; i++)
                    {
                        int a = reader.ReadInt32(), b = reader.ReadInt32();
                        if (a < previous || b <= a || b > audio.Length / 2 || b - a > 25 * SpeechWorker.Rate)
                            throw new InvalidDataException("语音分段位置异常。");
                        parts.Add(new[] { a, b });
                        previous = b;
                    }
                    return parts;
                }, stop);
            }
            internal SpeechLine Decode(byte[] audio, int[] span, CancellationToken stop) =>
                Exchange(2, audio, span[0], span[1], () => new SpeechLine {
                    First = span[0], Last = span[1], Text = reader.ReadString(), Review = reader.ReadBoolean()
                }, stop);
        }
    }
}
