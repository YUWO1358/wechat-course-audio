using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    internal sealed partial class NoteVault
    {
        // A Windows file ID changes on copy. Only the person using the original
        // library can create a proof while that ID and its receipt still match.
        // This guards against accidental substitution, not an untrusted library.
        private static readonly Regex ReceiptName = new Regex(@"^[0-9a-f]{32}\.[0-9a-f]{32}\.json\z");
        private static string ProofPath(string receipt) => Path.ChangeExtension(receipt, ".sha256");
        private static string Proof(string receipt, string digest) =>
            "CourseDesk-WAV-v1 " + Digest(Digest(receipt) + "|" + digest);

        // Cache a verified copy only for the lifetime of the current process.
        // ChangeTime detects in-place edits even when LastWriteTime is restored.
        // File systems without it get a fresh check instead.
        [StructLayout(LayoutKind.Sequential)]
        private struct FileBasic
        {
            public long Created, Read, Written, Changed;
            public uint Attributes;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, out FileBasic data, uint size);
        private readonly Dictionary<string,string> copiedWaves = new Dictionary<string,string>();

        private static string WaveDigest(FileStream file, CancellationToken stop)
        {
            using (var sha = new SHA256Cng())
            {
                long length = file.Length;
                byte[] buffer = new byte[262144];
                for (int n; (n = file.Read(buffer, 0, buffer.Length)) != 0;)
                {
                    stop.ThrowIfCancellationRequested();
                    sha.TransformBlock(buffer, 0, n, null, 0);
                }
                if (length != file.Position) throw new InvalidDataException();
                sha.TransformFinalBlock(buffer, 0, 0);
                return BitConverter.ToString(sha.Hash).Replace("-", "");
            }
        }

        // Hold the exact, unlinked WAV for the entire comparison. Neither
        // names nor approximate timestamps on their own justify a match.
        private bool CheckTransfer(string receiptPath, string raw, Map receipt, string wave, string currentId,
            bool prepare, CancellationToken stop)
        {
            string proof = ProofPath(receiptPath);
            bool exists = File.Exists(proof);
            if (!exists && !prepare) return false;
            string expected = exists ? ReadSmall(proof, 256) : null;
            using (var handle = CreateFile(wave, 0x80000000, FileShare.Read, IntPtr.Zero,
                FileMode.Open, OpenReparsePoint, IntPtr.Zero))
            {
                var info = Info(handle, false);
                string id = FileIdentity(info);
                bool original = id == Key(receipt, "audioId");
                if (id == null || id != currentId || (!original && !exists) ||
                    (original && info.Modified != Convert.ToInt64(receipt["modified"]))) return false;
                using (var input = new FileStream(handle, FileAccess.Read))
                {
                    if (input.Length <= 44 || input.Length > (long)UInt32.MaxValue + 8 ||
                        input.Length != Convert.ToInt64(receipt["bytes"])) return false;
                    string key = null;
                    if (!prepare && GetFileInformationByHandleEx(handle, 0, out var basic, (uint)Marshal.SizeOf(typeof(FileBasic)))
                        && basic.Changed > 0)
                        key = id + "." + basic.Changed + "." + info.Modified + "." + input.Length;
                    string hash;
                    if (key == null || !copiedWaves.TryGetValue(key, out hash)) hash = WaveDigest(input, stop);
                    string actual = Proof(raw, hash);
                    if (exists && actual != expected) return false;
                    if (!exists)
                    {
                        if (ReadSmall(receiptPath, 8192) != raw) return false;
                        stop.ThrowIfCancellationRequested();
                        // Never rewrite an existing proof, receipt, WAV or draft.
                        Commit(proof, actual, false);
                    }
                    if (key != null)
                    {
                        if (copiedWaves.Count >= 3000) copiedWaves.Clear();
                        copiedWaves[key] = hash;
                    }
                    return true;
                }
            }
        }

        private static bool TransferProblem(Exception error) =>
            error is IOException || error is InvalidOperationException || error is UnauthorizedAccessException ||
            error is ArgumentException || error is KeyNotFoundException || error is FormatException ||
            error is OverflowException || error is InvalidCastException || error is CryptographicException ||
            error is System.Security.SecurityException || error is InvalidDataException;

        // Explicitly requested on the source PC, and restricted to the selected
        // vault's own recording receipts. Report counts only. Safe to rerun.
        internal object PrepareTransfer(string folder, CancellationToken stop, Action<object> progress)
        {
            if (String.IsNullOrEmpty(folder) || folder != Folder) throw new InvalidOperationException("请重新确认当前笔记库。");
            int added = 0, verified = 0, skipped = 0;
            using (new DirectoryLocks(folder))
            {
                foreach (var home in new DirectoryInfo(folder).EnumerateDirectories())
                {
                    stop.ThrowIfCancellationRequested();
                    if ((home.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                    string records = Path.Combine(home.FullName, Records);
                    if (!Directory.Exists(records)) continue;
                    try
                    {
                        using (var locks = new DirectoryLocks(records))
                        {
                            string wav = Subdir(locks, home.FullName, Wavs);
                            foreach (var file in new DirectoryInfo(records).EnumerateFiles("*.json"))
                            {
                                stop.ThrowIfCancellationRequested();
                                if (!ReceiptName.IsMatch(file.Name)) continue;
                                try
                                {
                                    if (wav == null || !ExpectedFile(file, ".json")) throw new InvalidDataException();
                                    string raw = ReadSmall(file.FullName, 8192);
                                    var row = new JavaScriptSerializer { RecursionLimit = 5 }.Deserialize<Map>(raw);
                                    string name = LocalName(Field(row, "name"));
                                    if (file.Name != Key(row, "lessonId") + "." + Key(row, "audioId") + ".json" ||
                                        !name.EndsWith(".wav", StringComparison.OrdinalIgnoreCase) || name.Contains("（未完成）") ||
                                        Number(row, "to") <= Number(row, "from") || Number(row, "to") > Number(row, "duration") + .5)
                                        throw new InvalidDataException();
                                    string path = Path.Combine(wav, name);
                                    bool exists = File.Exists(ProofPath(file.FullName));
                                    if (!CheckTransfer(file.FullName, raw, row, path, ExportId(path), true, stop)) skipped++;
                                    else if (exists) verified++;
                                    else added++;
                                }
                                catch (Exception error) when (TransferProblem(error)) { skipped++; }
                                progress?.Invoke(new { type = "transferProgress", added, verified, skipped });
                            }
                        }
                    }
                    catch (Exception error) when (TransferProblem(error)) { skipped++; }
                }
            }
            return new { added, verified, skipped };
        }
    }
}
