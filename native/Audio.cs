using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

// The host serializes Route, Recover and ResetInput with its Devices mutex.
// Checks and diagnostics never open an audio stream or change any default.
internal static class Audio
{
    public static string Session { get; private set; }
    const int Render = 0, Capture = 1, DeviceActive = 1, SessionActive = 1;
    static readonly string[] Roles = { "默认录音设备（控制台）", "默认录音设备（多媒体）", "默认通信录音设备" };
    static readonly Guid DeviceProperties = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
    static readonly Guid EndpointProperties = new Guid("1DA5D803-D492-4EDD-8C23-E0C0FFEE7F0E");
    const string CableMic = "CABLE Output", PreferredSpeaker = "CABLE In 16ch", StandardSpeaker = "CABLE Input";

    sealed class Targets
    {
        public string Input, Output, SessionId;
        public string State { get { return SessionId == null ? "ready" : "recording"; } }
    }

    public static string Check()
    {
        Session = null;
        var result = Inspect(true, false);
        Session = result.SessionId;
        return result.State;
    }

    public static string CanRoute(bool speakers)
    {
        return Inspect(false, speakers).State;
    }

    // Query active sessions on ALL inputs. The Windows default, the recorder
    // window and the lifetime of the desktop pipe are not evidence of silence.
    // No stream is opened here, and no process names leave the helper.
    public static string WeTypeInput()
    {
        try
        {
            using (var scope = new ComScope())
            {
                var devices = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
                var inputs = scope.Keep(devices.EnumAudioEndpoints(Capture, DeviceActive));
                int count = inputs.GetCount();
                if (count < 1) return "unknown";
                bool cable = false;
                for (int i = 0; i < count; i++)
                {
                    var input = scope.Keep(inputs.Item(i));
                    if (WeTypeSession(input, scope) == null) continue;
                    if (!Named(Description(input, scope), CableMic)) return "other";
                    cable = true;
                }
                return cable ? "cable" : "idle";
            }
        }
        catch { return "unknown"; }
    }

    public const string InputHeld = "已暂缓恢复默认麦克风。请先确认微信录音笔已停止，再点「恢复设备」。";

    // Even a successful stop acknowledgement must agree with Core Audio.
    // A failed observation latches for this whole restore, including the
    // communications role. A later manual retry creates a fresh guard.
    internal sealed class InputGuard
    {
        readonly Func<string> observe;
        readonly Action<int> delay;
        bool verified;
        internal bool Held { get; private set; }

        internal InputGuard(bool permitted, Func<string> read, Action<int> wait)
        {
            Held = !permitted;
            observe = read;
            delay = wait;
        }

        internal bool Allow()
        {
            if (Held) return false;
            Held = true;
            try
            {
                if (!verified)
                {
                    if (observe() != "idle") return false;
                    delay(300);
                }
                if (observe() != "idle") return false;
                verified = true;
                Held = false;
                return true;
            }
            catch { return false; }
        }
    }

    static Targets Inspect(bool strict, bool speakers)
    {
        try { return CheckOnce(strict, speakers); }
        catch (SessionOwnerExited)
        {
            // The process can exit between the session snapshot and the PID
            // lookup. Discard the entire snapshot and validate every endpoint
            // again. Device conflicts and unknown owners must still fail.
            Thread.Sleep(80);
            return CheckOnce(strict, speakers);
        }
    }

