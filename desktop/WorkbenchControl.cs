using System;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    internal sealed partial class Desk
    {
        private readonly bool controlTest, controlRequested;
        private ControlPipe controlPipe;
        private TaskCompletionSource<Map> pendingControl;
        private string controlNonce;

        private void StartControls()
        {
            if (controlPipe != null || closing || test && !controlTest) return;
            var suffix = controlTest ? ".test." + Guid.NewGuid().ToString("N") : "";
            try
            {
                controlPipe = new ControlPipe(suffix, (name, args, expires) =>
                    Dispatcher.InvokeAsync(() => HandleControl(name, args, expires)).Task.Unwrap());
                if (controlTest) _ = TestControls(suffix);
            }
            catch (Exception)
            {
                if (controlTest) { Environment.ExitCode = 1; Close(); return; }
                // Control must never be a prerequisite for using the workbench.
                Send(new { type = "controlUnavailable" });
            }
        }

        private void CloseControls()
        {
            controlPipe?.Dispose();
            pendingControl?.TrySetCanceled();
        }

        private void ReceiveControl(Map result)
        {
            if (pendingControl == null || !result.TryGetValue("nonce", out var n) || (string)n != controlNonce) return;
            if (result.TryGetValue("error", out var e) && e is string problem && problem.Length < 160)
                pendingControl.TrySetResult(new Map { ["error"] = problem });
            else if (result.TryGetValue("value", out var value) && value is Map)
                pendingControl.TrySetResult(new Map { ["value"] = value });
        }

        private async Task<Map> HandleControl(string name, Map args, long expires)
        {
            DeskCommands.Validate(name, args);
            if (closing || pendingControl != null || Ui.Source != Home || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= expires)
                return new Map { ["error"] = "工作台暂时不可用，请重新查状态。" };
            // Only the trusted shell can receive this frame. No call to the
            // remote course WebView or its script evaluator is made here.
            var current = pendingControl = new TaskCompletionSource<Map>(TaskCreationOptions.RunContinuationsAsynchronously);
            controlNonce = Guid.NewGuid().ToString("N");
            try
            {
                Send(new { type = "deskCommand", nonce = controlNonce, expiresAt = expires,
                    tool = DeskCommands.RecorderCheck(name) ? DeskCommands.Status : name, args });
                if (await Task.WhenAny(current.Task, Task.Delay(DeskCommands.StudyQuery(name, args) ? 41000 : 8000)) != current.Task)
                    return new Map { ["error"] = "工作台应答超时，请先核对任务状态。" };
                var result = await current.Task;
                if (!result.TryGetValue("value", out var content) || !(content is Map status)) return result;
                string wechatInput = "unknown";
                bool recoveryPending = false;
                if ((name == DeskCommands.Status || DeskCommands.RecorderCheck(name)) && true.Equals(status["enabled"]))
                {
                    // The queue can be stopped while a separate WeType
                    // process is still recording. Report the two independently.
                    if (test) wechatInput = capturing ? "cable" : "idle";
                    else
                    {
                        var observed = Task.Run(Audio.WeTypeInput);
                        if (await Task.WhenAny(observed, Task.Delay(1500)) == observed)
                            wechatInput = await observed;
                        try { recoveryPending = !routed && Audio.HasSnapshot(); }
                        catch { recoveryPending = !routed; }
                    }
                    status["wechatInput"] = wechatInput;
                    status["deviceRecoveryPending"] = recoveryPending;
                    status["devicesInUse"] = routed;
                    status["recorderActive"] = capturing;
                    status["finishing"] = finishing;
                    status["version"] = DeskMcp.Version;
                    status["pendingNotes"] = vault.PendingCount();
                }
                if (name == DeskCommands.Status && !true.Equals(status["enabled"]))
                    status["next"] = "请在工作台的设置中开启「本机 MCP 控制」，然后重新查询 desk_status。";
                if (!DeskCommands.RecorderCheck(name)) return result;
                if (!true.Equals(status["enabled"])) return new Map { ["error"] = "本机控制未启用。" };
                if (routed || capturing || finishing || true.Equals(status["busy"]))
                    return new Map { ["error"] = "工作台正忙，请在空闲时检查录音笔。" };
                if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= expires)
                    return new Map { ["error"] = "指令已过期，未操作微信窗口。" };
                bool devices = test;
                string windowState = "ready";
                if (!test && wechatInput != "idle")
                    windowState = wechatInput == "unknown" ? "unavailable" : "inUse";
                else if (!test)
                {
                    try { await recorder.InspectAsync(name == DeskCommands.ShowRecorder); }
                    catch (Exception error)
                    {
                        var text = error.Message;
                        windowState = text.Contains("最小化") ? "minimized" :
                            text.Contains("未找到微信输入法") ? "closed" :
                            text.Contains("未能稳定识别") ? "unrecognized" :
                            text.Contains("多个微信") ? "ambiguous" : "unavailable";
                    }
                    if (!closing && !routed) try { await recorder.ProbeAsync(); devices = true; } catch (Exception) { }
                }
                return new Map { ["value"] = new { devicesReady = devices && !recoveryPending, wechatInput,
                    ready = devices && !recoveryPending && wechatInput == "idle" && windowState == "ready",
                    deviceRecoveryPending = recoveryPending, windowState, startButtonVisible = windowState == "ready",
                    folderSelected = status["folderSelected"], simulated = test } };
            }
            finally { pendingControl = null; controlNonce = null; }
        }

        // A private pipe and a temporary workbench profile exercise the real
        // stdio protocol and IPC path without touching the live desktop.
        private async Task TestControls(string suffix)
        {
            try
            {
                using (var service = new DeskMcp(true, root, suffix)) await service.Serve();
            }
            catch (Exception) { Environment.ExitCode = 1; }
            finally { if (!closing) Close(); }
        }
    }
}
