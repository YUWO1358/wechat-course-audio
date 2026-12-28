using System;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;

namespace CourseDesk
{
    // A read-only snapshot. Never change WinINet, DNS, adapters, or VPN settings.
    // Apply a domain exception only when the rest of the local proxy configuration
    // can be reproduced without guessing. All other configurations use WebView2 defaults.
    internal sealed class CampusNetwork
    {
        private const string Home = "https://look.tongji.edu.cn/";
        private string otherHosts = "return 'DIRECT';";
        internal bool Supported { get; private set; } = true;
        internal bool Available { get; private set; }
        internal string Hint { get; private set; } = "未检测到本机代理，自动模式使用系统网络。";

        // Use a fixed destination and a private, per-instance endpoint. No
        // credentials or user-controlled script are part of the PAC or command line.
        internal string ArgumentsFor(string endpoint)
        {
            if (!Supported || !Regex.IsMatch(endpoint, @"\A127\.0\.0\.1:[0-9]{1,5}\z")) return "";
            string script = "function FindProxyForURL(url,host){if(host==='" + CampusLink.Host +
                "')return 'PROXY " + endpoint + "';" + otherHosts + "}";
            return "--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,"
                + Convert.ToBase64String(System.Text.Encoding.ASCII.GetBytes(script));
        }

        internal static CampusNetwork Read()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings", false))
                {
                    if (key == null) return new CampusNetwork();
                    return Build(Equals(key.GetValue("ProxyEnable"), 1), key.GetValue("ProxyServer") as string,
                        key.GetValue("ProxyOverride") as string, key.GetValue("AutoConfigURL") as string);
                }
            }
            catch (Exception) { return SystemOnly(); }
        }

        private static CampusNetwork SystemOnly() => new CampusNetwork { Supported = false, Hint = "当前代理配置由系统管理，沿用系统网络。" };

        internal static CampusNetwork Build(bool enabled, string server, string exceptions, string pac)
        {
            if (!String.IsNullOrWhiteSpace(pac)) return SystemOnly();
            if (!enabled) return new CampusNetwork();
            if (String.IsNullOrWhiteSpace(server) || server.Length > 64 || exceptions?.Length > 2048)
                return SystemOnly();
            // Never forward credentials or arbitrary registry text to the browser command line.
            var local = Regex.Match(server.Trim(), @"\A(?:http://)?(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\z",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            if (!local.Success || !Int32.TryParse(local.Groups[2].Value, out var port) || port < 1 || port > 65535)
                return SystemOnly();
            var skip = (exceptions ?? "").Split(';').Select(s => s.Trim()).Where(s => s.Length != 0).ToArray();
            if (skip.Any(s => !Regex.IsMatch(s, @"\A(?:<local>|[a-zA-Z0-9*._-]+)\z"))) return SystemOnly();
            string bypass = String.Concat(skip.Select(s => s == "<local>" ? "if(isPlainHostName(host))return 'DIRECT';"
                : "if(shExpMatch(host,'" + s.ToLowerInvariant() + "'))return 'DIRECT';"));
            return new CampusNetwork {
                Available = true,
                otherHosts = bypass + "return 'PROXY " + local.Groups[1].Value + ":" + port + "';",
                Hint = "同济看课可单独走普通网卡。"
            };
        }

        internal static bool TransportError(CoreWebView2WebErrorStatus error, int http)
        {
            if (http >= 400) return false;
            switch (error)
            {
                case CoreWebView2WebErrorStatus.CannotConnect:
                case CoreWebView2WebErrorStatus.ServerUnreachable:
                case CoreWebView2WebErrorStatus.Disconnected:
                case CoreWebView2WebErrorStatus.ConnectionAborted:
                case CoreWebView2WebErrorStatus.ConnectionReset:
                case CoreWebView2WebErrorStatus.HostNameNotResolved:
                case CoreWebView2WebErrorStatus.Timeout: return true;
                default: return false;
            }
        }

        // Explicit user check only. No WebView cookies, course links or sign-in redirects.
        private static string Check(string label, IWebProxy route)
        {
            var timer = Stopwatch.StartNew();
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(Home);
                request.Method = "GET";
                request.AllowAutoRedirect = false;
                request.UseDefaultCredentials = false;
                request.Proxy = route;
                request.Timeout = 9500;
                request.ReadWriteTimeout = 9500;
                request.KeepAlive = false;
                request.CachePolicy = new System.Net.Cache.RequestCachePolicy(System.Net.Cache.RequestCacheLevel.BypassCache);
                using (var response = (HttpWebResponse)request.GetResponse())
                {
                    var code = (int)response.StatusCode;
                    return label + (code == 200 ? "可达" : code >= 300 && code < 400 ? "需跳转" : " HTTP " + code)
                        + " " + timer.Elapsed.TotalSeconds.ToString("0.0") + " 秒";
                }
            }
            catch (WebException e)
            {
                using (var response = e.Response as HttpWebResponse)
                {
                    if (response != null) return label + " HTTP " + (int)response.StatusCode;
                    if (e.Status == WebExceptionStatus.Timeout) return label + "超时";
                    if (e.Status == WebExceptionStatus.TrustFailure || e.Status == WebExceptionStatus.SecureChannelFailure)
                        return label + "未通过安全验证";
                    return label + "未连通";
                }
            }
            catch (Exception) { return label + "检测失败"; }
        }

        internal async Task<string> CheckAsync(string mode, CampusLink link)
        {
            if (link == null || mode == "system") return await Task.Run(() => Check("系统连接", WebRequest.GetSystemWebProxy()));
            var campus = Task.Run(() => Check(link.Name + " 直连", link.ProbeProxy()));
            if (mode == "campus") return await campus;
            var system = Task.Run(() => Check("系统连接", WebRequest.GetSystemWebProxy()));
            return String.Join(" · ", await Task.WhenAll(system, campus));
        }
    }
}
