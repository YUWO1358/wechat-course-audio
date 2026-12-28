using System;
using System.IO;
using System.Text;

namespace CourseDesk
{
    internal sealed partial class NoteVault
    {
        // PCM is committed incrementally. A cancelled or interrupted lesson keeps
        // its own playable partial file. Only a checked end gets the final name.
        internal sealed class AudioFile : IDisposable
        {
            private readonly string root, folder, stem, directory;
            private DirectoryLocks locks;
            private string name;
            private FileStream output;
            private readonly int sampleRate;
            internal bool Heard { get; private set; }
            internal long Bytes { get; private set; }
            internal double Seconds => Bytes / (sampleRate * 2.0);
            internal string Relative => name == null ? "" : folder + "/音频/" + name;
            internal string Identity { get; private set; }

            internal AudioFile(string root, string course, string title, int hz = 16000)
            {
                CheckName(course);
                CheckName(title);
                if (course.Length > 64 || title.Length > 128 || hz != 16000)
                    throw new InvalidOperationException("课程文件名或采样率无效。");
                this.root = root;
                folder = course;
                stem = title;
                sampleRate = hz;
                directory = Path.Combine(root, course, "音频");
                try
                {
                    locks = new DirectoryLocks(root);
                    Directory.CreateDirectory(Path.Combine(root, course));
                    locks.Pin(Path.Combine(root, course));
                    Directory.CreateDirectory(directory);
                    locks.Pin(directory);
                }
                catch { Dispose(); throw; }
            }

            private string FreeName(string suffix)
            {
                for (int n = 1; n <= 500; n++)
                {
                    string candidate = stem + suffix + (n == 1 ? "" : " (" + n + ")") + ".wav";
                    var path = Path.Combine(directory, candidate);
                    if (!File.Exists(path) && !Directory.Exists(path)) return candidate;
                }
                throw new IOException("录音重名过多，请另选文件夹。");
            }

            private void Header()
            {
                output.Position = 0;
                using (var writer = new BinaryWriter(output, Encoding.ASCII, true))
                {
                    writer.Write(Encoding.ASCII.GetBytes("RIFF"));
                    writer.Write((uint)(36 + Bytes));
                    writer.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
                    writer.Write(16); writer.Write((short)1); writer.Write((short)1);
                    writer.Write(sampleRate); writer.Write(sampleRate * 2);
                    writer.Write((short)2); writer.Write((short)16);
                    writer.Write(Encoding.ASCII.GetBytes("data")); writer.Write((uint)Bytes);
                }
                output.Position = 44 + Bytes;
            }

            internal void Write(string data)
            {
                if (String.IsNullOrEmpty(data)) return;
                if (data.Length > 1400000) throw new IOException("录音缓存过长，已保留之前的音频。");
                var bytes = Convert.FromBase64String(data);
                WritePcm(bytes, bytes.Length);
            }

            internal void Open()
            {
                if (output != null) return;
                if (locks == null || name != null) throw new ObjectDisposedException("AudioFile");
                string candidate = FreeName("（未完成）");
                output = new FileStream(Path.Combine(directory, candidate), FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read);
                name = candidate;
                // Some removable drives cannot supply a stable file ID. The
                // recording can continue, but monitoring must then stay unknown.
                try { Identity = FileIdentity(Info(output.SafeFileHandle, false)); }
                catch (InvalidOperationException) { Identity = null; }
                Header();
            }

            internal void WritePcm(byte[] bytes, int length)
            {
                if (length == 0) return;
                if (length < 0 || length > bytes.Length || length % 2 != 0 || Bytes + length > UInt32.MaxValue - 36L)
                    throw new IOException("录音长度超过 WAV 限制。");
                Open();
                output.Write(bytes, 0, length);
                Bytes += length;
                if (!Heard)
                    for (int i = 0; i < length; i += 2)
                        if (Math.Abs((int)BitConverter.ToInt16(bytes, i)) > 64) { Heard = true; break; }
                Header();
                output.Flush();
            }

            internal string Complete(double expected)
            {
                if (output == null || !Heard) throw new IOException("没有检测到有效声音。");
                if (Double.IsNaN(expected) || Double.IsInfinity(expected) || expected <= 0 || Math.Abs(Seconds - expected) > Math.Max(1.5, expected * .008))
                    throw new IOException("音频时长与视频进度不符，已标为未完成，请核对。");
                output.Flush(true);
                output.Dispose();
                output = null;
                string finalName = FreeName("");
                File.Move(Path.Combine(directory, name), Path.Combine(directory, finalName));
                name = finalName;
                return Relative;
            }

            // Keep the browser, captureStream and its pending samples alive.
            // Copy the overlap from our still-owned handle, never a supplied path.
            internal AudioFile Rotate(double expected, Action<string> archive)
            {
                var seam = new byte[sampleRate * 2 * 3];
                if (archive == null || output == null || !Heard || Bytes <= seam.Length ||
                    output.Length != 44 + Bytes || !DeskCommands.Id(Identity))
                    throw new IOException("无法核实分段录音的接缝。");
                output.Position = 44 + Bytes - seam.Length;
                for (int i = 0, n; i < seam.Length; i += n)
                {
                    n = output.Read(seam, i, seam.Length - i);
                    if (n <= 0) throw new IOException("分段末尾的音频不完整。");
                }
                archive(Complete(expected));
                var next = new AudioFile(root, folder, stem, sampleRate);
                try
                {
                    next.WritePcm(seam, seam.Length);
                    // The overlap alone cannot prove that capture continued.
                    next.Heard = false;
                    if (!DeskCommands.Id(next.Identity) || next.Identity == Identity)
                        throw new IOException("未能核实下一段音频文件。");
                    return next;
                }
                catch { next.Dispose(); throw; }
            }

            public void Dispose()
            {
                try { output?.Dispose(); }
                finally { locks?.Dispose(); locks = null; output = null; }
            }
        }
    }
}
