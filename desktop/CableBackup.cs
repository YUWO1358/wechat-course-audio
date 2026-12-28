using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace CourseDesk
{
    // Opt-in per segment. Use an explicitly enumerated VB-CABLE endpoint,
    // never the system mapper, and recheck the open handle before starting.
    internal sealed class CableBackup
    {
        internal sealed class Target
        {
            internal string Root, Course, Title;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Caps
        {
            internal ushort Manufacturer, Product;
            internal uint Version;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] internal string Name;
            internal uint Formats;
            internal ushort Channels, Reserved;
        }
        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        private struct Format
        {
            internal ushort Type, Channels;
            internal uint Rate, BytesPerSecond;
            internal ushort Align, Bits, Extra;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Header
        {
            internal IntPtr Data;
            internal uint Size, Recorded;
            internal IntPtr User;
            internal uint Flags, Loops;
            internal IntPtr Next, Reserved;
        }
        [DllImport("winmm.dll")] private static extern uint waveInGetNumDevs();
        [DllImport("winmm.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint waveInGetDevCapsW(IntPtr device, out Caps caps, int size);
        [DllImport("winmm.dll")] private static extern uint waveInOpen(out IntPtr input, uint device, ref Format format, IntPtr callback, IntPtr data, uint flags);
        [DllImport("winmm.dll")] private static extern uint waveInPrepareHeader(IntPtr input, IntPtr header, int size);
        [DllImport("winmm.dll")] private static extern uint waveInUnprepareHeader(IntPtr input, IntPtr header, int size);
        [DllImport("winmm.dll")] private static extern uint waveInAddBuffer(IntPtr input, IntPtr header, int size);
        [DllImport("winmm.dll")] private static extern uint waveInStart(IntPtr input);
        [DllImport("winmm.dll")] private static extern uint waveInReset(IntPtr input);
        [DllImport("winmm.dll")] private static extern uint waveInClose(IntPtr input);

        private const int Block = 8000;
        private static readonly int HeaderSize = Marshal.SizeOf(typeof(Header));
        private readonly List<IntPtr> buffers = new List<IntPtr>();
        private readonly Stopwatch clock = new Stopwatch();
        private readonly ManualResetEventSlim stop = new ManualResetEventSlim(false);
        private readonly NoteVault.AudioFile file;
        internal string Identity => file.Identity;
        private Task pump;
        private IntPtr handle;
        private string problem;

        private static void Check(uint status)
        {
            if (status != 0) throw new IOException("无法备份虚拟线音频，Windows 音频状态码 " + status + "。");
        }

        private static bool Cable(IntPtr device)
        {
            Caps caps;
            return waveInGetDevCapsW(device, out caps, Marshal.SizeOf(typeof(Caps))) == 0 &&
                caps.Name?.StartsWith("CABLE Output (VB-Audio", StringComparison.OrdinalIgnoreCase) == true;
        }

        internal static uint Device()
        {
            uint? result = null;
            uint count = waveInGetNumDevs();
            for (uint i = 0; i < count; ++i)
            {
                if (!Cable((IntPtr)i)) continue;
                if (result.HasValue) throw new IOException("有多个同名虚拟麦克风，无法确认备份音源。");
                result = i;
            }
            return result ?? throw new IOException("未找到可用于音频备份的 CABLE Output。");
        }

        internal CableBackup(Target target)
        {
            file = new NoteVault.AudioFile(target.Root, target.Course, target.Title);
            try
            {
                var format = new Format { Type = 1, Channels = 1, Rate = 16000, BytesPerSecond = 32000, Align = 2, Bits = 16 };
                uint device = Device();
                Check(waveInOpen(out handle, device, ref format, IntPtr.Zero, IntPtr.Zero, 0));
                if (!Cable(handle)) throw new IOException("设备已变化，已取消音频备份。");
                for (int i = 0; i < 16; i++)
                {
                    var header = new Header { Size = Block, Data = Marshal.AllocHGlobal(Block) };
                    var address = Marshal.AllocHGlobal(HeaderSize);
                    Marshal.StructureToPtr(header, address, false);
                    uint prepared = waveInPrepareHeader(handle, address, HeaderSize);
                    if (prepared != 0)
                    {
                        Marshal.FreeHGlobal(header.Data);
                        Marshal.FreeHGlobal(address);
                        Check(prepared);
                    }
                    buffers.Add(address);
                    Check(waveInAddBuffer(handle, address, HeaderSize));
                }
                if (Audio.Check() != "recording") throw new IOException("微信录音尚未确认。");
                file.Open();
                Check(waveInStart(handle));
                clock.Start();
                pump = Task.Factory.StartNew(Pump, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
            }
            catch
            {
                Release();
                file.Dispose();
                stop.Dispose();
                throw;
            }
        }

        private void Pump()
        {
            var data = new byte[Block];
            int index = 0;
            try
            {
                bool draining = false;
                int left = buffers.Count;
                while (left > 0)
                {
                    if (!draining && stop.IsSet)
                    {
                        Check(waveInReset(handle));
                        draining = true;
                    }
                    var address = buffers[index];
                    var h = (Header)Marshal.PtrToStructure(address, typeof(Header));
                    if ((h.Flags & 1) == 0)
                    {
                        if (draining) throw new IOException("未能收回全部音频缓存。");
                        stop.Wait(30);
                        continue;
                    }
                    if (h.Recorded > Block) throw new IOException("音频缓存大小异常。");
                    if (h.Recorded > 0)
                    {
                        Marshal.Copy(h.Data, data, 0, (int)h.Recorded);
                        file.WritePcm(data, (int)h.Recorded);
                    }
                    if (draining) --left;
                    else Check(waveInAddBuffer(handle, address, HeaderSize));
                    index = (index + 1) % buffers.Count;
                }
            }
            catch (Exception) { problem = "音频文件未能完整写入，请检查磁盘空间和虚拟线。"; }
            finally { Release(); }
        }

        private void Release()
        {
            if (handle == IntPtr.Zero) return;
            waveInReset(handle);
            foreach (var address in buffers)
            {
                // Do not free memory still owned by a faulty driver.
                if (waveInUnprepareHeader(handle, address, HeaderSize) != 0) continue;
                Marshal.FreeHGlobal(((Header)Marshal.PtrToStructure(address, typeof(Header))).Data);
                Marshal.FreeHGlobal(address);
            }
            waveInClose(handle);
            handle = IntPtr.Zero;
        }

        internal sealed class Result
        {
            public string path { get; set; }
            public double seconds { get; set; }
            public string warning { get; set; }
            public string receiptWarning { get; set; }
        }

        internal Result End(bool complete)
        {
            clock.Stop();
            stop.Set();
            try
            {
                pump.GetAwaiter().GetResult();
                if (complete && problem == null)
                {
                    try { file.Complete(clock.Elapsed.TotalSeconds); }
                    catch (Exception) { problem = file.Heard ? "音频时长或写入状态异常，请核对未完成文件。" : "本段未检测到有效声音。"; }
                }
                else if (problem == null) problem = "任务中断，已保留未完成的本段音频。";
            }
            catch (Exception) { problem = "音频备份未能完成，请核对本地文件。"; }
            finally
            {
                try { file.Dispose(); } catch (IOException) { problem = "音频文件关闭失败。"; }
                stop.Dispose();
            }
            return new Result { path = file.Relative, seconds = file.Seconds, warning = problem ?? "" };
        }
    }
}
