using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    internal sealed partial class DeskMcp
    {
        private static bool Flag(Map item, string key)
            => item != null && item.TryGetValue(key, out var value) && true.Equals(value);

        // Release the command pipe before waiting so pause and stop remain
        // available while the desktop is playing a long lesson.
        private async Task<object> WaitForStatus(string name, Map args, CancellationToken cancel, Func<string,Task> progress)
        {
            DeskCommands.Validate(name, args);
            bool actionWait = name == DeskCommands.WaitAction;
            bool speechWait = name == DeskCommands.WaitTranscription;
            string id = Value(args, actionWait ? "actionId" : speechWait ? "jobId" : "taskId");
            string until = Value(args, "until") ?? "started";
            int limit = (args.TryGetValue("timeoutSeconds", out var seconds) ? (int)seconds : 15) * 1000;
            var timer = Stopwatch.StartNew();
            string previous = null;
            for (;;)
            {
                cancel.ThrowIfCancellationRequested();
                var status = await DeskStatus(new Map());
                cancel.ThrowIfCancellationRequested();
                if (!Flag(status, "connected") || !Flag(status, "enabled"))
                    throw new InvalidOperationException("无法核对指定任务。请先查询 desk_status，不要重复提交。");
                bool expired = timer.ElapsedMilliseconds >= limit;
                if (speechWait)
                {
                    var queue = Dict(status, "transcription");
                    if (Value(queue, "jobId") != id)
                        throw new InvalidOperationException("转写队列已变化，请根据 desk_status.transcription 核对 jobId。");
                    string phase = Value(queue, "phase");
                    bool done = phase == "complete" || phase == "cancelled" || phase == "paused";
                    if (done || expired)
                        return new { transcription = queue, timedOut = !done, needsAttention = phase == "paused" || Convert.ToInt32(queue["review"]) > 0 };
                    string stamp = String.Join("|", phase, queue["completed"], queue["segments"]);
                    if (progress != null && previous != stamp)
                        await progress(String.Format("本地转写 · 完成 {0} 份 · 队列剩余 {1} 份 · 当前已保存 {2} 段",
                            queue["completed"], queue["pending"], queue["segments"]));
                    previous = stamp;
                }
                else if (actionWait)
                {
                    var action = Dict(status, "action");
                    if (Value(action, "actionId") != id)
                        throw new InvalidOperationException("工作台的最近操作与 actionId 不符。请查 desk_status.action。");
                    bool done = Value(action, "state") != "running";
                    if (progress != null && !done && !expired && previous == null)
                    {
                        previous = "running";
                        await progress("工作台正在打开或识别课程");
                    }
                    if (done || expired)
                        return new { action, timedOut = !done, page = Value(status, "page"), platform = Value(status, "platform"),
                            canScan = Flag(status, "canScan"), currentIdentified = Flag(status, "currentIdentified"),
                            lessonCount = status["lessonCount"] };
                }
                else
                {
                    var task = Dict(status, "task");
                    var result = Dict(status, "lastResult");
                    bool ended = Value(result, "taskId") == id && Value(task, "taskId") != id;
                    if (!ended && (Value(task, "taskId") != id || Value(task, "kind") == "playback"))
                        throw new InvalidOperationException("taskId 与当前或最近结束的录音不符。请查 desk_status 和 recording_status。");
                    string input = Value(status, "wechatInput");
                    bool audio = Value(ended ? result : task, "kind") == "audio" || Flag(ended ? result : task, "fallback") || Flag(ended ? result : task, "local");
                    bool confirmed = !ended && Value(task, "stage") == "playing" && !Flag(task, "stopping")
                        && (audio ? Flag(task, "audioConfirmed") : Flag(status, "recorderActive") && input == "cable");
                    string state = ended ? Value(result, "outcome") : Flag(task, "stopping") ? "stopping" : Value(task, "stage");
                    string key = ended ? null : String.Join("|", state, task["index"], task["part"], task["savedCount"],
                        task["deferredCount"], confirmed, input, Value(task, "lanes"));
                    bool reached = until == "ended" ? ended : until == "started" ? confirmed : ended || previous != null && key != previous;
                    bool recovery = Flag(status, "deviceRecoveryPending");
                    if (ended || reached || expired)
                        return new { taskId = id, until, reached, timedOut = !ended && !reached, ended, state,
                            recordingConfirmed = confirmed, task = ended ? null : task, result = ended ? result : null,
                            wechatInput = input, devicesInUse = Flag(status, "devicesInUse"), deviceRecoveryPending = recovery,
                            pendingNotes = status["pendingNotes"],
                            needsAttention = state == "failed" || recovery || !audio && (input == "other" ||
                                ended && (input != "idle" || Flag(status, "devicesInUse")) ||
                                !ended && Flag(status, "recorderActive") && input != "cable") };
                    if (progress != null && key != previous)
                        await progress(String.Format("第 {0} / {1} 讲 · 第 {2} 段 · {3}", task["index"] ?? "–", task["total"] ?? "–",
                            task["part"] ?? "–", state));
                    previous = key;
                }
                await ControlPipe.WaitChange(pipeSuffix, Math.Max(1, Math.Min(8000, limit - (int)timer.ElapsedMilliseconds)), cancel);
            }
        }
    }
}
