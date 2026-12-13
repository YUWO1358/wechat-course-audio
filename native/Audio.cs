using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

// Read-only checks. Do not open a microphone stream or change any default device.
internal static class Audio
{
    const int Capture = 1, DeviceActive = 1, SessionActive = 1;
    static readonly string[] Roles = { "默认录音设备（控制台）", "默认录音设备（多媒体）", "默认通信录音设备" };

    public static string Check()
    {
        string failure = "无法核验 Windows 录音设备，请检查设备连接。";
        using (var scope = new ComScope())
        {
            try
            {
                var enumerator = scope.Keep((IMMDeviceEnumerator)new MMDeviceEnumerator());
                string cableId = null;
                for (int role = 0; role < Roles.Length; role++)
                {
                    failure = "无法读取" + Roles[role] + "，请检查 Windows 声音设置。";
                    var device = scope.Keep(enumerator.GetDefaultAudioEndpoint(Capture, role));
                    string id = device.GetId();
                    if (String.IsNullOrEmpty(id) || (role == 0 ? !IsCable(device, scope) : id != cableId))
                        throw new AudioError("请先将 Windows " + Roles[role] + "设为 CABLE Output。");
                    cableId = id;
                }

                failure = "无法核验录音设备上的微信输入法会话，请稍后再试。";
                var devices = scope.Keep(enumerator.EnumAudioEndpoints(Capture, DeviceActive));
                int count = devices.GetCount();
                bool found = false, recording = false;
                for (int i = 0; i < count; i++)
                {
                    var device = scope.Keep(devices.Item(i));
                    bool isCable = device.GetId() == cableId;
                    if (isCable)
                    {
                        failure = "无法读取 CABLE Output 的输入音量，请检查 Windows 声音设置。";
                        var volume = scope.Activate<IAudioEndpointVolume>(device);
                        if (volume.GetMute() || !(volume.GetMasterVolumeLevelScalar() > 0))
                            throw new AudioError("请取消 CABLE Output 静音并调高输入音量。");
                        found = true;
                        failure = "无法核验录音设备上的微信输入法会话，请稍后再试。";
                    }
                    // Scan every active endpoint, even after finding a session on the cable.
                    if (!HasWeTypeSession(device, scope)) continue;
                    if (!isCable)
                        throw new AudioError("微信输入法正在使用其他录音设备，请先结束该录音。");
                    recording = true;
                }
                if (!found) throw new AudioError("CABLE Output 不可用，请检查连接后重试。");
                return recording ? "recording" : "ready";
            }
            catch (AudioError) { throw; }
            catch (Exception ex) { throw new Exception(failure, ex); }
        }
    }

    static bool IsCable(IMMDevice device, ComScope scope)
    {
        // PKEY_Device_DeviceDesc describes the endpoint even if its display name was edited.
        var key = new PropertyKey { Format = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), Id = 2 };
        var store = scope.Keep(device.OpenPropertyStore(0)); // STGM_READ
        PropVariant value;
        store.GetValue(ref key, out value);
        try
        {
            return value.Type == 31 && String.Equals(Marshal.PtrToStringUni(value.Text),
                "CABLE Output", StringComparison.OrdinalIgnoreCase);
        }
        finally { PropVariantClear(ref value); }
    }

    static bool HasWeTypeSession(IMMDevice device, ComScope scope)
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
            using (var process = Process.GetProcessById(pid))
            {
                switch (process.ProcessName.ToLowerInvariant())
                {
                    case "wetype_update":
                    case "wetype_renderer":
                    case "wetype_server":
                        return true;
                }
            }
        }
        return false;
    }

    sealed class AudioError : Exception
    {
        public AudioError(string message) : base(message) { }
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
        void Unused11();
        [PreserveSig] int GetProcessId(out int pid);
    }
}