    static Targets CheckOnce(bool strict, bool speakers)
    {
        var result = new Targets();
        string failure = "无法核验 Windows 录音设备，请检查设备连接。";
        using (var scope = new ComScope())
        {
            try
            {
                var enumerator = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
                for (int role = 0; strict && role < Roles.Length; role++)
                {
                    failure = "无法读取" + Roles[role] + "，请检查 Windows 声音设置。";
                    var device = scope.Keep(enumerator.GetDefaultAudioEndpoint(Capture, role));
                    string id = device.GetId();
                    if (String.IsNullOrEmpty(id) || (role == 0 ? !Named(Description(device, scope), CableMic) : id != result.Input))
                        throw new AudioError("请先将 Windows " + Roles[role] + "设为 CABLE Output。");
                    result.Input = id;
                }

                failure = "无法核验录音设备上的微信输入法会话，请稍后再试。";
                var devices = scope.Keep(enumerator.EnumAudioEndpoints(Capture, DeviceActive));
                int count = devices.GetCount();
                bool found = false;
                for (int i = 0; i < count; i++)
                {
                    var device = scope.Keep(devices.Item(i));
                    string id = device.GetId();
                    bool isCable = strict ? id == result.Input : Named(Description(device, scope), CableMic);
                    if (isCable)
                    {
                        if (found || String.IsNullOrEmpty(id)) throw new AudioError("无法确认唯一的 CABLE Output 录音设备。");
                        result.Input = id;
                        failure = "无法读取 CABLE Output 的输入音量，请检查 Windows 声音设置。";
                        var volume = scope.Activate<IAudioEndpointVolume>(device);
                        if (volume.GetMute() || !(volume.GetMasterVolumeLevelScalar() > 0))
                            throw new AudioError("请取消 CABLE Output 静音并调高输入音量。");
                        found = true;
                        failure = "无法核验录音设备上的微信输入法会话，请稍后再试。";
                    }
                    // Scan every active endpoint, even after finding a session on the cable.
                    string session = WeTypeSession(device, scope);
                    if (session == null) continue;
                    if (!isCable)
                        throw new AudioError("微信输入法正在使用其他录音设备，请先结束该录音。");
                    result.SessionId = session;
                }
                if (!found) throw new AudioError("CABLE Output 不可用，请检查连接后重试。");
                if (speakers)
                {
                    failure = "无法读取 Windows 虚拟播放设备。";
                    var outputs = Endpoints(enumerator, scope, Render);
                    var candidates = outputs.Where(d => Named(d.Description, PreferredSpeaker)).ToArray();
                    if (candidates.Length == 0) candidates = outputs.Where(d => Named(d.Description, StandardSpeaker)).ToArray();
                    if (candidates.Length != 1) throw new AudioError("无法确认唯一可用的 CABLE In 16ch 或 CABLE Input 播放设备。");
                    result.Output = candidates[0].Id;
                }
                return result;
            }
            catch (AudioError) { throw; }
            catch (Exception ex) { throw new Exception(failure, ex); }
        }
    }

    static bool Named(string description, string name)
    {
        return String.Equals(description, name, StringComparison.OrdinalIgnoreCase);
    }

    static string Description(IMMDevice device, ComScope scope)
    {
        return Property(scope.Keep(device.OpenPropertyStore(0)), DeviceProperties, 2);
    }

    static string Property(IPropertyStore store, Guid format, int id)
    {
        var key = new PropertyKey { Format = format, Id = id };
        PropVariant value;
        store.GetValue(ref key, out value);
        try
        {
            return value.Type == 31 ? Marshal.PtrToStringUni(value.Text) : null;
        }
        finally { PropVariantClear(ref value); }
    }

    static string WeTypeSession(IMMDevice device, ComScope scope)
    {
        var manager = scope.Activate<IAudioSessionManager2>(device);
        var sessions = scope.Keep(manager.GetSessionEnumerator());
        int count = sessions.GetCount();
        for (int i = 0; i < count; i++)
        {
            var session = (IAudioSessionControl2)scope.Keep(sessions.GetSession(i));
            if (session.GetState() != SessionActive) continue;
            int pid;
            // A shared session can report a successful HRESULT but no unique owner.
            if (session.GetProcessId(out pid) != 0 || pid <= 0)
                throw new AudioError("无法确认当前录音进程，请稍后再试。");
            string name;
            try
            {
                using (var process = Process.GetProcessById(pid)) name = process.ProcessName;
            }
            catch (ArgumentException) { throw new SessionOwnerExited(); }
            catch (InvalidOperationException) { throw new SessionOwnerExited(); }
            switch (name.ToLowerInvariant())
            {
                case "wetype_update":
                case "wetype_renderer":
                case "wetype_server":
                    string identifier = session.GetSessionInstanceIdentifier();
                    if (String.IsNullOrEmpty(identifier)) throw new AudioError("无法辨认微信录音会话。");
                    return identifier;
            }
        }
        return null;
    }

    sealed class Endpoint
    {
        public string Id, Description, Name;
        public bool Array;
    }

