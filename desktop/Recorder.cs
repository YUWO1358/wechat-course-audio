using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace CourseDesk
{
    // One device lease for the queue. Each recording has its own helper and
    // can only be stopped or exported through the pipe that started it.
    internal sealed class Recorder : IDisposable
    {
        private readonly object state = new object();
        private readonly object operations = new object();
        private CancellationTokenSource lifetime = new CancellationTokenSource();
        private Task restoring;
        private bool disposed;
        private Port devices;
        private volatile Port lesson;
        private CableBackup backup;
        internal string BackupIdentity => backup?.Identity;
        // All writes are serialized by operations. Losing the recording port
        // is not a stop acknowledgement, even if the player has been muted.
        private bool stopUnconfirmed;
        private string endpoints;
        private volatile string interrupted;

        public event Action<string> Interrupted;

        public Recorder() { }

        public Task<string> ProbeAsync() => Run(token =>
        {
            if (lesson != null) throw new InvalidOperationException("正在录音，请结束后再检查设备。");
            if (Audio.HasSnapshot())
                throw new InvalidOperationException("设备恢复待确认。请先确认微信已停录，再到设置点「恢复设备」。");
            Query("probe", "ready", token);
            return "虚拟扬声器和麦克风已就绪";
        });

        public Task<string> InspectAsync(bool open = false) => Run(token =>
        {
            if (lesson != null) throw new InvalidOperationException("正在录音，请结束后再检查录音笔。");
            Query(open ? "openRecorder" : "inspect", "found", token);
            return "已找到微信 AI 录音笔的「开始录音」按钮";
        });

        public Task RecoverAsync() => Run(token =>
        {
            if (devices != null) throw new InvalidOperationException("请先结束当前录音任务，再恢复设备。");
            var result = Query("recoverInput", "restored", CancellationToken.None);
            stopUnconfirmed = false;
            return result;
        });

        private static Reply Query(string action, string expected, CancellationToken token)
        {
            using (var port = new Port())
            {
                port.Send(action);
                return port.Expect(expected, 12000, token);
            }
        }

        public Task RouteAsync() => Run(token =>
        {
            if (devices != null) throw new InvalidOperationException("已切换设备，请勿重复开始。");
            var port = new Port();
            try
            {
                // Don't cancel in the middle of a device change. RestoreAsync
                // waits for this operation, then releases the acknowledged lease.
                port.Send("route");
                port.Expect("routed", 18000);
                stopUnconfirmed = false;
                devices = port;
                port.Listen();
                endpoints = ReadAudio(Audio.DesktopRoute);
                token.ThrowIfCancellationRequested();
                _ = WatchAsync(port, endpoints, token);
                return true;
            }
            catch (Exception failure)
            {
                if (devices != null) ReleaseDevices();
                else
                {
                    port.Dispose();
                    // A timed-out or disconnected helper may have written
                    // the encrypted snapshot without replying "routed".
                    if (port.Pending != null && (!port.Pending.IsCompleted || port.Pending.Result.state != "error"))
                        throw RecoverAfterFailure(failure);
                }
                throw;
            }
        });

        public Task StartAsync(CableBackup.Target target = null) => Run(token =>
        {
            if (lesson != null) throw new InvalidOperationException("本节录音尚未结束。");
            if (target != null) CableBackup.Device();
            VerifyRoute();
            var port = new Port();
            try
            {
                port.Send("lesson");
                port.Expect("confirm", 17000, token);
                VerifyRoute();
                token.ThrowIfCancellationRequested();
                stopUnconfirmed = true;
                port.Send("confirm");
                // A click is now possible. Keep ownership during cancellation
                // until we know whether there is a session to finish.
                port.Expect("recording", 14000);
                port.Listen();
                lesson = port;
                VerifyRoute();
                token.ThrowIfCancellationRequested();
                if (target != null) backup = new CableBackup(target);
                return true;
            }
            finally
            {
                if (lesson != port) port.Dispose();
            }
        });

        private const string CheckRecording = "请手动确认微信 AI 录音笔是否仍在录音。";

        public Task<object> FinishAsync(bool export = true, bool interrupted = false, Action<CableBackup.Result> archive = null,
            bool copyOriginal = false)
            => Run(token => EndLesson(export, token, interrupted, archive, copyOriginal));

        private object EndLesson(bool export, CancellationToken token, bool partial = false, Action<CableBackup.Result> archive = null,
            bool copyOriginal = false)
        {
            var port = lesson;
            if (port == null) throw new InvalidOperationException("没有可结束的本节录音。");
            lesson = null;
            // Finalize PCM before waiting for the summary. A disk error must
            // never prevent the owned WeChat recording from ending.
            var local = backup;
            backup = null;
            CableBackup.Result audio = null;
            try { audio = local?.End(export && !partial && !token.IsCancellationRequested && !port.Pending.IsCompleted); }
            catch (Exception) { audio = new CableBackup.Result { path = "", seconds = 0, warning = "请核对本地音频文件。" }; }
            try
            {
                if (audio != null && String.IsNullOrEmpty(audio.warning) && archive != null)
                {
                    try { archive(audio); }
                    catch { audio.receiptWarning = "音频已保存，未能写入区间凭据，请在课程库核对。"; }
                }
                bool backed = !partial && audio != null && String.IsNullOrEmpty(audio.warning)
                    && audio.seconds > 0 && !String.IsNullOrEmpty(audio.path);
                var result = FinishPort(port, export && !token.IsCancellationRequested, backed, token, copyOriginal);
                stopUnconfirmed = false;
                if (result.state == "pendingSummary")
                    return new { recordingStopped = true, summaryPending = true, audio };
                string summary = result.summary;
                if (audio != null || !String.IsNullOrEmpty(result.transcript)) return new { summary, audio, result.transcript };
                return summary;
            }
            catch (OperationCanceledException) { throw; }
            catch (InvalidOperationException error) when (error.Message.StartsWith("微信录音已结束，", StringComparison.Ordinal)) { throw; }
            catch (Exception error) { throw new InvalidOperationException(error.Message + CheckRecording, error); }
            finally
            {
                // A failed summary can still carry an explicit stop receipt.
                // Do not infer it from a translated exception or pipe exit.
                if (port.Pending?.Status == TaskStatus.RanToCompletion && port.Pending.Result.recordingStopped)
                    stopUnconfirmed = false;
            }
        }

        private static Reply FinishPort(Port port, bool export, bool backed, CancellationToken token, bool copyOriginal)
        {
            using (port)
            {
                if (port.Pending.IsCompleted) throw port.Failure("微信录音已意外结束。");
                if (!export)
                {
                    // The same pipe still verifies the session, both snapshots
                    // of the stop button, and completion in the original window.
                    port.Send("stopLesson", listening: true);
                    port.Expect("stopped", 15000);
                    return new Reply { state = "stopped", summary = "" };
                }
                port.Send(!backed ? "finish" : copyOriginal ? "finishBackedText" : "finishBacked", listening: true);
                try
                {
                    // The native helper verifies window, session, selected note
                    // and document identity. Only a finalized audio backup
                    // enables a separate pending-summary receipt.
                    var reply = port.Expect("notes", backed ? (copyOriginal ? 775000 : 750000) : 1230000, token, backed);
                    if (reply.state == "pendingSummary") return reply;
                    string text = reply.summary;
                    if (String.IsNullOrWhiteSpace(text) || text.Length > 130000)
                        throw new InvalidOperationException("微信摘要为空或过长，请在录音笔中查看。");
                    reply.summary = text.Trim();
                    return reply;
                }
                catch (OperationCanceledException)
                {
                    // Closing the app must not kill the helper before its stop
                    // click, or keep Windows routed during summary generation.
                    var timer = Stopwatch.StartNew();
                    while (timer.ElapsedMilliseconds < 12000)
                    {
                        if (port.Pending.IsCompleted)
                        {
                            port.Expect("notes", 0, token: default, allowPending: backed);
                            break;
                        }
                        if (ReadAudio(Audio.Check) == "ready") break;
                        Thread.Sleep(200);
                    }
                    if (timer.ElapsedMilliseconds >= 12000)
                        throw new InvalidOperationException("未确认本节录音已结束，请检查微信录音笔。");
                    throw;
                }
            }
        }

        private static string ReadAudio(Func<string> read)
        {
            Exception failure = null;
            var pending = Task.Run(() =>
            {
                try { return read(); }
                catch (Exception error) { failure = error; return null; }
            });
            if (Task.WaitAny(new Task[] { pending }, 3000) < 0)
                throw new TimeoutException("检查 Windows 音频设备超时，请检查声音设置。");
            if (failure != null)
                throw new InvalidOperationException("无法核验当前音频设备。" + failure.Message, failure);
            return pending.GetAwaiter().GetResult();
        }

        private void VerifyRoute()
        {
            if (devices == null) throw new InvalidOperationException("请先切换到虚拟音频设备。");
            if (interrupted != null) throw new InvalidOperationException(interrupted);
            if (devices.Pending.IsCompleted) throw devices.Failure("设备助手已退出，请检查 Windows 默认设备。");
            if (ReadAudio(Audio.DesktopRoute) != endpoints)
                throw new InvalidOperationException("默认音频设备已变化，请重新开始录音。");
        }

        // Raised on a worker thread. The host mutes the player before restoring.
        private async Task WatchAsync(Port port, string route, CancellationToken token)
        {
            try
            {
                while (true)
                {
                    await Task.Delay(350, token).ConfigureAwait(false);
                    if (port.Pending.IsCompleted) throw port.Failure("设备助手已退出，请检查 Windows 默认设备。");
                    var active = lesson;
                    if (active != null && active.Pending.IsCompleted && active == lesson)
                        throw active.Failure("微信录音已意外结束。");
                    if (ReadAudio(Audio.DesktopRoute) != route)
                        throw new InvalidOperationException("默认音频设备已变化，请检查声音设置。");
                }
            }
            catch (Exception failure)
            {
                string message = failure.Message + (lesson != null ? CheckRecording : "");
                lock (state)
                {
                    if (token.IsCancellationRequested) return;
                    interrupted = message;
                }
                Interrupted?.Invoke(message);
            }
        }

        // Blocking pipe reads run off the UI thread. Restore can cancel a
        // pending confirmation/summary without racing another writer.
        private Task<T> Run<T>(Func<CancellationToken, T> operation)
        {
            lock (state)
            {
                if (disposed || restoring != null)
                    return Task.FromException<T>(new InvalidOperationException("正在关闭录音助手，请稍候。"));
                var token = lifetime.Token;
                return Task.Run(() =>
                {
                    lock (operations)
                    {
                        if (token.IsCancellationRequested) throw new OperationCanceledException("录音任务已取消。");
                        try { return operation(token); }
                        catch (OperationCanceledException) { throw new OperationCanceledException("录音任务已取消。"); }
                    }
                });
            }
        }

        public Task RestoreAsync()
        {
            lock (state)
            {
                if (restoring != null) return restoring;
                if (lifetime == null) return Task.CompletedTask;
                lifetime.Cancel();
                return restoring = Task.Run(() =>
                {
                    lock (operations)
                    {
                        Exception failure = null;
                        try
                        {
                            if (lesson != null) EndLesson(false, CancellationToken.None);
                        }
                        catch (Exception error) { failure = error; }
                        try { ReleaseDevices(); }
                        catch (Exception error)
                        {
                            throw new InvalidOperationException(failure?.Message + error.Message, error);
                        }
                        finally
                        {
                            lock (state)
                            {
                                lifetime.Dispose();
                                lifetime = disposed ? null : new CancellationTokenSource();
                                restoring = null;
                                interrupted = null;
                            }
                        }
                        if (failure != null) throw failure;
                    }
                });
            }
        }

        private void ReleaseDevices()
        {
            var port = devices;
            devices = null;
            if (port == null) return;
            try
            {
                using (port)
                {
                    if (port.Pending.IsCompleted) throw port.Failure("设备助手已提前退出。");
                    port.Send(stopUnconfirmed ? "holdInput" : "restore", listening: true);
                    port.Expect("restored", 12000);
                }
            }
            catch (Exception failure) { throw RecoverAfterFailure(failure); }
        }

        private static Exception RecoverAfterFailure(Exception failure)
        {
            if (failure.Message.Contains(Audio.InputHeld)) return failure;
            // Recovery only replays the helper's saved snapshot, under its
            // device mutex. It cannot guess a new physical mic or speaker.
            try { Query("recover", "restored", CancellationToken.None); }
            catch (Exception error)
            {
                if (error.Message.Contains(Audio.InputHeld)) return error;
                return new InvalidOperationException(failure.Message + "请尝试手动恢复设备。" + error.Message, error);
            }
            return new InvalidOperationException(failure.Message + "已执行设备恢复，请确认 Windows 声音设置。", failure);
        }

        public void Dispose()
        {
            lock (state) disposed = true;
            RestoreAsync().GetAwaiter().GetResult();
        }

        private sealed class Reply
        {
            public string state { get; set; }
            public string message { get; set; }
            public string summary { get; set; }
            public string transcript { get; set; }
            public bool recordingStopped { get; set; }
        }

        private sealed class Port : IDisposable
        {
            private readonly Process process;
            private readonly BinaryWriter writer;
            private readonly BinaryReader reader;
            public Task<Reply> Pending { get; private set; }

            public Port()
            {
                var directory = AppDomain.CurrentDomain.BaseDirectory;
                var path = Path.Combine(directory, "WeChatCourseAudio.exe");
                if (!File.Exists(path)) throw new InvalidOperationException("找不到同目录的 WeChatCourseAudio.exe，请完整解压桌面版。");
                try
                {
                    process = Process.Start(new ProcessStartInfo(path, "desktop")
                    {
                        WorkingDirectory = directory,
                        UseShellExecute = false,
                        RedirectStandardInput = true,
                        RedirectStandardOutput = true,
                        CreateNoWindow = true
                    });
                    writer = new BinaryWriter(process.StandardInput.BaseStream);
                    reader = new BinaryReader(process.StandardOutput.BaseStream);
                }
                catch (Exception error)
                {
                    process?.Dispose();
                    throw new InvalidOperationException("无法启动本机录音助手，请检查桌面版文件。", error);
                }
            }

            public void Send(string action, bool listening = false)
            {
                var data = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(new { action, speakers = true }));
                try
                {
                    writer.Write(data.Length);
                    writer.Write(data);
                    writer.Flush();
                }
                catch (Exception error)
                {
                    throw new InvalidOperationException("无法向录音助手发送指令，请检查微信录音笔。", error);
                }
                if (!listening) Listen();
            }

            public void Listen()
            {
                // A queue can keep both pipes open for hours. Avoid tying up
                // thread-pool workers needed for cancellation and UI dispatch.
                Pending = Task.Factory.StartNew(() =>
                {
                    try
                    {
                        int length = reader.ReadInt32();
                        if (length < 1 || length > 1048576) throw new InvalidDataException();
                        byte[] bytes = reader.ReadBytes(length);
                        if (bytes.Length != length) throw new EndOfStreamException();
                        var json = new UTF8Encoding(false, true).GetString(bytes);
                        return new JavaScriptSerializer().Deserialize<Reply>(json) ?? new Reply();
                    }
                    catch (Exception error)
                    {
                        return new Reply { state = "lost", message = "录音助手连接中断或回复无效。" + error.Message };
                    }
                }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
            }

            public Exception Failure(string fallback)
            {
                var reply = Pending.GetAwaiter().GetResult();
                if (reply.state == "recording") return new InvalidOperationException("微信已有录音，请先结束原录音。");
                return new InvalidOperationException(String.IsNullOrWhiteSpace(reply.message) ? fallback : reply.message);
            }

            public Reply Expect(string state, int milliseconds, CancellationToken token = default, bool allowPending = false)
            {
                if (Task.WaitAny(new Task[] { Pending }, milliseconds, token) < 0)
                    throw new TimeoutException("等待录音助手超时，请检查微信录音笔和 Windows 声音设置。");
                var reply = Pending.GetAwaiter().GetResult();
                if (reply.state != state && !(allowPending && state == "notes" && reply.state == "pendingSummary"))
                    throw Failure("录音助手回复异常，请确认使用了配套的桌面版助手。");
                return reply;
            }

            public void Dispose()
            {
                try
                {
                    writer.Dispose();
                    if (!process.WaitForExit(1000))
                    {
                        process.Kill();
                        process.WaitForExit(2000);
                    }
                }
                catch (InvalidOperationException) when (process.HasExited) { }
                catch (Exception error) { throw new InvalidOperationException("录音助手未能正常退出，请检查 Windows 设备和录音笔。", error); }
                finally
                {
                    reader.Dispose();
                    process.Dispose();
                }
            }
        }
    }
}
