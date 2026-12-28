using System;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Controls;
using Microsoft.Web.WebView2.Core;

namespace CourseDesk
{
    internal sealed partial class Desk
    {
        // A ticket identifies the user's latest command. A NavigationId identifies
        // one document within it, including server redirects. They are independent.
        private sealed class Visit
        {
            public int Ticket;
            public ulong? Id;
            public string Target, AutomaticProxy;
            public bool Ready, ErrorDocument, CanSwitch, Authenticating;
        }

        private Visit visit;
        private int ticket;
        private bool browserFaulted;
        private Task rebuilding;
        private string browserArguments = "";
        private TaskCompletionSource<bool> browserExited;
        private string lastSystemSuccess;
        private CampusLink campusLink;

        private async Task InitializeBrowser(string arguments = "")
        {
            var options = new CoreWebView2EnvironmentOptions { AdditionalBrowserArguments = arguments };
            var remote = await CoreWebView2Environment.CreateAsync(null, Path.Combine(root, "Browser"), options);
            if (closing) return;
            var exited = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            remote.BrowserProcessExited += (s, e) => exited.TrySetResult(true);
            browserExited = exited;
            browserArguments = arguments;
            await browser.EnsureCoreWebView2Async(remote);
            if (closing) return;
            var site = Site;
            if (arguments.Length > 0)
                campusLink?.Attach(site, () => { if (site == Site && visit != null) visit.Authenticating = true; });
            site.Settings.IsWebMessageEnabled = false;
            site.Settings.AreHostObjectsAllowed = false;
            site.Settings.AreDevToolsEnabled = false;
            site.Settings.AreDefaultContextMenusEnabled = false;
            site.Settings.IsStatusBarEnabled = false;
            site.Settings.IsBuiltInErrorPageEnabled = false;
            site.IsMuted = true;
            site.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
            site.DownloadStarting += (s, e) => e.Cancel = true;
            site.LaunchingExternalUriScheme += (s, e) => e.Cancel = true;
            site.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                var url = e.Uri;
                var source = visit;
                if (source == null || routed || !Allowed(url, false)) return;
                Dispatcher.BeginInvoke(new Action(() =>
                {
                    if (source != visit || closing || routed || browserFaulted) return;
                    try { site.Navigate(url); }
                    catch (Exception) { PageFailed("无法打开新窗口，请重新打开课程链接。"); }
                }));
            };
            site.NavigationStarting += OnStarting;
            site.ContentLoading += (s, e) =>
            {
                if (site != Site || visit?.Id != e.NavigationId) return;
                visit.ErrorDocument = e.IsErrorPage;
                if (!e.IsErrorPage && !visit.Ready && IsSchool(visit.Target))
                    Send(new { type = "browser", ticket = visit.Ticket, state = "document" });
            };
            site.DOMContentLoaded += (s, e) =>
            {
                if (site == Site && visit?.Id == e.NavigationId && !visit.ErrorDocument) PageReady();
            };
            site.SourceChanged += (s, e) =>
            {
                if (closing || site != Site || visit == null || e.IsNewDocument) return;
                // Same-document history (hashes, pushState) may not raise NavigationStarting.
                if (visit.Ready) PublishPage();
                else if (!visit.Id.HasValue && SameUrl(visit.Target, site.Source)) PageReady();
            };
            site.DocumentTitleChanged += (s, e) => { if (site == Site) PublishPage(); };
            site.HistoryChanged += (s, e) => { if (site == Site) PublishPage(); };
            site.NavigationCompleted += (s, e) =>
            {
                if (closing || site != Site || visit?.Id != e.NavigationId) return;
                if (e.HttpStatusCode == 407 && visit.Authenticating && !visit.Ready)
                {
                    // WebView2 reports the intermediate local proxy challenge as
                    // a completed navigation, then issues the authenticated GET.
                    visit.Authenticating = false;
                    visit.Id = null;
                    return;
                }
                if (visit.Ready && ((e.IsSuccess && e.HttpStatusCode < 400) || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled
                    || e.WebErrorStatus == CoreWebView2WebErrorStatus.ConnectionAborted)) return;
                if (!e.IsSuccess || visit.ErrorDocument || e.HttpStatusCode >= 400)
                    PageFailed(PageError(e.WebErrorStatus, e.HttpStatusCode),
                        CampusNetwork.TransportError(e.WebErrorStatus, e.HttpStatusCode));
                else PageReady();
            };
            site.ProcessFailed += (s, e) =>
            {
                if (closing || site != Site || browserFaulted) return;
                if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited
                    && e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessUnresponsive
                    && e.ProcessFailedKind != CoreWebView2ProcessFailedKind.BrowserProcessExited) return;
                BrowserUnavailable();
            };
            if (test) SetupTest();
            browserFaulted = false;
        }

        private void BrowserUnavailable()
        {
            if (closing || browserFaulted) return;
            browserFaulted = true;
            const string reason = "网页没有响应。请重试或切换平台，程序会重新启动内置浏览器。";
            PageFailed(reason);
            // Give a functioning workbench a bounded opportunity to finish
            // the owned segment. A disconnected UI must still release devices.
            if (routed && capturing)
            {
                Silence();
                _ = GuardInterruptedCapture(lease, capturedGeneration, reason);
            }
            else if (routed && !finishing) Interrupt(reason);
        }

        private async Task GuardInterruptedCapture(long owner, int document, string reason)
        {
            await Task.Delay(24000);
            if (!closing && lease == owner && document == capturedGeneration && routed && capturing && browserFaulted)
                Interrupt(reason);
        }

        private async Task RebuildBrowser(string arguments)
        {
            browserFaulted = true;
            var grid = (Grid)Content;
            var previous = browser;
            var exited = browserExited;
            browser = NewBrowser();
            grid.Children.Remove(previous);
            previous.Dispose();
            grid.Children.Add(browser);
            // Wait for the previous browser to release the shared profile.
            if (arguments != browserArguments && exited != null)
                await Task.WhenAny(exited.Task, Task.Delay(4000));
            if (!closing) await InitializeBrowser(arguments);
        }

        private void InvalidateDocument()
        {
            CloseCatalogue();
            ++generation;
            context = 0;
        }

        private void CancelLoad(int? next = null)
        {
            if (next.HasValue)
            {
                if (next.Value < ticket) return;
                ticket = next.Value;
            }
            else if (visit == null || visit.Ready) return;
            // Invalidate *before* Stop, which can synchronously finish the old navigation.
            var old = visit;
            visit = null;
            InvalidateDocument();
            if (old == null || old.Ready || browserFaulted) return;
            try { Site.Stop(); }
            catch (Exception) { browserFaulted = true; }
        }

        private static bool IsSchool(string url) => Allowed(url, true) && new Uri(url).IdnHost == "look.tongji.edu.cn";

        private string PrepareCampus(CampusNetwork network, string mode)
        {
            if (mode == "system" || mode != "campus" && !network.Available) return "";
            if (!network.Supported) throw new InvalidOperationException("系统正在管理代理配置，请使用跟随系统。");
            if (test) return network.ArgumentsFor("127.0.0.1:2");
            CampusLink next = null;
            try { next = CampusLink.Open(campusLink); }
            catch (System.Net.Sockets.SocketException) { }
            catch (System.Net.NetworkInformation.NetworkInformationException) { }
            if (next == null)
            {
                if (mode == "campus") throw new InvalidOperationException("没有找到可用的 Wi-Fi 或有线网卡，请检查连接。");
                return "";
            }
            if (next != campusLink)
            {
                campusLink?.Dispose();
                campusLink = next;
            }
            return network.ArgumentsFor(next.Endpoint);
        }

        private async Task OpenPage(int request, string url, string action, string mode = "system", string retry = "")
        {
            if (request <= ticket) return;
            if (capturing || (routed && action != "open")) throw new InvalidOperationException("请先结束当前任务。");
            if (action == "open" && !Allowed(url, false)) throw new InvalidOperationException("请使用 HTTPS 课程网址。");
            CancelLoad(request);
            bool school = action == "open" && IsSchool(url);
            var plan = school ? PrepareCampus(CurrentNetwork(), mode) : "";
            bool canSwitch = school && mode == "auto" && String.IsNullOrEmpty(retry) && plan.Length > 0
                && CatalogueUrl(url) == url;
            if (school && lastSystemSuccess != plan) lastSystemSuccess = null;
            bool bypass = school && plan.Length > 0 && (mode == "campus" ||
                mode == "auto" && (retry == "campus" || String.IsNullOrEmpty(retry) && lastSystemSuccess == null));
            string arguments = action != "open" ? browserArguments : bypass ? plan : "";
            // At most one rebuild at a time. Even a superseded command must
            // release its WebView before a new one can reuse the same profile.
            if (rebuilding != null && !rebuilding.IsCompleted)
            {
                try { await rebuilding; } catch (Exception) { browserFaulted = true; }
                if (closing || request != ticket) return;
            }
            if (browserFaulted || arguments != browserArguments)
            {
                // A rapid switch across platforms can queue several conflicting
                // proxy choices. Coalesce them before releasing a working view.
                await Task.Delay(80);
                if (closing || request != ticket) return;
                rebuilding = RebuildBrowser(arguments);
                try { await rebuilding; }
                catch (Exception) { throw new InvalidOperationException("内置浏览器无法启动，请重启桌面程序。"); }
                if (closing || request != ticket) return;
            }
            visit = new Visit { Target = url, Ticket = request, CanSwitch = canSwitch,
                AutomaticProxy = school && mode == "auto" && plan.Length > 0 ? plan : null };
            try
            {
                // The bridge acknowledges the command immediately; loading finishes by event.
                switch (action)
                {
                    case "open": Site.Navigate(url); break;
                    case "back": if (!Site.CanGoBack) throw new InvalidOperationException(); Site.GoBack(); break;
                    case "forward": if (!Site.CanGoForward) throw new InvalidOperationException(); Site.GoForward(); break;
                    case "reload": Site.Reload(); break;
                    default: throw new InvalidOperationException();
                }
            }
            catch (Exception) { PageFailed("无法打开此页，请重新输入课程链接。"); }
        }

        private static bool SameUrl(string expected, string actual)
        {
            if (String.IsNullOrEmpty(expected)) return true;
            return Uri.TryCreate(expected, UriKind.Absolute, out var a) && Uri.TryCreate(actual, UriKind.Absolute, out var b)
                && Uri.Compare(a, b, UriComponents.AbsoluteUri, UriFormat.SafeUnescaped, StringComparison.Ordinal) == 0;
        }

        private void OnStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (closing || sender != Site || browserFaulted || visit == null || capturing ||
                (visit.Ready && !Allowed(e.Uri, false)))
            {
                e.Cancel = true;
                return;
            }
            if (visit.Id != e.NavigationId)
            {
                // Queued starts and redirects from a superseded Navigate must not
                // claim the replacement command, even if Stop arrived before its first event.
                if (e.IsRedirected || (!visit.Id.HasValue && !SameUrl(visit.Target, e.Uri)))
                {
                    e.Cancel = true;
                    return;
                }
                bool first = !visit.Id.HasValue;
                visit = new Visit { Ticket = ticket, Id = e.NavigationId, Target = e.Uri,
                    CanSwitch = first && visit.CanSwitch, AutomaticProxy = first ? visit.AutomaticProxy : null };
            }
            if (!Allowed(e.Uri, false))
            {
                e.Cancel = true;
                if (!visit.Ready) PageFailed("此链接无法在内置浏览器中打开，请使用 HTTPS 播放页。");
                return;
            }
            visit.Target = e.Uri;
            if (e.IsRedirected) { visit.CanSwitch = false; visit.AutomaticProxy = null; }
            InvalidateDocument();
            Send(new { type = "browser", ticket = visit.Ticket, state = "loading", url = e.Uri,
                route = browserArguments.Length == 0 ? "system" : "campus", canSwitch = visit.CanSwitch });
        }

        private void PageReady()
        {
            if (closing || visit == null || visit.Ready || browserFaulted || !Allowed(Site.Source, false)) return;
            if (visit.AutomaticProxy != null && IsSchool(Site.Source))
                lastSystemSuccess = browserArguments.Length == 0 ? visit.AutomaticProxy : null;
            visit.Ready = true;
            PublishPage();
        }

        private void PublishPage()
        {
            if (closing || visit == null || !visit.Ready || browserFaulted || !Allowed(Site.Source, false)) return;
            Send(new { type = "browser", ticket = visit.Ticket, state = "ready", url = Site.Source,
                title = Site.DocumentTitle, back = Site.CanGoBack, forward = Site.CanGoForward });
        }

        private void PageFailed(string reason, bool transport = false)
        {
            if (closing || visit == null) return;
            var failed = visit;
            visit = null;
            InvalidateDocument();
            Send(new { type = "browser", ticket = failed.Ticket, state = "error", error = reason,
                transport = transport && failed.CanSwitch && !failed.Ready });
        }

        private static string PageError(CoreWebView2WebErrorStatus error, int http)
        {
            if (http == 401 || http == 403) return "网站拒绝访问。请从平台首页登录，并确认账号有权限查看这节课。";
            if (http == 404) return "找不到这个页面，请检查链接或从平台首页重新查找。";
            if (http == 429) return "网站暂时限制了访问次数，请稍后重试。";
            if (http >= 500) return "网站暂时无法提供服务（HTTP " + http + "），请稍后重试。";
            switch (error)
            {
                case CoreWebView2WebErrorStatus.Disconnected: return "网络已断开，连接网络后可重新加载。";
                case CoreWebView2WebErrorStatus.Timeout: return "网站响应超时，请检查网络或换个平台。";
                case CoreWebView2WebErrorStatus.HostNameNotResolved: return "找不到网站地址，请检查网址和网络连接。";
                case CoreWebView2WebErrorStatus.ValidProxyAuthenticationRequired: return "网络代理要求登录，请先检查系统代理设置。";
                case CoreWebView2WebErrorStatus.CertificateCommonNameIsIncorrect:
                case CoreWebView2WebErrorStatus.CertificateExpired:
                case CoreWebView2WebErrorStatus.CertificateIsInvalid:
                case CoreWebView2WebErrorStatus.CertificateRevoked:
                case CoreWebView2WebErrorStatus.ClientCertificateContainsErrors:
                    return "无法验证网站证书。请核对网址和电脑时间，确认安全后再试。";
                case CoreWebView2WebErrorStatus.RedirectFailed: return "网站跳转失败，请从平台首页重新登录。";
                default: return "无法连接到这个网站，请检查网络后重试。";
            }
        }
    }
}
