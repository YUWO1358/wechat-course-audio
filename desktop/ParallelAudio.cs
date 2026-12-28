using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace CourseDesk
{
    internal sealed partial class Desk
    {
        // A channel is bound to a single canonical replay and a single open
        // output file. The isolated player sends only PCM, never system audio.
        private readonly Dictionary<string, Catalogue> channels = new Dictionary<string, Catalogue>();

        private void RegisterChannel(Catalogue state, Map data)
        {
            if (channels.Count >= 2 || channels.ContainsKey(state.Key) || catalogue != null ||
                routed || closing || !state.Source.Contains("/livingroom?") ||
                channels.Values.Any(c => c.Source == state.Source))
                throw new InvalidOperationException("一次只能录制两节不同的同济回放。");
            if (String.IsNullOrEmpty(vault.Folder)) throw new InvalidOperationException("请先选择课程库。");
            state.Audio = new NoteVault.AudioFile(vault.Folder, (string)data["folder"], (string)data["stem"]);
            channels.Add(state.Key, state);
            if (!test && channels.Count == 1) SetThreadExecutionState(0x80000001);
        }

        private Catalogue RequireChannel(string key)
        {
            if (key == null || !channels.TryGetValue(key, out var channel) || !Live(channel) ||
                channel.Site == null || channel.Site.Source != channel.Source || !channel.Site.IsMuted)
                throw new InvalidOperationException("独立播放页已切换或关闭，已停止该路录音。");
            return channel;
        }

        private async Task<object> DrainAudio(string key, string script)
        {
            var channel = RequireChannel(key);
            var part = await ReadCatalogue(key, script, false, true) as Map;
            if (channel != RequireChannel(key) || part == null || !(part["pcm"] is string pcm))
                throw new InvalidOperationException("未能接收本节音频。");
            channel.Audio.Write(pcm);
            return new { seconds = channel.Audio.Seconds, heard = channel.Audio.Heard, audioId = channel.Audio.Identity, problem = part["problem"] };
        }

        private string CompleteAudio(string key, double duration, Map range)
        {
            try
            {
                var audio = RequireChannel(key).Audio;
                string relative = audio.Complete(duration);
                vault.ArchiveWave(relative, audio.Identity, range);
                return relative;
            }
            finally { CloseAudio(key); }
        }

        private object RotateAudio(string key, string audioId, double duration, Map range)
        {
            var channel = RequireChannel(key);
            var previous = channel.Audio;
            if (range == null || previous.Identity != audioId || !DeskCommands.Id(audioId) ||
                !(duration > 3) || Math.Abs(Convert.ToDouble(range["to"]) - Convert.ToDouble(range["from"]) - duration) > .001)
                throw new InvalidOperationException("分段录音与回放进度不一致。");
            channel.Audio = previous.Rotate(duration, file => vault.ArchiveWave(file, audioId, range));
            previous.Dispose();
            return new { file = previous.Relative, previousId = audioId, audioId = channel.Audio.Identity,
                seconds = channel.Audio.Seconds };
        }

        private void CloseAudio(string key = null)
        {
            if (channels.Count == 0) return;
            foreach (var channel in channels.Values.ToArray())
            {
                if (key != null && channel.Key != key) continue;
                channels.Remove(channel.Key);
                CloseView(channel);
            }
            if (!test && channels.Count == 0) SetThreadExecutionState(0x80000000);
        }

        private void InstallAudioFixture(CoreWebView2 view, string source)
        {
            int tone = source.Contains("sub_id=12&") ? 400 : 760;
            // The control fixture must match the foreground replay duration
            // so a remapped plan can verify the independent player's identity.
            int seconds = controlTest ? (source.Contains("sub_id=11&") ? 22 : 2) : 6;
            var html = "<!doctype html><meta charset=utf-8><title>录音自测</title>" +
                "<video id=cmc_player_video width=640 height=360 controls preload=auto src=\"data:audio/wav;base64," +
                Wav(seconds, tone) + "\"></video>";
            view.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            view.WebResourceRequested += (s, e) =>
            {
                e.Response = source == e.Request.Uri
                    ? view.Environment.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes(html)),
                        200, "OK", "Content-Type: text/html; charset=UTF-8\r\nCache-Control: no-store")
                    : view.Environment.CreateWebResourceResponse(null, 403, "Blocked", "");
            };
        }
    }
}