    static List<Endpoint> Endpoints(IMMDeviceEnumerator devices, ComScope scope, int flow, bool names = false)
    {
        var list = new List<Endpoint>();
        var collection = scope.Keep(devices.EnumAudioEndpoints(flow, DeviceActive));
        int count = collection.GetCount();
        for (int i = 0; i < count; i++)
        {
            var device = scope.Keep(collection.Item(i));
            var store = scope.Keep(device.OpenPropertyStore(0));
            var item = new Endpoint { Id = device.GetId(), Description = Property(store, DeviceProperties, 2) };
            if (String.IsNullOrEmpty(item.Id)) throw new AudioError("无法确认 Windows 音频设备。");
            if (names)
            {
                item.Name = Property(store, DeviceProperties, 14) ?? item.Description;
                Guid type;
                // KS microphone array or processing microphone array. Do not
                // infer hardware from the user-editable endpoint label.
                item.Array = flow == Capture && !Named(item.Description, CableMic)
                    && Guid.TryParse(Property(store, EndpointProperties, 8), out type)
                    && (type == new Guid("DFF21BE5-F70F-11D0-B917-00A0C9223196")
                        || type == new Guid("DFF21BE6-F70F-11D0-B917-00A0C9223196"));
            }
            list.Add(item);
        }
        return list;
    }

    static string Current(IMMDeviceEnumerator devices, int flow, int role)
    {
        using (var scope = new ComScope())
        {
            var id = scope.Keep(devices.GetDefaultAudioEndpoint(flow, role)).GetId();
            if (String.IsNullOrEmpty(id)) throw new AudioError("无法确认 Windows 默认音频设备。");
            return id;
        }
    }

#if COURSE_DESKTOP
    // WebView2 plays through the Windows defaults. Compare endpoint IDs, not
    // the user-editable friendly names, including the communications roles.
    public static string DesktopRoute()
    {
        using (var scope = new ComScope())
        {
            var devices = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
            var ids = new string[2];
            foreach (int flow in new[] { Render, Capture })
            {
                var device = scope.Keep(devices.GetDefaultAudioEndpoint(flow, 0));
                var description = Description(device, scope);
                ids[flow] = device.GetId();
                if (String.IsNullOrEmpty(ids[flow])
                    || !(flow == Capture ? Named(description, CableMic)
                        : Named(description, PreferredSpeaker) || Named(description, StandardSpeaker))
                    || Current(devices, flow, 1) != ids[flow] || Current(devices, flow, 2) != ids[flow])
                    throw new AudioError("Windows 默认设备已离开虚拟线，请检查声音设置。");
            }
            return String.Join("\n", ids);
        }
    }
#endif

    public static object Defaults()
    {
        using (var scope = new ComScope())
        {
            var devices = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
            var inputs = Endpoints(devices, scope, Capture, true);
            var outputs = Endpoints(devices, scope, Render, true);
            Func<int, int, string> name = (flow, role) =>
            {
                string id = Current(devices, flow, role);
                var match = (flow == Capture ? inputs : outputs).Find(d => d.Id == id);
                return match == null ? "不可用" : match.Name;
            };
            return new {
                capture = Enumerable.Range(0, 3).Select(role => name(Capture, role)).ToArray(),
                render = Enumerable.Range(0, 3).Select(role => name(Render, role)).ToArray(),
                inputs = inputs.Select(d => d.Name).ToArray(), outputs = outputs.Select(d => d.Name).ToArray(),
                arrays = inputs.Where(d => d.Array).Select(d => d.Name).ToArray()
            };
        }
    }

    internal sealed class Change
    {
        public int Flow, Role;
        public string Before, Target;
    }

    static List<Change> Snapshot(IMMDeviceEnumerator devices, string input, string output)
    {
        var changes = new List<Change>();
        foreach (int flow in new[] { Capture, Render })
        {
            string target = flow == Capture ? input : output;
            if (target == null) continue;
            for (int role = 0; role < 3; role++)
            {
                string before = Current(devices, flow, role);
                changes.Add(new Change { Flow = flow, Role = role, Before = before, Target = target });
            }
        }
        return changes;
    }

    static void Switch(IMMDeviceEnumerator devices, IPolicyConfig policy, Change item, bool restoring)
    {
        string expected = restoring ? item.Target : item.Before;
        string desired = restoring ? item.Before : item.Target;
        string current = Current(devices, item.Flow, item.Role);
        if (current == desired) return;
        if (current != expected)
        {
            if (restoring) return; // Respect a new default chosen during the task.
            throw new AudioError("默认音频设备已变化，已取消切换。");
        }
        policy.SetDefaultEndpoint(desired, item.Role);
        for (int i = 0; i < 10; i++)
        {
            current = Current(devices, item.Flow, item.Role);
            if (current == desired) return;
            if (current != expected) break;
            Thread.Sleep(50);
        }
        throw new AudioError(restoring ? "未能确认原音频设备已恢复。" : "未能确认默认音频设备已切换。");
    }

