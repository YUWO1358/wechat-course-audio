using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    // One allow-list for the stdio client and the workbench. No request can
    // name a native action, supply browser code, set paths or change devices.
    internal static class DeskCommands
    {
        internal const string Status = "desk_status";
        internal const string Open = "open_workbench";
        internal const string Check = "check_recorder";
        internal const string ShowRecorder = "open_recorder";
        internal const string WaitRecording = "wait_for_recording";
        internal const string WaitAction = "wait_for_action";
        internal const string WaitTranscription = "wait_for_transcription";
        internal const string Report = "course_report", Rebuild = "rebuild_notes";
        internal const string Transcribe = "transcribe_course", SpeechControl = "control_transcription";
        internal const string Pause = "pause_recording", Resume = "resume_recording", Cancel = "cancel_recording";
        // Starting a prepared task rechecks the vault against the preview.
        // Use the same deadline as the preview, including on large libraries.
        internal static bool StudyQuery(string name, Map args) => name == Report || name == Transcribe || name == Resume || name == "start_recording" ||
            name == "prepare_recording" && args.TryGetValue("mode", out var mode) &&
            (Equals(mode, "study") || Equals(mode, "local") || Equals(mode, "hybrid") || Equals(mode, "audio") && args.TryGetValue("fromStart", out var restart) && false.Equals(restart));
        internal static bool IsWait(string name) => name == WaitRecording || name == WaitAction || name == WaitTranscription;
        internal static bool CanWait(string name, Map args) => IsWait(name) && args != null && Valid(name, args);
        internal static bool RecorderCheck(string name) => name == Check || name == ShowRecorder;
        internal const string IdPattern = "^[0-9a-f]{32}$";
        internal static readonly string[] Sites = { "tongji", "bilibili", "youtube" };
        private static readonly string[] Sources = { "resume", "course", "lessons", "selection", "current" };
        private static readonly string[] Conditions = { "started", "change", "ended" };
        private static readonly int[] Intervals = { 30, 45, 60, 120 };

        private static readonly Dictionary<string,string> Descriptions = new Dictionary<string,string> {
            [Open] = "打开同目录的桌面工作台并连接本机控制。若已打开则返回实时状态。不播放、不切换设备、不录音。",
            [Status] = "查询工作台、任务及结果。wechatInput 独立报告微信输入状态（idle、cable、other、unknown），deviceRecoveryPending 表示设备仍待恢复。不启动工作台。",
            [Check] = "仅在空闲时检查虚拟声卡与已打开的微信录音笔开始按钮，不切换设备、不录音。",
            [ShowRecorder] = "空闲时打开或还原微信输入法 AI 录音笔，检查开始按钮，不启动录音、不切换设备。",
            ["open_course"] = "静音打开指定平台首页或已识别的课次。platform 和 lessonId 二选一。用返回的 actionId 调用 wait_for_action。",
            ["scan_courses"] = "识别并保存当前课程页和目录。用返回的 actionId 调用 wait_for_action，再用 list_courses 选课。不会开始录音。",
            [Report] = "按课程全名核对各讲的原始 WAV、微信摘要、完整转录、课堂复习、索引和设备状态。gaps 为缺少音频的区间，时长未知时 to 为 null。不会返回笔记正文。",
            [Transcribe] = "仅处理当前课程已有且已核验的 WAV。默认补缺，all 生成独立本地稿。仅处理指定讲次时同时传本课 lessonIds。不会开录、播放、联网安装模型或覆盖微信稿。通过 desk_status.transcription 查看队列，完成后核对 course_report。",
            [WaitTranscription] = "按 jobId 等待本地转写完成、暂停或取消。可重复等待同一队列，超时不会中断识别或重新添加任务。",
            [SpeechControl] = "按 desk_status.transcription.jobId 暂停、继续或取消本地转写。保留已写入的分段，不操作录音设备。",
            [Rebuild] = "依据已归档的微信摘要和转录，在当前课程库生成各讲的课堂复习、合并转录和复习索引。保留手工修改，不录音。用 wait_for_action 等待完成。",
            [WaitAction] = "等指定的打开或识别操作结束。检查 action.state 和 canScan。timedOut 为真时可继续等待，不要重复提交。",
            ["prepare_recording"] = "预览顺序、起点和保存设置，返回五分钟内有效的 planId。新预览替代旧预览。不录音、不切换设备。只存 WAV 须明确选 audio。",
            ["start_recording"] = "仅在用户明确要求录音且已核对预览时执行。按 planId 启动。微信模式临时切换系统音频设备，audio 模式仅存 WAV，local 后台转写不调用微信。回执表示受理，用返回的 taskId 调用 wait_for_recording。",
            [WaitRecording] = "按 taskId 等待录音开始、阶段变化或结束。返回实时进度与设备状态。timedOut 只表示本次等待到期，不会停录。结束后核对 outcome、wechatInput 和保存结果。",
            [Pause] = "暂停指定的笔记录制任务，保存已录片段并释放设备。等待 ended，确认结果 paused 后可继续。",
            [Resume] = "用户已要求继续时，按 desk_status.resumable.taskId 恢复原队列和录音设置，返回新 taskId。study 会重新核对音频缺口。可能切换设备并开始微信录音。",
            [Cancel] = "按 taskId 取消当前录音或待恢复的队列。保留已写的文件，取消后不再推荐续录。",
            ["stop_recording"] = "按 desk_status 的 taskId 结束对应录音，微信按原设置保留本段，不强制丢弃摘要。audio 模式保留未完成 WAV。用 wait_for_recording 的 ended 等待收尾。"
        };

        internal static bool Known(string name) => name != null && Descriptions.ContainsKey(name);
        internal static IEnumerable<object> Definitions()
        {
            foreach (var row in Descriptions)
            {
                var name = row.Key;
                var props = new Map();
                var required = new string[0];
                var identifier = new { type = "string", pattern = IdPattern, minLength = 32, maxLength = 32 };
                if (name == Report || name == Rebuild || name == Transcribe)
                {
                    props["course"] = new { type = "string", minLength = 1, maxLength = 160, description = "list_courses 返回的课程全名" };
                    required = new[] { "course" };
                    if (name == Transcribe)
                    {
                        props["scope"] = new { type = "string", @enum = new[] { "missing", "all" }, @default = "missing" };
                        props["lessonIds"] = new { type = "array", items = identifier, minItems = 1, maxItems = 120, uniqueItems = true,
                            description = "只转写指定的一讲或几讲。传 list_courses 中同一课程的课次编号，省略表示整门课。" };
                    }
                }
                if (name == SpeechControl)
                {
                    props["jobId"] = identifier;
                    props["operation"] = new { type = "string", @enum = new[] { "pause", "resume", "cancel" } };
                    required = new[] { "jobId", "operation" };
                }
                if (name == "open_course")
                {
                    props["platform"] = new { type = "string", @enum = Sites, description = "打开平台首页。与 lessonId 二选一。" };
                    props["lessonId"] = new { type = "string", pattern = IdPattern, minLength = 32, maxLength = 32,
                        description = "list_courses 返回的课次编号。不要传网址或课名。" };
                }
                if (IsWait(name))
                {
                    string key = name == WaitRecording ? "taskId" : name == WaitTranscription ? "jobId" : "actionId";
                    props[key] = identifier;
                    props["timeoutSeconds"] = new { type = "integer", minimum = 1, maximum = 30, @default = 15 };
                    if (name == WaitRecording)
                        props["until"] = new { type = "string", @enum = Conditions, @default = "started",
                            description = "started 等待录音确认，change 等待阶段、课次或段号变化，ended 等待收尾。任务提前结束时立即返回。" };
                    required = new[] { key };
                }
                if (name == "prepare_recording")
                {
                    props["source"] = new { type = "string", @enum = Sources,
                        description = "resume 续录上次微信队列。course 加课程全名，选未完成课次。lessons 加 lessonIds，按指定顺序。selection 录工作台已勾选课次。current 录已识别的当前回放。后三种可重录。" };
                    props["mode"] = new { type = "string", @enum = new[] { "study", "wechat", "audio", "local", "hybrid" }, @default = "wechat",
                        description = "local 仅同济，用独立网页音轨录制缺口并排队本地转写，不操作微信或剪贴板。hybrid 是微信优先，缺原文时本地补稿。两者需已安装模型。study 核对缺口，后台静音保存 WAV、微信摘要、可用的转录及复习笔记。预览中 usesClipboard 为真时，核实本段后会复制原文并替换系统剪贴板。微信不可用时同济可仅存音频。wechat 沿用原队列设置。audio 只存同济回放原音。加 fromStart=false 可按 course 或 lessons 只补缺口，自动排队，最多两路，长录音分段落盘。省略 fromStart 时仅允许 lessons 指定一或两节从头录。" };
                    props["course"] = new { type = "string", minLength = 1, maxLength = 160, description = "仅用于 course，填写课程全名。" };
                    props["lessonIds"] = new { type = "array", items = identifier, minItems = 1, maxItems = 120, uniqueItems = true,
                        description = "仅用于 lessons，从 list_courses 取得，按播放顺序传入。" };
                    props["saveNotes"] = new { type = "boolean", description = "单节可选，连播强制保存到已设置的课程库。" };
                    props["backupAudio"] = new { type = "boolean", description = "仅本次额外保存 WAV，需同时保存笔记。续录默认沿用上次任务设置。" };
                    props["splitMinutes"] = new { type = "integer", @enum = Intervals, description = "本次微信笔记的分段间隔，单位为分钟。设置时须保存笔记。" };
                    props["fromStart"] = new { type = "boolean", description = "audio 省略时从头录，仅接受 false 表示校验原音并从每个缺口前 3 秒接续。微信模式中 true 表示每节从头录制，默认从各节进度前 3 秒开始。study 和 resume 不用此参数。" };
                    props["rewindTo"] = new { type = "integer", minimum = 0, description = "仅用于 resume。首讲向前补录到已核对的整秒，实际开录再提前 3 秒。不能跳过未保存内容。" };
                    required = new[] { "source" };
                }
                if (name == "start_recording" || name == "stop_recording" || name == Pause || name == Resume || name == Cancel)
                {
                    string key = name == "start_recording" ? "planId" : "taskId";
                    props[key] = identifier;
                    required = new[] { key };
                }
                yield return new {
                    name, description = row.Value,
                    inputSchema = new { type = "object", properties = props, additionalProperties = false, required },
                    annotations = new {
                        readOnlyHint = name == Status || name == Check || name == Report || IsWait(name),
                        destructiveHint = name == "stop_recording" || name == Cancel || name == SpeechControl,
                        idempotentHint = name == "start_recording" || name == "stop_recording" || name == Open || name == Pause || name == Resume || name == Cancel || name == Report || IsWait(name),
                        openWorldHint = name == ShowRecorder || name == "open_course" || name == "scan_courses" || name == "start_recording" || name == "stop_recording" || name == Resume || name == Pause || name == Cancel
                    }
                };
            }
        }

        internal static bool Id(object value) => value is string id && id.Length == 32 && Regex.IsMatch(id, IdPattern);
        internal static void Validate(string name, Map args)
        {
            if (Known(name) && args != null && Valid(name, args)) return;
            switch (name)
            {
                case "open_course": throw new InvalidOperationException("请只传 platform 或 list_courses 返回的一个 lessonId。");
                case "prepare_recording": throw new InvalidOperationException("请核对 source 和参数。course 需课程全名，lessons 需不重复的 lessonIds。audio 整课或超过两讲须设置 fromStart=false，不接受微信设置。");
                case WaitRecording: throw new InvalidOperationException("请传入 taskId，until 可选 started、change 或 ended，timeoutSeconds 为 1 到 30 的整数。");
                case WaitTranscription: throw new InvalidOperationException("请传入转写队列的 jobId，timeoutSeconds 为 1 到 30 的整数。");
                case WaitAction: throw new InvalidOperationException("请传入打开或识别操作返回的 actionId，timeoutSeconds 为 1 到 30 的整数。");
                case "start_recording": throw new InvalidOperationException("只传 prepare_recording 返回的 planId。");
                case Report: case Rebuild: throw new InvalidOperationException("只传 list_courses 中的课程全名 course。");
                case Resume: throw new InvalidOperationException("只传 desk_status.resumable 中的 taskId。");
                case Pause: case Cancel:
                case "stop_recording": throw new InvalidOperationException("只传 desk_status 中当前录音的 taskId。");
                default: throw new InvalidOperationException("控制操作或参数不符合工具定义。");
            }
        }

        private static bool Valid(string name, Map args)
        {
            switch (name)
            {
                case SpeechControl:
                    return args.Count == 2 && args.TryGetValue("jobId", out var job) && Id(job)
                        && args.TryGetValue("operation", out var op) && new[] { "pause", "resume", "cancel" }.Contains(op as string);
                case Report: case Rebuild: case Transcribe:
                    if (name == Transcribe)
                    {
                        if (args.Keys.Any(k => k != "course" && k != "scope" && k != "lessonIds")) return false;
                        if (args.TryGetValue("scope", out var scope) && !Equals(scope, "missing") && !Equals(scope, "all")) return false;
                        if (args.TryGetValue("lessonIds", out var filter) &&
                            (!(filter is IList subset) || subset.Count < 1 || subset.Count > 120 ||
                             !subset.Cast<object>().All(Id) || subset.Cast<string>().Distinct().Count() != subset.Count)) return false;
                    }
                    else if (args.Count != 1) return false;
                    return args.TryGetValue("course", out var value) && value is string text &&
                        !String.IsNullOrWhiteSpace(text) && text.Length <= 160 && !text.Any(Char.IsControl) &&
                        !text.Contains("://") && !text.Contains("\\");
                case "open_course":
                    return args.Count == 1 && (args.TryGetValue("platform", out var site) && Sites.Contains(site as string)
                        || args.TryGetValue("lessonId", out var lesson) && Id(lesson));
                case "start_recording": return args.Count == 1 && args.TryGetValue("planId", out var plan) && Id(plan);
                case Pause: case Resume: case Cancel: case "stop_recording":
                    return args.Count == 1 && args.TryGetValue("taskId", out var task) && Id(task);
                case WaitRecording:
                case WaitTranscription:
                case WaitAction:
                    string key = name == WaitRecording ? "taskId" : name == WaitTranscription ? "jobId" : "actionId";
                    return args.TryGetValue(key, out var id) && Id(id)
                        && (!args.TryGetValue("timeoutSeconds", out var limit) || limit is int n && n >= 1 && n <= 30)
                        && (!args.TryGetValue("until", out var until) || name == WaitRecording && Conditions.Contains(until as string))
                        && args.Keys.All(k => k == key || k == "timeoutSeconds" || k == "until");
                case "prepare_recording":
                    if (!args.TryGetValue("source", out var source) || !Sources.Contains(source as string)) return false;
                    if (args.TryGetValue("rewindTo", out var rewind) && (!Equals(source, "resume") || !(rewind is int seconds) || seconds < 0)) return false;
                    if (args.Keys.Any(k => k != "source" && k != "course" && k != "lessonIds" && k != "saveNotes" && k != "backupAudio" && k != "mode" && k != "rewindTo" && k != "fromStart" && k != "splitMinutes")
                        || args.TryGetValue("saveNotes", out var save) && !(save is bool)
                        || args.TryGetValue("fromStart", out var restart) && (!(restart is bool) || Equals(source, "resume"))
                        || args.TryGetValue("splitMinutes", out var minutes) && (!(minutes is int m) || !Intervals.Contains(m) || false.Equals(save))
                        || args.TryGetValue("backupAudio", out var backup) && !(backup is bool)) return false;
                    var byName = (string)source == "course";
                    var byId = (string)source == "lessons";
                    if (args.TryGetValue("mode", out var mode) && !new[] { "wechat", "audio", "study", "local", "hybrid" }.Contains(mode as string)) return false;
                    if ((Equals(mode, "study") || Equals(mode,"local") || Equals(mode,"hybrid")) && (args.ContainsKey("rewindTo") || args.ContainsKey("fromStart") ||
                        false.Equals(save) || args.TryGetValue("backupAudio", out var raw) && false.Equals(raw))) return false;
                    bool audio = Equals(mode, "audio");
                    bool gaps = audio && args.Count == 4 && args.TryGetValue("fromStart", out var full) && false.Equals(full);
                    if (audio && !(gaps ? byId || byName : byId && args.Count == 3)) return false;
                    if (args.ContainsKey("course") != byName || args.ContainsKey("lessonIds") != byId) return false;
                    if (byName)
                    {
                        string course = args["course"] as string;
                        return !String.IsNullOrWhiteSpace(course) && course.Length <= 160 && !course.Any(Char.IsControl)
                            && !course.Contains("://") && !course.Contains("\\");
                    }
                    if (!byId) return true;
                    if (!(args["lessonIds"] is IList ids) || ids.Count < 1 || ids.Count > 120) return false;
                    return (!audio || gaps || ids.Count <= 2) && ids.Cast<object>().All(Id) && ids.Cast<string>().Distinct().Count() == ids.Count;
                default: return args.Count == 0;
            }
        }
    }
}
