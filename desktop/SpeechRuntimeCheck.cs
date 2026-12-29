using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Web.Script.Serialization;

namespace CourseDesk
{
    // Exercise the actual managed binding and both native libraries before
    // a model download, without starting a recognizer or opening user data.
    // Keep failures (including native crashes and hangs) out of the UI process.
    internal static class SpeechRuntimeCheck
    {
        private const int InvalidPackage = 11, Dependency = 12, Architecture = 13, Blocked = 14, Unknown = 15;
        [DllImport("kernel32.dll")] private static extern uint SetErrorMode(uint mode);
        [DllImport("kernel32.dll")] private static extern bool SetDefaultDllDirectories(uint flags);

        internal static int Probe()
        {
            var held = new List<FileStream>();
            try
            {
                SetErrorMode(0x0001 | 0x0002);
                // Scope these search directories to this disposable checker.
                if (!SetDefaultDllDirectories(0x00000200 | 0x00000800)) return Blocked;
                Dictionary<string,string> pins;
                using (var reader = new StreamReader(typeof(SpeechRuntimeCheck).Assembly.GetManifestResourceStream("CourseDesk.runtime-digests.json")))
                    pins = new JavaScriptSerializer().Deserialize<Dictionary<string,string>>(reader.ReadToEnd());
                foreach (var name in new[] { "sherpa-onnx.dll", "sherpa-onnx-c-api.dll", "onnxruntime.dll" })
                {
                    string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, name);
                    if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return InvalidPackage;
                    var file = File.OpenRead(path);
                    held.Add(file);
                    using (var sha = new SHA256Cng())
                    {
                        string hash = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
                        if (!pins.TryGetValue(name, out var expected) || expected != hash) return InvalidPackage;
                    }
                }
                return CanReadVersions() ? 0 : Dependency;
            }
            catch (Exception e)
            {
                var cause = e.GetBaseException();
                if (cause is DllNotFoundException || cause is FileNotFoundException ||
                    cause is EntryPointNotFoundException) return Dependency;
                if (cause is BadImageFormatException) return Architecture;
                if (cause is UnauthorizedAccessException || cause is System.Security.SecurityException ||
                    cause is FileLoadException) return Blocked;
                return Unknown;
            }
            finally { foreach (var file in held) file.Dispose(); }
        }

        // Resolve the managed assembly only after the embedded digest checks.
        [MethodImpl(MethodImplOptions.NoInlining)]
        private static bool CanReadVersions() =>
            !String.IsNullOrWhiteSpace(SherpaOnnx.VersionInfo.Version) &&
            !String.IsNullOrWhiteSpace(SherpaOnnx.VersionInfo.OnnxruntimeVersion);

        internal static string Check() => WindowCheck.RunChild("--check-speech-runtime", code =>
        {
            switch (code)
            {
                case 0: return "ready";
                case InvalidPackage: return "mismatch";
                case Dependency: return "dependency";
                case Architecture: return "architecture";
                case Blocked: return "blocked";
                default: return "unknown";
            }
        });

        internal static string Describe(string state)
        {
            switch (state)
            {
                case "ready": return "引擎可加载，未运行模型";
                case "skipped": return "请先修复安装文件，再检查引擎";
                case "mismatch": return "引擎文件与此版本不符，请核对原始 ZIP 后重新解压";
                case "dependency": return "未能加载依赖项，请核对 VC++ x64 运行库";
                case "architecture": return "系统或组件的架构不符，请核对 Windows x64";
                case "blocked": return "无法启动检查，请核对程序目录和运行权限";
                case "timeout": return "加载检查超时，请关闭其他繁忙程序后重试";
                default: return "未能确认，请核对架构及 VC++ x64 运行库";
            }
        }
    }
}
