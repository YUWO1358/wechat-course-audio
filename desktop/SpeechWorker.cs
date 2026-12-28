using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using SherpaOnnx;

namespace CourseDesk
{
    // A fresh child process owns ONNX sessions. The parent sends small PCM
    // windows over private pipes, never course paths, browser state or credentials.
    internal static class SpeechWorker
    {
        internal const int Rate = 16000, MaxWindow = 64 * Rate;
        private const string Lib = "sherpa-onnx-c-api.dll";
        [DllImport(Lib)] private static extern IntPtr SherpaOnnxCreateOfflineRecognizer(IntPtr config);
        [DllImport(Lib)] private static extern IntPtr SherpaOnnxCreateOfflineStream(IntPtr recognizer);
        [DllImport(Lib)] private static extern void SherpaOnnxDecodeOfflineStream(IntPtr recognizer, IntPtr stream);
        [DllImport(Lib)] private static extern void SherpaOnnxDestroyOfflineRecognizer(IntPtr recognizer);
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

        private sealed class Recognizer : IDisposable
        {
            private IntPtr handle;
            internal Recognizer(string terms, int threads)
            {
                var cfg = new OfflineRecognizerConfig();
                cfg.ModelConfig.Qwen3Asr.ConvFrontend = "conv_frontend.onnx";
                cfg.ModelConfig.Qwen3Asr.Encoder = "encoder.int8.onnx";
                cfg.ModelConfig.Qwen3Asr.Decoder = "decoder.int8.onnx";
                cfg.ModelConfig.Qwen3Asr.Tokenizer = "tokenizer";
                cfg.ModelConfig.Qwen3Asr.Hotwords = "";
                cfg.ModelConfig.Qwen3Asr.MaxTotalLen = 768;
                cfg.ModelConfig.Qwen3Asr.MaxNewTokens = 256;
                cfg.ModelConfig.NumThreads = threads;
                cfg.ModelConfig.Provider = "cpu";
                cfg.ModelConfig.Tokens = "";
                // .NET Framework marshals LPStr with the Windows ANSI code page.
                // The C API expects UTF-8. All other strings above are ASCII.
                int pos = Marshal.OffsetOf(typeof(OfflineRecognizerConfig), "ModelConfig").ToInt32()
                    + Marshal.OffsetOf(typeof(OfflineModelConfig), "Qwen3Asr").ToInt32()
                    + Marshal.OffsetOf(typeof(OfflineQwen3AsrModelConfig), "Hotwords").ToInt32();
                var mem = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(OfflineRecognizerConfig)));
                try
                {
                    Marshal.StructureToPtr(cfg, mem, false);
                    var old = Marshal.ReadIntPtr(mem, pos);
                    var pin = GCHandle.Alloc(Utf8.GetBytes(terms + "\0"), GCHandleType.Pinned);
                    try
                    {
                        Marshal.WriteIntPtr(mem, pos, pin.AddrOfPinnedObject());
                        handle = SherpaOnnxCreateOfflineRecognizer(mem);
                    }
                    finally
                    {
                        Marshal.WriteIntPtr(mem, pos, old);
                        pin.Free();
                        Marshal.DestroyStructure(mem, typeof(OfflineRecognizerConfig));
                    }
                }
                finally { Marshal.FreeHGlobal(mem); }
                if (handle == IntPtr.Zero) throw new InvalidDataException();
            }
            internal string Decode(float[] pcm)
            {
                using (var stream = new OfflineStream(SherpaOnnxCreateOfflineStream(handle)))
                {
                    if (stream.Handle == IntPtr.Zero) throw new InvalidDataException();
                    stream.AcceptWaveform(Rate, pcm);
                    SherpaOnnxDecodeOfflineStream(handle, stream.Handle);
                    return (stream.Result.Text ?? "").Trim();
                }
            }
            public void Dispose()
            {
                if (handle != IntPtr.Zero) SherpaOnnxDestroyOfflineRecognizer(handle);
                handle = IntPtr.Zero;
            }
        }

        private static List<int[]> Split(float[] pcm)
        {
            var cfg = new VadModelConfig();
            cfg.SileroVad.Model = "silero_vad.onnx";
            cfg.SileroVad.Threshold = .5f;
            cfg.SileroVad.MinSilenceDuration = .45f;
            cfg.SileroVad.MinSpeechDuration = .18f;
            cfg.SileroVad.MaxSpeechDuration = 21;
            cfg.SileroVad.WindowSize = 512;
            cfg.NumThreads = 1;
            cfg.SampleRate = Rate;
            cfg.Provider = "cpu";
            var spans = new List<int[]>();
            using (var vad = new VoiceActivityDetector(cfg, 70))
            {
                for (int i = 0; i < pcm.Length; i += 512)
                {
                    var frame = new float[512];
                    Array.Copy(pcm, i, frame, 0, Math.Min(frame.Length, pcm.Length - i));
                    vad.AcceptWaveform(frame);
                }
                vad.Flush();
                while (!vad.IsEmpty())
                {
                    var s = vad.Front();
                    int start = Math.Max(0, (int)s.Start - Rate / 5);
                    int end = Math.Min(pcm.Length, (int)s.Start + s.Samples.Length + Rate / 5);
                    vad.Pop();
                    var last = spans.LastOrDefault();
                    if (last != null && start - last[1] <= 2 * Rate && end - last[0] <= 25 * Rate)
                    {
                        last[1] = Math.Max(last[1], end);
                        continue;
                    }
                    if (last != null) start = Math.Max(start, last[1]);
                    while (end > start)
                    {
                        int next = Math.Min(end, start + 25 * Rate);
                        spans.Add(new[] { start, next });
                        start = next;
                    }
                }
            }
            return spans;
        }

        // Repeated prompts were observed even with the correct language. Do
        // not index the prompt as a lecture. Retry once with no vocabulary.
        internal static bool Echo(string text, string terms)
        {
            if (String.IsNullOrEmpty(terms)) return false;
            var vocab = terms.Split(',');
            if (vocab.Length < 4) return false;
            var words = Regex.Split(text, @"[，、,；。\s]+").Where(x => x.Length > 0).ToArray();
            int limit = Math.Min(10, vocab.Length);
            for (int i = 0; i + limit <= words.Length; ++i)
                for (int j = 0; j + limit <= vocab.Length; ++j)
                    if (words[i] == vocab[j] && words.Skip(i).Take(limit).SequenceEqual(vocab.Skip(j).Take(limit))) return true;
            return false;
        }
        internal static int Run()
        {
            try
            {
                try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
                using (var input = new BinaryReader(Console.OpenStandardInput(), Utf8))
                using (var output = new BinaryWriter(Console.OpenStandardOutput(), Utf8))
                {
                    var vocabulary = input.ReadString();
                    int threads = input.ReadByte();
                    if (vocabulary.Length > 300 || (threads != 2 && threads != 4)) return 2;
                    Recognizer model = null;
                    try
                    {
                        while (true)
                        {
                            var op = input.ReadByte();
                            if (op == 0) return 0;
                            var count = input.ReadInt32();
                            if (count < 1 || count > MaxWindow || op > 2 || op == 2 && count > 25 * Rate) return 2;
                            var bytes = input.ReadBytes(count * 2);
                            if (bytes.Length != count * 2) return 2;
                            var samples = new float[count];
                            for (int i = 0; i < count; ++i)
                                samples[i] = (short)(bytes[2*i] | bytes[2*i+1] << 8) / 32768f;
                            if (op == 1)
                            {
                                var intervals = Split(samples);
                                output.Write(intervals.Count);
                                foreach (var pair in intervals) { output.Write(pair[0]); output.Write(pair[1]); }
                            }
                            else
                            {
                                if (model == null) model = new Recognizer(vocabulary, threads);
                                var text = model.Decode(samples);
                                bool retry = Echo(text, vocabulary) || text.Length == 0 && vocabulary.Length > 0;
                                if (retry)
                                {
                                    model.Dispose(); model = null;
                                    using (var plain = new Recognizer("", threads)) text = plain.Decode(samples);
                                    if (Echo(text, vocabulary)) text = "";
                                }
                                output.Write(text);
                                output.Write(retry);
                            }
                            output.Flush();
                        }
                    }
                    finally { model?.Dispose(); }
                }
            }
            catch (EndOfStreamException) { return 0; }
            catch (Exception) { return 3; }
        }
    }
}