    static void Apply(IMMDeviceEnumerator devices, IPolicyConfig policy, List<Change> changes)
    {
        foreach (var item in changes) Switch(devices, policy, item, false);
        if (changes.Any(c => Current(devices, c.Flow, c.Role) != c.Target))
            throw new AudioError("未能核验切换后的默认音频设备。");
    }

    static void Restore(List<Change> changes, bool fromDisk, bool permitInput = true)
    {
        using (var scope = new ComScope())
        {
            var devices = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
            var policy = scope.Keep((IPolicyConfig)new PolicyConfigClient());
            var failed = new List<string>();
            var restored = new List<Change>();
            var guard = new InputGuard(permitInput, WeTypeInput, Thread.Sleep);
            bool held = false;
            // Snapshot stores captures first, so release speakers first. A
            // blocked microphone must not keep routing other apps into CABLE.
            foreach (var item in changes.AsEnumerable().Reverse())
            {
                if (item.Before == item.Target) continue;
                try
                {
                    if (Current(devices, item.Flow, item.Role) != item.Target) continue;
                    if (fromDisk && item.Flow == Capture && !guard.Allow())
                    {
                        held = true;
                        continue;
                    }
                    var endpoints = Endpoints(devices, scope, item.Flow);
                    var cable = endpoints.Find(d => d.Id == item.Target);
                    if (!endpoints.Any(d => d.Id == item.Before) || cable == null
                        || (fromDisk && !(item.Flow == Capture ? Named(cable.Description, CableMic)
                            : Named(cable.Description, PreferredSpeaker) || Named(cable.Description, StandardSpeaker))))
                        throw new AudioError("原设备不可用或虚拟设备已变化。");
                    Switch(devices, policy, item, true);
                    restored.Add(item);
                }
                catch { failed.Add((item.Flow == Capture ? "录音" : "播放") + "设备" + (item.Role + 1)); }
            }
            if (held)
                throw new AudioError(InputHeld + (failed.Count > 0 ? "还有设备尚未恢复，请核对声音设置。" : ""));
            if (failed.Count > 0 || restored.Any(c => Current(devices, c.Flow, c.Role) != c.Before)
                || changes.Any(c => c.Before != c.Target && Current(devices, c.Flow, c.Role) == c.Target))
                throw new AudioError("未能恢复 Windows 默认音频设备，请连接原设备并检查声音设置。" + String.Join("、", failed));
        }
    }

    static readonly string SnapshotPath = Path.Combine(Environment.GetFolderPath(
        Environment.SpecialFolder.LocalApplicationData), "WeChatCourseAudio", "audio-route.bin");
    static readonly byte[] Entropy = Encoding.UTF8.GetBytes("cn.tongji.course_audio/defaults/v1");
    // Desktop and extension helpers share the same lease file. Older
    // helpers must reject an unacknowledged desktop route, not silently
    // ignore a new JSON flag and restore the physical input on startup.
    const string DesktopSnapshot = "desktop-input-v2\n";

    internal static string EncodeChanges(List<Change> changes)
    {
        string json = new JavaScriptSerializer().Serialize(changes);
#if COURSE_DESKTOP
        return DesktopSnapshot + json;
#else
        return json;
#endif
    }

    internal static List<Change> DecodeChanges(string value, out bool requireConfirmation)
    {
        requireConfirmation = value.StartsWith(DesktopSnapshot, StringComparison.Ordinal);
        if (requireConfirmation) value = value.Substring(DesktopSnapshot.Length);
        return new JavaScriptSerializer().Deserialize<List<Change>>(value);
    }

