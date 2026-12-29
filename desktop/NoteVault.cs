using Microsoft.Win32.SafeHandles;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace CourseDesk
{
    internal sealed partial class NoteVault
    {
        private const string Changed = "分段笔记已被修改、移动或替换，已停止续写。";
        private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
        private readonly string settings;
        private readonly string pending;
        private readonly bool testMode;
        private readonly object gate = new object();
        private Receipt last;

        public string Folder { get; private set; } = "";

        public NoteVault(string root, bool test)
        {
            settings = Path.Combine(Path.GetFullPath(root), "vault.txt");
            pending = Path.Combine(Path.GetDirectoryName(settings), "PendingNotes");
            testMode = test;
            if (test)
            {
                Folder = Path.Combine(Path.GetDirectoryName(settings), "notes");
                Directory.CreateDirectory(Folder);
                return;
            }
            try
            {
                var file = new FileInfo(settings);
                if (!file.Exists || file.Length > 8192 || (file.Attributes & FileAttributes.ReparsePoint) != 0) return;
                var folder = File.ReadAllText(settings, Utf8).Trim();
                using (new DirectoryLocks(folder)) Folder = folder;
            }
            // A removed drive or stale preference must not prevent startup.
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
        }

        public string Choose()
        {
            if (testMode) return Folder;
            using (var picker = new FolderBrowserDialog { Description = "选择保存课程 Markdown 笔记的本地文件夹", SelectedPath = Folder })
            {
                if (picker.ShowDialog() != DialogResult.OK) return Folder;
                lock (gate)
                using (new DirectoryLocks(picker.SelectedPath))
                using (new DirectoryLocks(Path.GetDirectoryName(settings)))
                {
                    CheckWritable(picker.SelectedPath);
                    var temp = settings + "." + Guid.NewGuid().ToString("N");
                    try
                    {
                        File.WriteAllText(temp, picker.SelectedPath, Utf8);
                        if (File.Exists(settings))
                        {
                            if ((File.GetAttributes(settings) & FileAttributes.ReparsePoint) != 0)
                                throw new InvalidOperationException("无法保存笔记位置，配置文件是链接。");
                            File.Replace(temp, settings, null);
                        }
                        else File.Move(temp, settings);
                    }
                    finally { if (File.Exists(temp)) File.Delete(temp); }
                    last = null;
                    return Folder = picker.SelectedPath;
                }
            }
        }

        public void Open()
        {
            lock (gate)
            using (new DirectoryLocks(Folder))
            {
                if (testMode) return;
                var explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                Process.Start(new ProcessStartInfo(explorer, "\"" + Folder + "\"") { UseShellExecute = false })?.Dispose();
            }
        }

        // Check access before a long queue. Never overwrite a real note.
        public void CheckWritable()
        {
            lock (gate)
            using (new DirectoryLocks(Folder)) CheckWritable(Folder);
        }
        private static void CheckWritable(string folder)
        {
            var path = Path.Combine(folder, "CourseDesk-" + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write,
                    FileShare.None, 4096, FileOptions.DeleteOnClose))
                {
                    stream.WriteByte(0);
                    stream.Flush(true);
                }
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException)
            {
                throw new InvalidOperationException("笔记库无法写入，请检查可用空间或更换文件夹。", error);
            }
        }

        internal static bool IsCourseFolder(string value)
        {
            try { CheckName(value); return true; }
            catch (InvalidOperationException) { return false; }
        }

        internal static IDisposable LockFolder(string directory) => new DirectoryLocks(directory);

        private static void CheckName(string value)
        {
            if (String.IsNullOrWhiteSpace(value) || value != value.Trim(' ', '.')
                || value.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
                || Regex.IsMatch(value.Normalize(NormalizationForm.FormKC),
                    @"^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$) *(?:\.|$)|[\\/:<>""|?*\u202a-\u202e\u2066-\u2069]",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                throw new InvalidOperationException("课程名或笔记标题含有无效的文件名字符。");
        }

        public string Save(string folder, string stem, string content, bool append)
        {
            lock (gate)
            {
                CheckName(folder);
                CheckName(stem);
                if (String.IsNullOrWhiteSpace(content)) throw new InvalidOperationException("笔记内容不能为空。");
                if (append && (last == null || last.Course != folder || last.Stem != stem))
                    throw new InvalidOperationException("找不到同一节课的上一段笔记，已停止续写。");
                if (!append) last = null;

                using (var locks = new DirectoryLocks(Folder))
                {
                    var parent = Path.Combine(Folder, folder);
                    if (!append) Directory.CreateDirectory(parent);
                    locks.Pin(parent);
                    var directory = Path.Combine(parent, "微信草稿");
                    if (!append) Directory.CreateDirectory(directory);
                    locks.Pin(directory);
                    var data = Utf8.GetBytes((append ? "\n" : "") + content);
                    for (int n = 1; n <= 100; n++)
                    {
                        string name = append ? last.Name : stem + (n == 1 ? "" : " (" + n + ")") + ".md";
                        string path = Path.Combine(directory, name);
                        if (!append && (File.Exists(path) || Directory.Exists(path))) continue;
                        FileStream stream;
                        try
                        {
                            stream = append ? OpenPrevious(path)
                                : new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
                        }
                        catch (IOException ex) when (!append && ((ex.HResult & 65535) == 80 || (ex.HResult & 65535) == 183))
                        {
                            continue; // Another writer won the race. Never truncate its file.
                        }
                        var saved = new Receipt { Course = folder, Stem = stem, Name = name };
                        using (stream)
                        using (var sha = SHA256.Create())
                        {
                            saved.Id = Info(stream.SafeFileHandle, false);
                            if (append && (!saved.Id.SameFile(last.Id) || stream.Length != last.Length
                                || saved.Id.Modified != last.Modified || !sha.ComputeHash(stream).SequenceEqual(last.Digest)))
                                throw new InvalidOperationException(Changed);

                            long offset = stream.Length;
                            try
                            {
                                stream.Position = offset;
                                stream.Write(data, 0, data.Length);
                                stream.Flush(true);
                                stream.Position = offset;
                                byte[] check;
                                using (var reader = new BinaryReader(stream, Utf8, true))
                                    check = reader.ReadBytes(data.Length);
                                if (!data.SequenceEqual(check)) throw new IOException("笔记写入后校验失败。");
                                stream.Position = 0;
                                saved.Digest = sha.ComputeHash(stream);
                                saved.Length = stream.Length;
                            }
                            catch
                            {
                                // Our exclusive handle only wrote after the prior part.
                                stream.SetLength(offset);
                                throw;
                            }
                        }
                        // NTFS finalizes the write time on closing the write handle.
                        saved.Modified = File.GetLastWriteTimeUtc(path).ToFileTimeUtc();
                        last = saved;
                        return folder + "/微信草稿/" + name;
                    }
                }
                throw new IOException("已有太多同名笔记，请更改课程标题。");
            }
        }

        private static readonly byte[] Purpose = Encoding.UTF8.GetBytes("WeChatCourseDesk.Note.v1");

        // A summary belongs in the chosen vault. If that write fails, protect
        // a standalone copy for the signed-in Windows user, not WebView storage.
        public string SaveOrKeep(string folder, string stem, string content, bool append, string recovery)
        {
            try { return Save(folder, stem, content, append); }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException ||
                error is InvalidOperationException)
            {
                CheckName(folder);
                CheckName(stem);
                string body = append ? recovery : content;
                if (String.IsNullOrWhiteSpace(body)) throw;
                try
                {
                    lock (gate)
                    using (var locks = new DirectoryLocks(Path.GetDirectoryName(settings)))
                    {
                        Directory.CreateDirectory(pending);
                        locks.Pin(pending);
                        byte[] message = ProtectedData.Protect(Utf8.GetBytes(folder + "\n" + stem + "\n" + body),
                            Purpose, DataProtectionScope.CurrentUser);
                        string file = Path.Combine(pending, Guid.NewGuid().ToString("N") + ".pending");
                        string temp = file + ".tmp";
                        try
                        {
                            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                            {
                                stream.Write(message, 0, message.Length);
                                stream.Flush(true);
                            }
                            File.Move(temp, file);
                        }
                        finally { if (File.Exists(temp)) File.Delete(temp); }
                    }
                }
                catch (Exception backup) when (backup is IOException || backup is UnauthorizedAccessException ||
                    backup is InvalidOperationException || backup is CryptographicException)
                {
                    throw new InvalidOperationException("笔记库和本机暂存均未写入，请到微信保留摘要并检查磁盘空间。", backup);
                }
                throw new InvalidOperationException("笔记库写入失败，已在本机加密暂存摘要。请在工作台点「重新保存」。", error);
            }
        }

        private string[] PendingFiles()
        {
            if (!Directory.Exists(pending)) return new string[0];
            using (new DirectoryLocks(pending))
                return Directory.GetFiles(pending, "*.pending").Where(f =>
                    Regex.IsMatch(Path.GetFileName(f), @"\A[0-9a-f]{32}\.pending\z")).OrderBy(File.GetCreationTimeUtc).ToArray();
        }

        public int PendingCount()
        {
            lock (gate)
            {
                try { return PendingFiles().Length; }
                catch (Exception e) when (e is IOException || e is InvalidOperationException || e is UnauthorizedAccessException)
                { return -1; }
            }
        }

        // Retry always creates a separate file. It never appends to a note
        // that was edited, moved, replaced, or created in another session.
        public string RetryOne()
        {
            lock (gate)
            {
                string file = PendingFiles().FirstOrDefault();
                if (file == null) throw new InvalidOperationException("没有待保存的笔记。");
                using (new DirectoryLocks(pending))
                {
                    string[] fields;
                    using (var stream = OpenPrevious(file))
                    {
                        if (stream.Length > 4000000) throw new InvalidOperationException("暂存笔记过大，请在微信查看。");
                        byte[] raw;
                        using (var reader = new BinaryReader(stream, Utf8, true))
                            raw = reader.ReadBytes((int)stream.Length);
                        fields = Utf8.GetString(ProtectedData.Unprotect(raw, Purpose, DataProtectionScope.CurrentUser))
                            .Split(new[] { '\n' }, 3);
                    }
                    if (fields.Length != 3) throw new InvalidOperationException("未能读取暂存笔记。");
                    var path = Save(fields[0], fields[1] + " 补存", fields[2], false);
                    File.Delete(file);
                    return path;
                }
            }
        }

        private const uint OpenReparsePoint = 0x00200000;

        // Bind the meter to the actual file, even when the writer changes a
        // partial name to the final name. Never follow a replacement link.
        private static string FileIdentity(FileInfoNative info)
        {
            if (info.IndexHi == 0 && info.IndexLo == 0) return null;
            using (var digest = SHA256.Create())
            {
                var fields = new[] { info.Volume, info.IndexHi, info.IndexLo, info.CreatedHi, info.CreatedLo };
                var bytes = fields.SelectMany(value => BitConverter.GetBytes(value)).ToArray();
                return BitConverter.ToString(digest.ComputeHash(bytes), 0, 16).Replace("-", "").ToLowerInvariant();
            }
        }

        internal string LastNoteId => last == null ? null : FileIdentity(last.Id);

        // Open for attributes only. A name reused by another file after a
        // move/deletion must not satisfy a previous task's receipt.
        internal static string ExportId(string path)
        {
            using (var handle = CreateFile(path, 0, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero,
                FileMode.Open, OpenReparsePoint, IntPtr.Zero))
            {
                try { return FileIdentity(Info(handle, false)); }
                catch (InvalidOperationException) { return null; }
            }
        }

        internal static FileStream OpenWave(string path, string expected)
        {
            var handle = CreateFile(path, 0x80000000, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero,
                FileMode.Open, OpenReparsePoint, IntPtr.Zero);
            try
            {
                var identity = FileIdentity(Info(handle, false));
                if (expected != null && identity != expected) { handle.Dispose(); return null; }
                return new FileStream(handle, FileAccess.Read);
            }
            catch { handle.Dispose(); throw; }
        }

        internal static FileStream OpenLocalPart(string path)
        {
            if (!path.EndsWith(".part", StringComparison.Ordinal)) throw new InvalidOperationException();
            return File.Exists(path) ? OpenPrevious(path) : new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
        }

        private static FileStream OpenPrevious(string path)
        {
            // Inspect the actual handle rather than following a link swapped
            // into place between a path-based attributes check and File.Open.
            const uint readWrite = 0xC0000000;
            var handle = CreateFile(path, readWrite, FileShare.None, IntPtr.Zero,
                FileMode.Open, OpenReparsePoint, IntPtr.Zero);
            try
            {
                Info(handle, false);
                return new FileStream(handle, FileAccess.ReadWrite);
            }
            catch { handle.Dispose(); throw; }
        }

        private sealed class Receipt
        {
            public string Course, Stem, Name;
            public FileInfoNative Id;
            public long Length, Modified;
            public byte[] Digest;
        }

        // Pin each ancestor without FILE_SHARE_DELETE while writing. Refuse
        // junctions and symbolic links, and never append through a hard link.
        private sealed class DirectoryLocks : IDisposable
        {
            private readonly Stack<SafeFileHandle> held = new Stack<SafeFileHandle>();

            public DirectoryLocks(string directory)
            {
                if (String.IsNullOrEmpty(directory)) throw new InvalidOperationException("请先选择笔记文件夹。");
                if (!Regex.IsMatch(directory, @"^[a-zA-Z]:\\") || directory != Path.GetFullPath(directory))
                    throw new InvalidOperationException("请选择本地磁盘上的笔记文件夹。");
                var parents = new Stack<string>();
                for (var node = new DirectoryInfo(directory); node != null; node = node.Parent) parents.Push(node.FullName);
                try { while (parents.Count > 0) Pin(parents.Pop()); }
                catch { Dispose(); throw; }
            }

            public void Pin(string path)
            {
                const uint backupSemantics = 0x02000000;
                var handle = CreateFile(path, 0, FileShare.ReadWrite, IntPtr.Zero, FileMode.Open,
                    backupSemantics | OpenReparsePoint, IntPtr.Zero);
                held.Push(handle);
                Info(handle, true);
            }

            public void Dispose()
            {
                while (held.Count > 0) held.Pop().Dispose();
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FileInfoNative
        {
            public FileAttributes Attributes;
            public uint CreatedLo, CreatedHi, AccessLo, AccessHi, WriteLo, WriteHi;
            public uint Volume, SizeHi, SizeLo, Links, IndexHi, IndexLo;
            public long Modified => ((long)WriteHi << 32) | WriteLo;

            public bool SameFile(FileInfoNative other) =>
                Volume == other.Volume && IndexHi == other.IndexHi && IndexLo == other.IndexLo
                && CreatedLo == other.CreatedLo && CreatedHi == other.CreatedHi;
        }

        private static FileInfoNative Info(SafeFileHandle handle, bool directory)
        {
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var info)
                || (info.Attributes & FileAttributes.ReparsePoint) != 0
                || ((info.Attributes & FileAttributes.Directory) != 0) != directory || (!directory && info.Links != 1))
                throw new InvalidOperationException(directory
                    ? "笔记目录不可用或含有链接，请重新选择本地文件夹。" : Changed);
            return info;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern SafeFileHandle CreateFile(string name, uint access, FileShare share,
            IntPtr security, FileMode mode, uint flags, IntPtr template);

        [DllImport("kernel32.dll")]
        private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfoNative info);
    }
}
