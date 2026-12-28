using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace CourseDesk
{
    // Exercise the same WebViews and queue in a temporary profile. No real
    // network requests, native recording, device changes or user notes.
    internal sealed partial class Desk
    {
        private readonly List<string> steps = new List<string>();
        private readonly int lectureRate;
        private int images, slowRequests, slowResponses, retryRequests;
        private static void TestInputGuard()
        {
            // No microphone, WeType process or audio client is opened here.
            var changes = new List<Audio.Change> { new Audio.Change { Flow = 1, Before = "array", Target = "cable" } };
            var encoded = Audio.EncodeChanges(changes);
            var decoded = Audio.DecodeChanges(encoded, out bool manual);
            if (!manual || decoded.Count != 1 || decoded[0].Before != "array")
                throw new InvalidOperationException("桌面录音断开后未保留手动恢复要求。");
            var serializer = new System.Web.Script.Serialization.JavaScriptSerializer();
            Audio.DecodeChanges(serializer.Serialize(changes), out bool legacy);
            if (legacy) throw new InvalidOperationException("旧版恢复记录无法正确读取。");
            bool accepted = false;
            try { accepted = serializer.Deserialize<List<Audio.Change>>(encoded)?.Count > 0; }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            if (accepted) throw new InvalidOperationException("旧版助手可绕过麦克风保护。");
            var probes = new Queue<string>(new[] { "idle", "idle", "idle", "idle" });
            int waits = 0;
            var guard = new Audio.InputGuard(true, probes.Dequeue, ms => waits++);
            if (!guard.Allow() || !guard.Allow() || !guard.Allow() || waits != 1 || probes.Count != 0)
                throw new InvalidOperationException("正常停录后没有复核全部麦克风角色。");
            foreach (string state in new[] { "cable", "other", "unknown", null })
            {
                // A disconnect can briefly appear idle. Refuse to switch
                // any capture role if WeType is active on the second read.
                probes = new Queue<string>(new[] { "idle", state, "idle" });
                guard = new Audio.InputGuard(true, probes.Dequeue, ms => { });
                if (guard.Allow() || guard.Allow() || probes.Count != 1)
                    throw new InvalidOperationException("录音状态未确认时不得恢复实体麦克风。");
            }
            guard = new Audio.InputGuard(true, () => { throw new Exception("读失败"); }, ms => { });
            if (guard.Allow()) throw new InvalidOperationException("无法核验会话时未保护输入。");
            int observations = 0;
            guard = new Audio.InputGuard(false, () => { observations++; return "idle"; }, ms => { });
            if (guard.Allow() || observations != 0)
                throw new InvalidOperationException("未收到停录回执时不允许自动恢复麦克风。");
            probes = new Queue<string>(new[] { "idle", "idle", "cable", "idle" });
            guard = new Audio.InputGuard(true, probes.Dequeue, ms => { });
            if (!guard.Allow() || guard.Allow() || guard.Allow() || probes.Count != 1)
                throw new InvalidOperationException("切换部分角色后录音重启，未阻止后续切换。");
        }

        private static CampusNetwork TestNetwork()
        {
            TestInputGuard();
            // Offline WebResourceRequested fixtures intercept every URL. Exercise real
            // environment changes with an inert loopback proxy, never the user's proxy.
            var plan = CampusNetwork.Build(true, "127.0.0.1:1", "localhost;127.*", "");
            string script = Encoding.ASCII.GetString(Convert.FromBase64String(plan.ArgumentsFor("127.0.0.1:2").Split(',').Last()));
            if (!script.Contains("if(host==='look.tongji.edu.cn')return 'PROXY 127.0.0.1:2';")
                || !script.Contains("return 'PROXY 127.0.0.1:1';") || !script.Contains("shExpMatch(host,'127.*')")
                || !CampusLink.IsTunnel("CONNECT look.tongji.edu.cn:443 HTTP/1.1")
                || CampusLink.IsTunnel("CONNECT look.tongji.edu.cn.example:443 HTTP/1.1")
                || CampusLink.IsTunnel("CONNECT look.tongji.edu.cn:80 HTTP/1.1")
                || CampusLink.Usable(System.Net.IPAddress.Loopback)
                || CampusLink.Usable(System.Net.IPAddress.Parse("198.18.0.54"))
                || CampusNetwork.Build(false, "127.0.0.1:1", "", "").Available
                || CampusNetwork.Build(true, "127.0.0.1:1", "", "https://example.invalid/config").Available
                || CampusNetwork.Build(true, "127.0.0.1:1", "localhost;';alert()", "").Available
                || CampusNetwork.Build(true, "127.0.0.1:1", "localhost --test", "").Available
                || new[] { "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:1 --test", "proxy.example:80",
                    "http://user@127.0.0.1:1", "http=127.0.0.1:1;https=127.0.0.1:2" }
                    .Any(server => CampusNetwork.Build(true, server, "", "").Available)
                || CampusNetwork.TransportError(CoreWebView2WebErrorStatus.CertificateIsInvalid, 0)
                || CampusNetwork.TransportError(CoreWebView2WebErrorStatus.CannotConnect, 403)
                || !CampusNetwork.TransportError(CoreWebView2WebErrorStatus.ConnectionReset, 0))
                throw new InvalidOperationException("同济连接策略校验失败。");
            return plan;
        }
        private void TestStep(string action)
        {
            steps.Add(action);
            File.AppendAllText(Path.Combine(root, "steps.txt"), action + "\n");
        }

        private static string Wav(int seconds = 2, int hz = 400)
        {
            int size = 2 * 8000 * seconds;
            using (var stream = new MemoryStream())
            using (var output = new BinaryWriter(stream))
            {
                output.Write(Encoding.ASCII.GetBytes("RIFF")); output.Write(size + 36);
                output.Write(Encoding.ASCII.GetBytes("WAVEfmt ")); output.Write(16);
                output.Write((short)1); output.Write((short)1); output.Write(8000); output.Write(16000);
                output.Write((short)2); output.Write((short)16);
                output.Write(Encoding.ASCII.GetBytes("data")); output.Write(size);
                for (int i = 0; i < size / 2; ++i) output.Write((short)(500 * Math.Sin(i * Math.PI * hz / 4000)));
                return Convert.ToBase64String(stream.ToArray());
            }
        }

        private static string CatalogueFixture()
        {
            // Make two out of three screens unavailable until the arrow is
            // activated. Card destinations are delivered in asynchronous popups.
            return @"<!doctype html><meta charset=utf-8><title>人工智能基础</title>
              <div class=header-info><span class=course_name>人工智能基础 2026-10-03第1-2节</span></div>
              <div class=course-catalogue-wrapper><div class=item-wrapper id=slots></div></div>
              <script>
              let screenNo = 1;
              function paint() {
                slots.innerHTML = '';
                for (let index=1;index<=2;index++) {
                  let id = screenNo*2+index;
                  let tile = document.createElement('div');
                  tile.className='catalogue-item';
                  tile.innerHTML='<p class=catalogue_name>2026-10-0'+id+(id===4?'第08:00:04':'第1-2节')+'</p>';
                  if (id===2) tile.setAttribute('data-sub-id',id);
                  else tile.addEventListener('click', () => setTimeout(() => {
                    window.open('/livingroom?course_id=55&sub_id='+id+'&tenant_code=222','_blank');
                  },65));
                  slots.append(tile);
                }
                for (let side of ['left','right']) {
                  const delta = side==='left' ? -1 : 1;
                  if (screenNo+delta<0||screenNo+delta>2) continue;
                  const arrow = document.createElement('span');
                  arrow.className = 'scroll_btn '+side+'_btn';
                  arrow.textContent = side;
                  arrow.onclick = () => {screenNo+=delta;setTimeout(paint,70)};
                  slots.append(arrow);
                }
              }
              setTimeout(paint,310);
              </script>";
        }

        private static void InstallCatalogueFixture(CoreWebView2 web)
        {
            web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            web.WebResourceRequested += (s, e) =>
            {
                e.Response = web.Environment.CreateWebResourceResponse(
                    new MemoryStream(Encoding.UTF8.GetBytes(CatalogueFixture())), 200, "OK",
                    "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store");
            };
        }

        // PCM replay with an exact duration of 5994.539 s. A real WebView2
        // media element pauses itself around 54:33, with no user input.
        private async void SetupLecture()
        {
            const int rate = 8000;
            int size = 5994539 * 8;
            byte[] wave = new byte[44 + size];
            using (var output = new BinaryWriter(new MemoryStream(wave)))
            {
                output.Write(Encoding.ASCII.GetBytes("RIFF")); output.Write(size + 36);
                output.Write(Encoding.ASCII.GetBytes("WAVEfmt ")); output.Write(16);
                output.Write((short)1); output.Write((short)1); output.Write(rate); output.Write(rate);
                output.Write((short)1); output.Write((short)8); output.Write(Encoding.ASCII.GetBytes("data")); output.Write(size);
                for (int i = 0; i < rate; i++) output.Write((byte)(128 + 6 * Math.Sin(i * Math.PI / 10)));
            }
            for (int i = rate; i < size; i += rate) Array.Copy(wave, 44, wave, 44 + i, Math.Min(size - i, rate));
            var web = Site;
            web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            web.WebResourceRequested += (s, e) =>
            {
                if (e.Request.Uri.EndsWith("/lecture.wav"))
                {
                    int offset = 0;
                    if (e.Request.Headers.Contains("Range"))
                    {
                        var range = e.Request.Headers.GetHeader("Range");
                        if (range.StartsWith("bytes=")) int.TryParse(range.Substring(6).Split('-')[0], out offset);
                    }
                    if (offset < 0 || offset >= wave.Length) offset = 0;
                    string headers = "Content-Type: audio/wav\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nContent-Length: "
                        + (wave.Length - offset) + "\r\nContent-Range: bytes " + offset + "-" + (wave.Length - 1) + "/" + wave.Length;
                    e.Response = web.Environment.CreateWebResourceResponse(
                        new MemoryStream(wave, offset, wave.Length - offset, false), 206, "Partial Content", headers);
                    return;
                }
                bool first = e.Request.Uri.Contains("sub_id=1001&");
                string date = first ? "16" : "23";
                string media = first ? "/lecture.wav" : "data:audio/wav;base64," + Wav(6);
                string html = "<!doctype html><meta charset=utf-8><title>长课测试 2026-12-" + date +
                    "第1-2节</title><video controls id=cmc_player_video width=520 height=290 preload=auto src='" + media + "'></video>"
                    + "<script>const v=document.querySelector('video');let once=false;v.playbackRate=" + (first ? lectureRate : 1)
                    + ";v.ontimeupdate=()=>{if(!once&&!v.paused&&v.currentTime>=3273){once=true;v.pause()}}</script>";
                e.Response = web.Environment.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes(html)), 200,
                    "OK", "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store");
            };
            await Task.Delay(lectureRate == 1 ? 7200000 : 750000);
            if (!closing) TestDone(false, "长课测试超时。");
        }

        private async void SetupTest()
        {
            if (lectureRate > 0) { SetupLecture(); return; }
            var wav = Wav();
            var source = Site;
            Site.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            Site.WebResourceRequested += async (s, e) =>
            {
                var url = e.Request.Uri;
                var second = url.Contains("p=2");
                if (url == "https://look.tongji.edu.cn/" || url.EndsWith("/timeout"))
                {
                    // Hold the HTTP response until well after Stop or another Navigate.
                    // A late 503 from this site must not replace the newly opened site.
                    var deferral = e.GetDeferral();
                    slowRequests++;
                    try
                    {
                        await Task.Delay(2200);
                        if (!closing && source == Site)
                            e.Response = Site.Environment.CreateWebResourceResponse(
                                new MemoryStream(Encoding.UTF8.GetBytes("late")), 503, "Service Unavailable", "Cache-Control: no-store");
                    }
                    catch (System.Runtime.InteropServices.COMException) { /* The request was cancelled. */ }
                    finally
                    {
                        try { deferral.Complete(); }
                        catch (System.Runtime.InteropServices.COMException) { }
                        catch (InvalidOperationException) { }
                        slowResponses++;
                    }
                    return;
                }
                if (url.EndsWith("/retry") && ++retryRequests == 1)
                {
                    e.Response = Site.Environment.CreateWebResourceResponse(
                        new MemoryStream(Encoding.UTF8.GetBytes("error")), 503, "Service Unavailable", "Cache-Control: no-store");
                    return;
                }
                var html = @"<!doctype html><meta charset=utf-8><title>分集测试</title>
                  <h1 class=video-title>分集测试</h1>
                  <div class=bpx-player-video-wrap><video width=400 height=225 controls preload=auto src=""data:audio/wav;base64," + wav + @"""></video></div>
                  <div class=video-pod><div class=video-pod__header><span class=amt>（" + (second ? "2" : "1") + @"/2）</span></div>
                  <div class=""video-pod__list multip"">
                    <div class=""video-pod__item " + (second ? "" : "active") + @""" data-key=93><span class=title-txt>第一讲</span></div>
                    <div class=""video-pod__item " + (second ? "active" : "") + @""" data-key=72><span class=title-txt>第二讲</span></div>
                  </div></div>";
                if (url.Contains("/video/BV1C12345676/"))
                {
                    var playlist = new[] { "课程导读", "热力系统与状态", "能量守恒", "理想气体", "热力过程", "复习与例题" };
                    var rows = String.Concat(playlist.Select((title, i) =>
                        "<div class=video-pod__item data-key=BV1C1234567" + (i + 1)
                        + "><div class=single-p><span class=title-txt>" + title + "</span></div></div>"));
                    html = @"<!doctype html><meta charset=utf-8><title>复习与例题</title><h1 class=video-title>复习与例题</h1>
                      <div class=video-pod><div class=video-pod__header>
                      <div class=title>工程热力学入门<span class=amt>（6/6）</span></div></div>
                      <div class=""video-pod__list section"">" + rows + "</div></div>";
                }
                if (e.Request.Uri.StartsWith("https://look.tongji.edu.cn/"))
                    html = @"<!doctype html><meta charset=utf-8><title>热工基础 2026-10-26第3-4节</title>
                      <video width=480 height=270 controls id=cmc_player_video preload=auto src=""data:audio/wav;base64," + wav + @"""></video>";
                if (url.Contains("livingroom?course_id=55&")) html = CatalogueFixture();
                if (url.Contains("livingroom?course_id=73&") && (!controlTest || url.Contains("sub_id=11&")))
                    html = @"<!doctype html><meta charset=utf-8><title>自动控制原理 2026-12-16第1-2节</title>
                      <video width=480 height=270 controls id=cmc_player_video preload=auto src=""data:audio/wav;base64," + Wav(22) + @"""></video>";
                e.Response = Site.Environment.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes(html)),
                    200, "OK", "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store");
            };
            await Task.Delay(105000);
            if (!closing) TestDone(false, "工作台集成测试超时。");
        }

        private NoteVault.AudioFile testWave;
        private void OpenTestWave(CableBackup.Target target)
        {
            testWave?.Dispose();
            testWave = new NoteVault.AudioFile(target.Root, target.Course, target.Title);
            testWave.Open();
        }

        private object EndTestWave(System.Collections.Generic.Dictionary<string, object> data)
        {
            using (var wave = testWave)
            {
                testWave = null;
                if (!(bool)data["save"] || !data.TryGetValue("range", out var raw) ||
                    !(raw is System.Collections.Generic.Dictionary<string, object> range)) return "离线模拟摘要，仅用于测试。";
                double seconds = Convert.ToDouble(range["to"]) - Convert.ToDouble(range["from"]);
                if (seconds <= 0 || seconds > 90) throw new InvalidOperationException("模拟录制长度无效。");
                byte[] samples = new byte[(int)Math.Round(seconds * 16000) * 2];
                for (int i = 0; i < samples.Length; i += 2) samples[i + 1] = (byte)(12 * Math.Sin(i * .2));
                wave.WritePcm(samples, samples.Length);
                var path = wave.Complete(seconds);
                vault.ArchiveWave(path, wave.Identity, range);
                return new { summary = "离线模拟摘要，仅用于测试。再三强调定位基准，基准混淆是易错点。",
                    transcript = data.TryGetValue("copyOriginal", out var copy) && copy is true ?
                        "模拟课堂。这里明确提到本题必考。注意公式的适用条件。" : "", audio = new { path, seconds, warning = "" } };
            }
        }

        private void TestAudioFiles()
        {
            var files = Directory.GetFiles(Path.Combine(vault.Folder, "分路自测", "音频"), "*.wav").OrderBy(p => p).ToArray();
            if (files.Length != 2 || channels.Count != 0 || routed || capturing)
                throw new InvalidOperationException("分路录音状态不正确。");
            for (int i = 0; i < 2; ++i)
            {
                byte[] wav = File.ReadAllBytes(files[i]);
                if (files[i].Contains("未完成") || wav.Length < 44 + 32000 * 5 || wav.Length > 44 + 32000 * 7 ||
                    BitConverter.ToInt32(wav, 40) != wav.Length - 44 || BitConverter.ToInt32(wav, 24) != 16000)
                    throw new InvalidOperationException("分路 WAV 格式或时长不正确。");
                // Correlate both reference tones at several positions. A file
                // containing both tones must fail even if its duration is exact.
                for (int second = 1; second <= 4; second++)
                {
                    double[] levels = new double[2];
                    for (int t = 0; t < 2; t++)
                    {
                        double re = 0, im = 0, hz = t == 0 ? 400 : 760;
                        for (int j = 0; j < 16000; j++)
                        {
                            double x = BitConverter.ToInt16(wav, 44 + second * 32000 + j * 2);
                            double angle = 2 * Math.PI * hz * j / 16000;
                            re += x * Math.Cos(angle); im += x * Math.Sin(angle);
                        }
                        levels[t] = Math.Sqrt(re * re + im * im) / 8000;
                    }
                    if (levels[i] < 40 || levels[1-i] * 10 > levels[i])
                        throw new InvalidOperationException("双路音频缺失或串音。");
                }
            }
        }

        private void TestVaultRecovery()
        {
            var folder = Path.Combine(root, "vault-check");
            var sample = new NoteVault(folder, true);
            TestAudioBackup(sample.Folder);
            TestStudyVault(sample);
            string first = sample.SaveOrKeep("测试课", "第一节", "第一段", false, null);
            var original = Path.Combine(sample.Folder, first);
            sample.SaveOrKeep("测试课", "第一节", "第二段", true, "完整的第二段");
            if (File.ReadAllText(original) != "第一段\n第二段") throw new Exception("笔记没有按段追加。");
            File.AppendAllText(original, "\n个人注释");
            const string body = "# 课程标题\n第三段的独立补存记录";
            try
            {
                sample.SaveOrKeep("测试课", "第一节", "第三段", true, body);
                throw new Exception("笔记变更后仍在续写。");
            }
            catch (InvalidOperationException e) when (e.Message.Contains("加密暂存")) { }
            var encrypted = Directory.GetFiles(Path.Combine(folder, "PendingNotes"), "*.pending").Single();
            if (Encoding.UTF8.GetString(File.ReadAllBytes(encrypted)).Contains("课程标题"))
                throw new Exception("未保护暂存内容。");
            var reopened = new NoteVault(folder, true);
            if (reopened.PendingCount() != 1) throw new Exception("重启后丢失暂存。");
            var saved = reopened.RetryOne();
            if (reopened.PendingCount() != 0 || File.ReadAllText(Path.Combine(reopened.Folder, saved)) != body
                || File.ReadAllText(original) != "第一段\n第二段\n个人注释")
                throw new Exception("重试保存覆盖了原笔记或丢失了内容。");
        }

        private static void TestStudyVault(NoteVault sample)
        {
            const string course = "本地备份", name = "2026-09-18 第5-8节 机械制造技术基础";
            var text = new Dictionary<string, object> {
                ["folder"] = course, ["group"] = "转录原文", ["name"] = name + " · 转录.txt",
                ["content"] = "第 1 段　视频 00:00:00 – 00:00:02　音频 测试 · 第01段.wav\n[00:00:00] 课堂原文"
            };
            var draft = new Dictionary<string, object> {
                ["folder"] = course, ["group"] = "复习笔记", ["name"] = "自测复习.md", ["content"] = "课堂笔记"
            };
            string file = sample.WriteStudy(text);
            if (file != sample.WriteStudy(text) ||
                File.ReadAllText(Path.Combine(sample.Folder,course,"转录原文",file)) != (string)text["content"] + "\n")
                throw new InvalidOperationException("原文保存不完整，或重复创建了相同的原文。");
            string saved = sample.WriteStudy(draft);
            draft["content"] = "合并后的课堂笔记";
            if (sample.WriteStudy(draft) != saved) throw new InvalidOperationException("未能更新未编辑的整理稿。");
            string prior = Path.Combine(sample.Folder,course,"复习笔记",saved);
            File.AppendAllText(prior, "个人批注");
            draft["content"] = "新内容";
            if (sample.WriteStudy(draft) == saved || !File.ReadAllText(prior).EndsWith("个人批注"))
                throw new InvalidOperationException("整理时未能保留个人修改。");
            Directory.CreateDirectory(Path.Combine(sample.Folder, course, "微信草稿"));
            var legacy = Path.Combine(sample.Folder, course, "微信草稿", name + " · 微信摘要.md");
            var item = new Dictionary<string, object> { ["lessonId"] = new string('f',32), ["legacy"] = true, ["stem"] = name };
            var request = new Dictionary<string, object> { ["folder"] = course, ["lessons"] = new[] { item }, ["details"] = true };
            foreach (var suffix in new[] { "", "（微信阶段稿）" })
            {
                File.WriteAllText(legacy, "## 第 1 段 · 视频 00:00 – 00:02" + suffix + "\n第一段摘要\n");
                var inventory = sample.StudyInventory(request);
                var clips = (List<Dictionary<string, object>>)inventory.GetType().GetProperty("clips").GetValue(inventory);
                var clip = clips.Single();
                if (!true.Equals(clip["valid"]) || !true.Equals(clip["hasTranscript"]) ||
                    !Equals(clip["hasSummary"], suffix == ""))
                    throw new InvalidOperationException("旧版转录、摘要或阶段稿识别有误。");
            }
        }

        private static void TestAudioBackup(string directory)
        {
            const string course = "本地备份", title = "测试 · 第01段";
            var block = new byte[8000];
            for (int i = 0; i < block.Length; i += 4) block[i + 1] = 12;
            for (int i = 0; i < 2; ++i)
            using (var file = new NoteVault.AudioFile(directory, course, title))
            {
                file.Open();
                for (int j = 0; j < 8; ++j) file.WritePcm(block, block.Length);
                if (!file.Relative.Contains("未完成") || file.Seconds != 2 || !file.Heard)
                    throw new InvalidOperationException("录制中的音频未正确标记。");
                var open = new FileInfo(Path.Combine(directory, file.Relative));
                var live = DeskMcp.DescribeWave(open, true);
                var signal = (Dictionary<string, object>)live["recentLevel"];
                if (!true.Equals(live["sizeMatchesHeader"]) || (double)signal["windowSeconds"] != 2 ||
                    (int)signal["peak"] != 3072 || Math.Abs((double)signal["rms"] - 3072 / Math.Sqrt(2)) > 0.01 ||
                    (bool)signal["allZero"] || signal.Count != 4 ||
                    DeskMcp.DescribeWave(open).ContainsKey("recentLevel"))
                    throw new InvalidOperationException("MCP 录音电平或导出列表边界不正确。");
                string path = Path.Combine(directory, file.Complete(2));
                if (String.IsNullOrEmpty(file.Identity) || file.Identity != NoteVault.ExportId(path) ||
                    DeskMcp.DescribeWave(new FileInfo(path), true, file.Identity) == null ||
                    DeskMcp.DescribeWave(new FileInfo(path), true, new string('0', 32)) != null)
                    throw new InvalidOperationException("MCP 未能按文件标识核对本段音频。");
                if (!File.Exists(path) || path.Contains("未完成") || File.ReadAllBytes(path).Length != 64044 ||
                    i == 1 && !path.EndsWith(" (2).wav", StringComparison.Ordinal))
                    throw new InvalidOperationException("音频重名或时长校验失败。");
            }
            using (var original = new NoteVault.AudioFile(directory, course, "同页分段"))
            {
                var pcm = new byte[4 * 32000];
                for (int i = 0; i < pcm.Length; ++i) pcm[i] = (byte)(i % 251);
                original.WritePcm(pcm, pcm.Length);
                string saved = null;
                using (var continuation = original.Rotate(4, path => saved = path))
                {
                    if (saved == null || saved.Contains("未完成") || continuation.Heard || continuation.Seconds != 3 ||
                        continuation.Identity == original.Identity ||
                        !File.ReadAllBytes(Path.Combine(directory, saved)).Skip(44).SequenceEqual(pcm))
                        throw new InvalidOperationException("分段接缝与前一段末尾不一致。");
                    try { continuation.Complete(3); throw new InvalidOperationException("接缝被误判为新音频。"); }
                    catch (IOException) { }
                    continuation.WritePcm(block, block.Length);
                    string next = continuation.Complete(3.25);
                    if (next == saved || !File.ReadAllBytes(Path.Combine(directory, next)).Skip(44)
                        .SequenceEqual(pcm.Skip(32000).Concat(block)))
                        throw new InvalidOperationException("连续采集有重复或丢失的样本。");
                }
            }
            using (var partial = new NoteVault.AudioFile(directory, course, title))
            {
                partial.WritePcm(block, block.Length);
                try { partial.Complete(40); throw new InvalidOperationException("缺失音频被标成完整。"); }
                catch (IOException) { }
                if (!partial.Relative.Contains("未完成")) throw new InvalidOperationException("未保留中断音频。");
            }
            using (var silent = new NoteVault.AudioFile(directory, course, title))
            {
                silent.WritePcm(new byte[32000], 32000);
                var info = DeskMcp.DescribeWave(new FileInfo(Path.Combine(directory, silent.Relative)), true);
                var level = (Dictionary<string, object>)info["recentLevel"];
                if (!(bool)level["allZero"] || (int)level["peak"] != 0 || (double)level["rms"] != 0)
                    throw new InvalidOperationException("MCP 未检出全零音频窗口。");
                try { silent.Complete(1); throw new InvalidOperationException("全静音文件被标成完整。"); }
                catch (IOException) { }
            }
            string pathToCheck;
            using (var test = new NoteVault.AudioFile(directory, course, title))
            {
                test.Open();
                test.WritePcm(block, block.Length);
                test.WritePcm(new byte[192000], 192000);
                pathToCheck = Path.Combine(directory, test.Relative);
                var trailing = (Dictionary<string, object>)DeskMcp.DescribeWave(new FileInfo(pathToCheck), true)["recentLevel"];
                if (!(bool)trailing["allZero"] || (double)trailing["windowSeconds"] != 6)
                    throw new InvalidOperationException("MCP 读取了六秒范围以外的音频。");
                test.WritePcm(new byte[] { 0, 128 }, 2);
                var edge = (Dictionary<string, object>)DeskMcp.DescribeWave(new FileInfo(pathToCheck), true)["recentLevel"];
                if ((int)edge["peak"] != 32768 || (bool)edge["allZero"])
                    throw new InvalidOperationException("MCP 无法处理负满幅采样。");
            }
            // An incomplete write may temporarily leave a stale WAV header.
            using (var extra = File.Open(pathToCheck, FileMode.Append)) extra.WriteByte(0);
            var torn = DeskMcp.DescribeWave(new FileInfo(pathToCheck), true);
            if (!false.Equals(torn["sizeMatchesHeader"]) || torn["recentLevel"] != null)
                throw new InvalidOperationException("MCP 将残缺文件当成了可测量的音频。");
        }

        private async Task Snapshot()
        {
            using (var stream = File.Create(Path.Combine(root, "desk-" + (++images) + ".png")))
                await Ui.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
        }

        private void TestDone(bool success, string message)
        {
            if (closing) return;
            var sequence = string.Join(" ", steps);
            var notes = Directory.GetFiles(vault.Folder, "*.md", SearchOption.AllDirectories);
            var bodies = notes.Select(File.ReadAllText).ToArray();
            if (lectureRate > 0)
            {
                string progress = Path.Combine(root, "probe.txt");
                success = success && sequence == "route start finish start finish start finish start finish start finish restore"
                    && bodies.Length == 2 && bodies.All(body => body.Contains("离线模拟摘要") && body.Contains("最后一段"))
                    && bodies.Any(body => body.Contains("## 第 4 段") && body.Contains("1:39:54"))
                    && File.Exists(progress) && File.ReadAllText(progress).Contains("recovering");
            }
            else success = success && sequence == "route start finish start finish restore route start stop restore route start finish start finish restore route start finish restore"
                && notes.Length == 5 && bodies.Count(text => text.Contains("离线模拟摘要")) == 4
                && bodies.Count(text => text.Contains("中断前，非整节")) == 2
                && bodies.Any(text => text.Contains("手动补存") && text.Contains("手动测试摘要"));
            File.WriteAllText(Path.Combine(root, "result.txt"), (success ? "PASS " : "FAIL ")
                + sequence + " | notes=" + notes.Length + " | slow=" + slowRequests + " | retry=" + retryRequests + "\n" + message);
            Environment.ExitCode = success ? 0 : 1;
            Close();
        }
    }
}