    static void Save(List<Change> changes)
    {
        var data = Encoding.UTF8.GetBytes(EncodeChanges(changes));
        var encrypted = ProtectedData.Protect(data, Entropy, DataProtectionScope.CurrentUser);
        var directory = Directory.CreateDirectory(Path.GetDirectoryName(SnapshotPath));
        if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new AudioError("录音助手目录是链接，无法安全保存设备设置。");
        string temp = SnapshotPath + "." + Guid.NewGuid().ToString("N");
        try
        {
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                file.Write(encrypted, 0, encrypted.Length);
                file.Flush(true);
            }
            File.Move(temp, SnapshotPath);
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    static void RestoreSaved(List<Change> changes, bool permitInput)
    {
        try
        {
            Restore(changes, true, permitInput);
            File.Delete(SnapshotPath);
        }
        catch (AudioError) { throw; }
        catch { throw new AudioError("未能完成默认设备恢复，请检查 Windows 声音设置并重试。"); }
    }

    internal static bool HasSnapshot()
    {
        try { File.GetAttributes(SnapshotPath); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        catch { throw new AudioError("无法检查上次的默认音频设备记录，未更改设备。"); }
    }

    public static void Recover(bool manual = false)
    {
        if (!HasSnapshot()) return;
        List<Change> changes;
        bool requireConfirmation;
        try
        {
            var file = new FileInfo(SnapshotPath);
            if (file.Length > 32768 || ((file.Attributes | file.Directory.Attributes) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException();
            var data = ProtectedData.Unprotect(File.ReadAllBytes(SnapshotPath), Entropy, DataProtectionScope.CurrentUser);
            changes = DecodeChanges(Encoding.UTF8.GetString(data), out requireConfirmation);
            if (changes.Count != 3 && changes.Count != 6) throw new InvalidDataException();
            for (int i = 0; i < changes.Count; i++)
            {
                var c = changes[i];
                if (c.Flow != (i < 3 ? Capture : Render) || c.Role != i % 3 || c.Target != changes[i - i % 3].Target
                    || String.IsNullOrEmpty(c.Target) || String.IsNullOrEmpty(c.Before)) throw new InvalidDataException();
            }
        }
        catch { throw new AudioError("无法核验上次的默认音频设备记录，未更改设备。请检查 Windows 声音设置。"); }
        // A lost desktop pipe leaves no proof of a stop. Keep the capture
        // snapshot on disk until the user retries from the desktop settings.
        RestoreSaved(changes, manual || !requireConfirmation);
    }

    internal sealed class Lease : IDisposable
    {
        readonly List<Change> changes;
        bool closed;
        internal bool PermitInput = true;
        public Lease(List<Change> items) { changes = items; }
        public void Dispose()
        {
            if (closed) return;
            if (changes != null) RestoreSaved(changes, PermitInput);
            closed = true;
        }
    }

    public static Lease Route(bool speakers)
    {
        Recover();
        var plan = Inspect(false, speakers);
        if (plan.SessionId != null) throw new AudioError("微信已有录音，请先结束原录音。");
        Lease lease = null;
        try
        {
            using (var scope = new ComScope())
            {
                var devices = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
                var changes = Snapshot(devices, plan.Input, plan.Output);
                if (changes.All(c => c.Before == c.Target)) return new Lease(null);
                var policy = scope.Keep((IPolicyConfig)new PolicyConfigClient());
                Save(changes);
                lease = new Lease(changes);
                Apply(devices, policy, changes);
                if (Check() != "ready") throw new AudioError("微信录音状态已变化，已取消切换。");
#if COURSE_DESKTOP
                lease.PermitInput = false; // Only an explicit normal release can clear this.
#endif
                return lease;
            }
        }
        catch (Exception error)
        {
            if (lease != null) lease.Dispose();
            if (error is AudioError) throw;
            throw new AudioError("无法临时切换 Windows 默认音频设备，请检查设备和录音助手。");
        }
    }

    // Explicit local maintenance only. Never infer a preferred speaker from
    // enumeration order or change a role that no longer uses the cable.
    public static void ResetInput(string preferredSpeaker = null)
    {
        if (HasSnapshot()) throw new AudioError("上次任务的默认设备仍待恢复，请先恢复后重试。");
        try { ResetDefaults(preferredSpeaker); }
        catch (AudioError) { throw; }
        catch { throw new AudioError("无法核验或恢复默认音频设备，请检查 Windows 声音设置。"); }
    }

    static void ResetDefaults(string preferredSpeaker)
    {
        using (var scope = new ComScope())
        {
            var devices = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
            var inputs = Endpoints(devices, scope, Capture, true);
            var cables = inputs.Where(d => Named(d.Description, CableMic)).ToArray();
            var arrays = inputs.Where(d => d.Array).ToArray();
            if (cables.Length != 1 || arrays.Length != 1)
                throw new AudioError("无法确认唯一的麦克风阵列和 CABLE Output，请在 Windows 中手动选择。");
            var outputs = new List<Endpoint>();
            string speaker = null;
            if (preferredSpeaker != null)
            {
                outputs = Endpoints(devices, scope, Render, true);
                var matches = outputs.Where(d => d.Name == preferredSpeaker).ToArray();
                if (String.IsNullOrWhiteSpace(preferredSpeaker) || matches.Length != 1
                    || String.IsNullOrWhiteSpace(matches[0].Description)
                    || new[] { "CABLE", "VB-Audio", "Virtual Audio", "虚拟音频线" }.Any(part =>
                        (matches[0].Description + " " + matches[0].Name).IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0))
                    throw new AudioError("无法按指定名称确认唯一的非虚拟线播放设备，未更改设备。");
                speaker = matches[0].Id;
            }
            var changes = Snapshot(devices, arrays[0].Id, speaker);
            changes.RemoveAll(c => c.Flow == Capture ? c.Before != cables[0].Id :
                !outputs.Any(d => d.Id == c.Before && (Named(d.Description, PreferredSpeaker) || Named(d.Description, StandardSpeaker))));
            if (changes.Count == 0) return;
            if (inputs.Any(d => WeTypeSession(scope.Keep(devices.GetDevice(d.Id)), scope) != null))
                throw new AudioError("微信正在录音，请先结束录音。");
            var policy = scope.Keep((IPolicyConfig)new PolicyConfigClient());
            try { Apply(devices, policy, changes); }
            catch
            {
                Restore(changes, false);
                throw new AudioError("未能恢复所选音频设备，请检查 Windows 声音设置。");
            }
        }
    }

    class AudioError : Exception
    {
        public AudioError(string message) : base(message) { }
    }

    sealed class SessionOwnerExited : AudioError
    {
        public SessionOwnerExited() : base("录音进程正在切换，未能核验当前会话，请稍后再试。") { }
    }

    // The host may poll repeatedly. Balance each COM reference, including on errors.
    sealed class ComScope : IDisposable
    {
        readonly Stack<object> references = new Stack<object>();
        public T Keep<T>(T value) where T : class
        {
            if (value == null) throw new InvalidOperationException();
            references.Push(value);
            return value;
        }
        public T Activate<T>(IMMDevice device) where T : class
        {
            Guid iid = typeof(T).GUID;
            return (T)Keep(device.Activate(ref iid, 23, IntPtr.Zero)); // CLSCTX_ALL
        }
        public void Dispose()
        {
            while (references.Count != 0) Marshal.ReleaseComObject(references.Pop());
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PropertyKey { public Guid Format; public int Id; }
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct PropVariant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public IntPtr Text;
    }
    [DllImport("ole32.dll")]
    static extern int PropVariantClear(ref PropVariant value);

    // Core Audio vtables. Unused slots preserve native offsets without exposing setters.
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        IMMDeviceCollection EnumAudioEndpoints(int flow, int state);
        IMMDevice GetDefaultAudioEndpoint(int flow, int role);
        IMMDevice GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id);
    }

    [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
    class PolicyConfigClient { }

    // IPolicyConfig is not a public SDK contract. Keep its exact vtable
    // layout and always verify the result using the supported Core Audio API.
    [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPolicyConfig
    {
        void Unused1();
        void Unused2();
        void Unused3();
        void Unused4();
        void Unused5();
        void Unused6();
        void Unused7();
        void Unused8();
        void Unused9();
        void Unused10();
        void SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection
    {
        int GetCount();
        IMMDevice Item(int index);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        [return: MarshalAs(UnmanagedType.IUnknown)]
        object Activate(ref Guid iid, int context, IntPtr parameters);
        IPropertyStore OpenPropertyStore(int access);
        [return: MarshalAs(UnmanagedType.LPWStr)]
        string GetId();
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore
    {
        void Unused1();
        void Unused2();
        void GetValue(ref PropertyKey key, out PropVariant value);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioEndpointVolume
    {
        void Unused1();
        void Unused2();
        void Unused3();
        void Unused4();
        void Unused5();
        void Unused6();
        float GetMasterVolumeLevelScalar();
        void Unused8();
        void Unused9();
        void Unused10();
        void Unused11();
        void Unused12();
        [return: MarshalAs(UnmanagedType.Bool)]
        bool GetMute();
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2
    {
        void Unused1();
        void Unused2();
        IAudioSessionEnumerator GetSessionEnumerator();
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator
    {
        int GetCount();
        [return: MarshalAs(UnmanagedType.IUnknown)]
        object GetSession(int index);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2
    {
        int GetState();
        void Unused2();
        void Unused3();
        void Unused4();
        void Unused5();
        void Unused6();
        void Unused7();
        void Unused8();
        void Unused9();
        void Unused10();
        [return: MarshalAs(UnmanagedType.LPWStr)]
        string GetSessionInstanceIdentifier();
        [PreserveSig] int GetProcessId(out int pid);
    }
}
