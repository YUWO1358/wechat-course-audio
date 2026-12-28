using System;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace CourseDesk
{
    internal sealed partial class Desk
    {
        // Auxiliary players and directory readers share the remote browser
        // profile. They never get the workbench bridge or recorder.
        private sealed class Catalogue
        {
            internal string Key, Source, Foreground;
            internal CoreWebView2Controller Controller;
            internal CoreWebView2 Site;
            internal int Context;
            internal bool Invalid;
            internal NoteVault.AudioFile Audio;
            internal readonly TaskCompletionSource<bool> Loaded =
                new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            internal TaskCompletionSource<string> Pick;
        }
        private Catalogue catalogue;

        private static string CatalogueUrl(string address)
        {
            const string home = "https://look.tongji.edu.cn/";
            if (!Allowed(address, true) || address.Length > 4096) return null;
            var uri = new Uri(address);
            if (uri.IdnHost != "look.tongji.edu.cn") return null;
            if (uri.AbsolutePath == "/") return home;
            if (uri.AbsolutePath != "/livingroom") return null;
            var query = System.Web.HttpUtility.ParseQueryString(uri.Query);
            var id = query["course_id"];
            var sub = query["sub_id"];
            var tenant = query["tenant_code"];
            foreach (string number in new[] { id, sub, tenant })
                if (String.IsNullOrEmpty(number) || number.Length > 20 ||
                    !System.Text.RegularExpressions.Regex.IsMatch(number, @"\A[0-9]+\z")) return null;
            return home + "livingroom?course_id=" + id + "&sub_id=" + sub + "&tenant_code=" + tenant;
        }

        private void CloseCatalogue(string key = null)
        {
            if (key == null) CloseAudio();
            else if (channels.ContainsKey(key)) { CloseAudio(key); return; }
            var state = catalogue;
            if (state == null || key != null && key != state.Key) return;
            catalogue = null;
            CloseView(state);
        }

        private static void CloseView(Catalogue state)
        {
            state.Invalid = true;
            state.Loaded.TrySetResult(false);
            state.Pick?.TrySetResult(null);
            try { state.Controller?.Close(); }
            catch (System.Runtime.InteropServices.COMException) { }
            catch (InvalidOperationException) { }
            finally { state.Audio?.Dispose(); }
        }

        private bool Live(Catalogue state) => state != null && !state.Invalid &&
            (state == catalogue || channels.TryGetValue(state.Key, out var channel) && channel == state) &&
            !routed && !closing && !browserFaulted && visit?.Ready == true && CatalogueUrl(Site.Source) == state.Foreground;

        private async Task OpenCatalogue(string key, string source, Map audio = null)
        {
            if (routed || browserFaulted || visit?.Ready != true || !Guid.TryParse(key, out var unused)
                || source == null || source != CatalogueUrl(source))
                throw new InvalidOperationException("请先打开同济课程页。");
            string foreground = CatalogueUrl(Site.Source);
            if (foreground == null || audio == null && source != foreground && foreground != "https://look.tongji.edu.cn/")
                throw new InvalidOperationException("同济课程页已切换。");
            var state = new Catalogue { Key = key, Source = source, Foreground = foreground };
            if (audio != null) RegisterChannel(state, audio);
            else
            {
                if (channels.Count > 0) throw new InvalidOperationException("请先结束分路录音。");
                CloseCatalogue();
                catalogue = state;
            }
            try
            {
                var host = new System.Windows.Interop.WindowInteropHelper(this).Handle;
                var controller = await Site.Environment.CreateCoreWebView2ControllerAsync(host);
                controller.IsVisible = false;
                if (!Live(state)) { controller.Close(); throw new OperationCanceledException(); }
                state.Controller = controller;
                controller.Bounds = new System.Drawing.Rectangle(audio == null ? 0 : -1500, 0, 1320, 850);
                var web = state.Site = controller.CoreWebView2;
                bool authenticating = false, errorDocument = false;
                if (browserArguments.Length > 0) campusLink?.Attach(web, () => authenticating = true);
                web.IsMuted = true;
                web.Settings.IsWebMessageEnabled = false;
                web.Settings.AreHostObjectsAllowed = false;
                web.Settings.AreDevToolsEnabled = false;
                web.Settings.AreDefaultContextMenusEnabled = false;
                web.Settings.AreDefaultScriptDialogsEnabled = false;
                web.Settings.IsBuiltInErrorPageEnabled = false;
                web.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
                web.DownloadStarting += (s, e) => e.Cancel = true;
                web.LaunchingExternalUriScheme += (s, e) => e.Cancel = true;
                web.ProcessFailed += (s, e) => CloseCatalogue(key);
                if (test)
                {
                    if (audio == null) InstallCatalogueFixture(web);
                    else InstallAudioFixture(web, source);
                }
                if (audio == null)
                    await web.AddScriptToExecuteOnDocumentCreatedAsync(
                        "document.addEventListener('play', e => { if (e.target instanceof HTMLMediaElement) e.target.pause(); }, true);");
                else controller.IsVisible = true; // off-screen, but media must keep its clock
                if (!Live(state)) throw new OperationCanceledException();
                bool started = false;
                ulong navigation = 0;
                Action<string> capture = url =>
                {
                    if (state.Pick == null || !Live(state)) return;
                    string canonical = CatalogueUrl(url);
                    if (source.Contains("/livingroom?") && canonical != null)
                    {
                        var expected = System.Web.HttpUtility.ParseQueryString(new Uri(source).Query);
                        var target = System.Web.HttpUtility.ParseQueryString(new Uri(canonical).Query);
                        if (expected["course_id"] != target["course_id"] || expected["tenant_code"] != target["tenant_code"]) return;
                    }
                    if (canonical != null && canonical != source && canonical.Contains("/livingroom?"))
                        state.Pick.TrySetResult(canonical);
                };
                web.NewWindowRequested += (s, e) => { e.Handled = true; capture(e.Uri); };
                web.NavigationStarting += (s, e) =>
                {
                    if (!started && Live(state) && source == e.Uri)
                    {
                        started = true;
                        navigation = e.NavigationId;
                        return;
                    }
                    e.Cancel = true;
                    capture(e.Uri);
                    if (!state.Loaded.Task.IsCompleted) state.Loaded.TrySetResult(false);
                };
                web.SourceChanged += (s, e) =>
                {
                    if (!started || web.Source == source) return;
                    capture(web.Source);
                    state.Invalid = true;
                    state.Loaded.TrySetResult(false);
                };
                web.ContentLoading += (s, e) => { if (e.NavigationId == navigation) errorDocument = e.IsErrorPage; };
                web.DOMContentLoaded += (s, e) =>
                {
                    if (e.NavigationId == navigation && !errorDocument) state.Loaded.TrySetResult(Live(state) && web.Source == source);
                };
                web.NavigationCompleted += (s, e) =>
                {
                    if (e.NavigationId == navigation && authenticating && e.HttpStatusCode == 407)
                    {
                        started = authenticating = false;
                        return;
                    }
                    if (e.NavigationId == navigation && (!e.IsSuccess || e.HttpStatusCode >= 400))
                        state.Loaded.TrySetResult(false);
                };
                web.Navigate(source);
                if (await Task.WhenAny(state.Loaded.Task, Task.Delay(14500)) != state.Loaded.Task ||
                    !await state.Loaded.Task || !Live(state)) throw new InvalidOperationException(audio == null
                        ? "未能加载同济目录。" : "无法在独立窗口加载回放，请检查登录状态或改用顺序连播。");
                var tree = (Map)(await DevTools("Page.getFrameTree", new { }, web))["frameTree"];
                var frame = (Map)tree["frame"];
                if (!Live(state) || (string)frame["url"] != source) throw new OperationCanceledException();
                var world = await DevTools("Page.createIsolatedWorld",
                    new { frameId = frame["id"], worldName = audio == null ? "CourseDeskDirectory" : "CourseDeskAudio" }, web);
                if (!Live(state)) throw new OperationCanceledException();
                state.Context = Convert.ToInt32(world["executionContextId"]);
            }
            catch { CloseCatalogue(key); throw; }
        }

        private async Task<object> ReadCatalogue(string key, string code, bool pick, bool audio = false)
        {
            var state = audio ? RequireChannel(key) : catalogue;
            if (!Live(state) || state.Key != key || state.Context == 0 || state.Pick != null ||
                state.Site.Source != state.Source) throw new InvalidOperationException("同济目录已更新。");
            if (pick) state.Pick = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            try
            {
                var reply = await DevTools("Runtime.evaluate", new { expression = code, contextId = state.Context,
                    returnByValue = true, awaitPromise = true, userGesture = pick || audio }, state.Site);
                if (reply.ContainsKey("exceptionDetails")) throw new InvalidOperationException("未能核对同济回放。");
                var result = (Map)reply["result"];
                if (!pick)
                {
                    if (!Live(state)) throw new OperationCanceledException();
                    return result.TryGetValue("value", out var value) ? value : null;
                }
                var wait = state.Pick.Task;
                if (!(result["value"] is System.Collections.ICollection matches) || matches.Count != 1 ||
                    await Task.WhenAny(wait, Task.Delay(3300)) != wait || catalogue != state || await wait == null)
                {
                    CloseCatalogue(key); // discard late callbacks before looking up another card
                    return null;
                }
                return await wait;
            }
            finally { state.Pick = null; }
        }
    }
}
