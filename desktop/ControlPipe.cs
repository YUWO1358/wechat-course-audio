using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    // The MCP subprocess is disposable. The desktop owns playback and recording
    // so a client disconnect cannot abandon a device lease or end a lesson.
    internal sealed class ControlPipe : IDisposable
    {
        private static readonly string Binary = typeof(ControlPipe).Assembly.Location;
        private static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
        private static readonly int Session = Process.GetCurrentProcess().SessionId;
        private static readonly string Endpoint = "CourseDesk.Control.1." + Session + "." + User.Value;
        private readonly NamedPipeServerStream server;
        private readonly EventWaitHandle changes;
        private static string EventName(string suffix) => @"Local\" + Endpoint + suffix + ".Changed";
        private volatile bool disposed;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int pid);

        private static bool SameApp(int pid)
        {
            using (var other = Process.GetProcessById(pid))
                return other.SessionId == Session && String.Equals(other.MainModule.FileName, Binary, StringComparison.OrdinalIgnoreCase);
        }

        private static JavaScriptSerializer Serializer() => new JavaScriptSerializer { MaxJsonLength = 512000, RecursionLimit = 16 };
        private static async Task Write(Stream stream, object message)
        {
            var bytes = Encoding.UTF8.GetBytes(Serializer().Serialize(message));
            if (bytes.Length > 512000) throw new InvalidDataException();
            await stream.WriteAsync(BitConverter.GetBytes(bytes.Length), 0, 4).ConfigureAwait(false);
            await stream.WriteAsync(bytes, 0, bytes.Length).ConfigureAwait(false);
        }

        private static async Task<byte[]> ReadBytes(Stream stream, int count)
        {
            var bytes = new byte[count];
            for (int at = 0; at < count;)
            {
                int n = await stream.ReadAsync(bytes, at, count - at).ConfigureAwait(false);
                if (n <= 0) throw new EndOfStreamException();
                at += n;
            }
            return bytes;
        }

        private static async Task<Map> Read(Stream stream, int limit)
        {
            int n = BitConverter.ToInt32(await ReadBytes(stream, 4).ConfigureAwait(false), 0);
            if (n < 2 || n > limit) throw new InvalidDataException();
            var payload = await ReadBytes(stream, n).ConfigureAwait(false);
            return Serializer().Deserialize<Map>(new UTF8Encoding(false, true).GetString(payload)) ?? throw new InvalidDataException();
        }

        private static async Task<T> Timed<T>(Task<T> action, int ms)
        {
            if (await Task.WhenAny(action, Task.Delay(ms)).ConfigureAwait(false) != action)
                throw new TimeoutException();
            return await action.ConfigureAwait(false);
        }

        internal ControlPipe(string suffix, Func<string, Map, long, Task<Map>> handle)
        {
            var security = new PipeSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                PipeAccessRights.FullControl, AccessControlType.Deny));
            security.AddAccessRule(new PipeAccessRule(User, PipeAccessRights.FullControl, AccessControlType.Allow));
            server = new NamedPipeServerStream(Endpoint + suffix, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 8192, 8192, security);
            try { changes = new EventWaitHandle(false, EventResetMode.AutoReset, EventName(suffix)); }
            catch (UnauthorizedAccessException) { } // A timed status check still works.
            _ = Task.Run(() => Listen(handle));
        }

        // This wakeup carries no data. Only a fresh, authenticated status
        // response may identify a lesson or confirm a recording.
        internal void Changed() { if (!disposed) changes?.Set(); }

        internal static async Task WaitChange(string suffix, int milliseconds, CancellationToken cancel)
        {
            if (!EventWaitHandle.TryOpenExisting(EventName(suffix), out var handle))
            {
                await Task.Delay(Math.Min(1000, milliseconds), cancel);
                return;
            }
            using (handle)
            {
                var signal = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var listener = ThreadPool.RegisterWaitForSingleObject(handle,
                    (value, timeout) => signal.TrySetResult(!timeout), null, milliseconds, true);
                try
                {
                    using (cancel.Register(() => signal.TrySetCanceled())) await signal.Task;
                }
                finally { listener.Unregister(null); }
            }
        }

        private async Task Listen(Func<string, Map, long, Task<Map>> handle)
        {
            while (!disposed)
            {
                try
                {
                    await server.WaitForConnectionAsync().ConfigureAwait(false);
                    if (!GetNamedPipeClientProcessId(server.SafePipeHandle, out var pid) || !SameApp(pid)) continue;
                    var packet = await Timed(Read(server, 16384), 3000).ConfigureAwait(false);
                    var name = packet["tool"] as string;
                    var args = packet["args"] as Map;
                    DeskCommands.Validate(name, args);
                    long expires = Convert.ToInt64(packet["expires"]);
                    long delta = expires - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    var study = DeskCommands.StudyQuery(name, args);
                    if (name == DeskCommands.Open || DeskCommands.IsWait(name) || delta <= 0 || delta > (study ? 43000 : 10000)) continue;
                    var result = await Timed(handle(name, args, expires), study ? 42000 : DeskCommands.RecorderCheck(name) ? 28000 : 8500)
                        .ConfigureAwait(false);
                    await Write(server, result).ConfigureAwait(false);
                    // DisconnectNamedPipe discards unread data. Wait for the
                    // client to consume the reply, even on large queue previews.
                    await Timed(ReadBytes(server, 1), 2000).ConfigureAwait(false);
                }
                catch (Exception) when (!disposed) { /* Invalid or disconnected client. Never replay a command. */ }
                catch (Exception) { return; }
                finally
                {
                    if (!disposed) try { if (server.IsConnected) server.Disconnect(); } catch (Exception) { }
                }
            }
        }

        private static async Task<Map> Connect(string suffix, string name, Map args, int timeout)
        {
            using (var client = new NamedPipeClientStream(".", Endpoint + suffix, PipeDirection.InOut,
                PipeOptions.Asynchronous, TokenImpersonationLevel.Identification))
            {
                try { await client.ConnectAsync(timeout).ConfigureAwait(false); }
                catch (TimeoutException) { return null; }
                if (!GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid) || !SameApp(pid))
                    throw new InvalidOperationException("运行中的桌面版与 MCP 程序不在同一目录，请使用同一个版本。");
                var study = DeskCommands.StudyQuery(name, args);
                long expires = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + (study ? 41000 : 8000);
                await Write(client, new { tool = name, args, expires }).ConfigureAwait(false);
                var reply = await Timed(Read(client, 512000), study ? 44000 : DeskCommands.RecorderCheck(name) ? 30000 : 9500).ConfigureAwait(false);
                await client.WriteAsync(new byte[] { 1 }, 0, 1).ConfigureAwait(false);
                return reply;
            }
        }

        internal static bool IsRunning()
        {
            try
            {
                if (!Mutex.TryOpenExisting(@"Local\WeChatCourseDesk", out var mutex)) return false;
                mutex.Dispose();
                return true;
            }
            catch (UnauthorizedAccessException)
            {
                throw new InvalidOperationException("当前进程无权连接工作台。请在同一个 Windows 用户和桌面会话中运行。");
            }
        }

        internal static async Task<object> Invoke(string suffix, string name, Map args)
        {
            DeskCommands.Validate(name, args);
            bool launch = name == DeskCommands.Open;
            string command = launch ? DeskCommands.Status : name;
            Map answer;
            try
            {
                answer = await Connect(suffix, command, args, 1200).ConfigureAwait(false);
                if (answer == null && launch && suffix.Length == 0)
                {
                    // Only this explicit tool may launch our own GUI. No shell
                    // arguments, URLs or executables are taken from the client.
                    if (!IsRunning())
                    {
                        using (Process.Start(new ProcessStartInfo(Binary, "--controlled") {
                            WorkingDirectory = Path.GetDirectoryName(Binary), UseShellExecute = true
                        })) { }
                    }
                    for (int i = 0; i < 18 && answer == null; ++i)
                        answer = await Connect(suffix, command, args, 850).ConfigureAwait(false);
                }
            }
            catch (InvalidOperationException) { throw; }
            catch (Exception)
            {
                throw new InvalidOperationException("未收到工作台回执。请先查 desk_status 和 recording_status，勿重复开始。");
            }
            if (answer == null)
            {
                bool running = suffix.Length == 0 && IsRunning();
                if (name == DeskCommands.Status) return new Map {
                    ["connected"] = false, ["enabled"] = false, ["running"] = running,
                    ["next"] = running ? "工作台尚未响应，请稍后重新查询并核对版本。" : "调用 open_workbench 打开工作台。"
                };
                throw new InvalidOperationException(running ? "工作台正在启动或为旧版，请检查桌面版状态及版本。"
                    : "未连接到工作台，请先调用 open_workbench。");
            }
            if (answer.TryGetValue("error", out var message) && message is string problem)
                throw new InvalidOperationException(problem);
            return answer["value"];
        }

        public void Dispose() { Changed(); disposed = true; server.Dispose(); changes?.Dispose(); }
    }
}
