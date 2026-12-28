using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace CourseDesk
{
    // The only permitted destination is the HTTPS origin of the course player.
    // WebView2 keeps end-to-end TLS, cookies, permissions and certificate checks.
    // Only the sockets opened below have a preferred physical interface.
    internal sealed class CampusLink : IDisposable
    {
        internal const string Host = "look.tongji.edu.cn";
        private readonly int index;
        private readonly IPAddress source;
        private readonly string password = Guid.NewGuid().ToString("N");
        private readonly string realm = "CourseDesk-" + Guid.NewGuid().ToString("N");
        private readonly TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource shutdown = new CancellationTokenSource();
        private readonly SemaphoreSlim slots = new SemaphoreSlim(32);
        private readonly object dnsLock = new object();
        private Task<IPAddress[]> answers;
        private DateTime expires;
        internal string Endpoint { get; private set; }
        internal string Name { get; private set; }
        internal int Connections => Volatile.Read(ref connections);
        private int connections;

        private CampusLink(int id, IPAddress address, string name)
        {
            index = id;
            source = address;
            Name = name;
            listener.ExclusiveAddressUse = true;
            listener.Start(32);
            Endpoint = "127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port;
            _ = AcceptAsync();
        }

        internal static CampusLink Open(CampusLink existing)
        {
            // A tunnel can be marked 'Up' even while its client is disconnected.
            // Use a real default gateway and a unicast IPv4 address on Wi-Fi/Ethernet.
            var devices = NetworkInterface.GetAllNetworkInterfaces().Where(n =>
                n.OperationalStatus == OperationalStatus.Up && n.Supports(NetworkInterfaceComponent.IPv4)
                && (n.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 ||
                    n.NetworkInterfaceType == NetworkInterfaceType.Ethernet))
                .OrderByDescending(n => n.NetworkInterfaceType == NetworkInterfaceType.Wireless80211);
            foreach (var device in devices)
            {
                if (System.Text.RegularExpressions.Regex.IsMatch(device.Description,
                    @"VPN|Virtual|Tunnel|TAP-Windows|Hyper-V|WireGuard|Loopback|VMware|VirtualBox",
                    System.Text.RegularExpressions.RegexOptions.IgnoreCase)) continue;
                try
                {
                    var info = device.GetIPProperties();
                    if (!info.GatewayAddresses.Any(g => Usable(g.Address))
                        || !info.DnsAddresses.Any(Usable)) continue;
                    var address = info.UnicastAddresses.Select(u => u.Address).FirstOrDefault(Usable);
                    if (address == null) continue;
                    int id = info.GetIPv4Properties().Index;
                    if (id <= 0) continue;
                    if (existing != null && existing.index == id && address.Equals(existing.source)) return existing;
                    return new CampusLink(id, address,
                        device.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 ? "Wi-Fi" : "有线网络");
                }
                catch (NetworkInformationException) { }
            }
            return null;
        }

        internal static bool Usable(IPAddress address)
        {
            if (address.AddressFamily != AddressFamily.InterNetwork) return false;
            byte[] octet = address.GetAddressBytes();
            return octet[0] != 0 && octet[0] != 127 && octet[0] < 224
                && !(octet[0] == 169 && octet[1] == 254)
                && !(octet[0] == 198 && (octet[1] == 18 || octet[1] == 19));
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Query
        {
            internal uint Version;
            internal string DnsName;
            internal ushort Type;
            internal ulong Options;
            internal IntPtr Servers;
            internal uint InterfaceIndex;
            internal IntPtr Callback, Context;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Answer
        {
            internal uint Version, Status;
            internal ulong Options;
            internal IntPtr Records, Reserved;
        }

        [DllImport("dnsapi.dll")]
        private static extern uint DnsQueryEx(ref Query request, ref Answer result, IntPtr cancellation);
        [DllImport("dnsapi.dll")]
        private static extern void DnsFree(IntPtr records, int type);

        private IPAddress[] Resolve()
        {
            const ulong skipCache = 8, noNetBios = 128, fullyQualified = 4096;
            var query = new Query { Version = 1, DnsName = Host, Type = 1, InterfaceIndex = (uint)index,
                Options = skipCache | noNetBios | fullyQualified };
            var answer = new Answer { Version = 1 };
            var addresses = new List<IPAddress>();
            try
            {
                if (DnsQueryEx(ref query, ref answer, IntPtr.Zero) != 0) return addresses.ToArray();
                for (var row = answer.Records; row != IntPtr.Zero; row = Marshal.ReadIntPtr(row))
                {
                    // DNS_RECORD contains two pointers, type/length, flags, TTL and reserved.
                    if (Marshal.ReadInt16(row, 2 * IntPtr.Size) != 1 || Marshal.ReadInt16(row, 2 * IntPtr.Size + 2) != 4)
                        continue;
                    var bytes = new byte[4];
                    Marshal.Copy(IntPtr.Add(row, 2 * IntPtr.Size + 16), bytes, 0, 4);
                    var ip = new IPAddress(bytes);
                    if (Usable(ip) && !addresses.Contains(ip)) addresses.Add(ip);
                }
            }
            finally { if (answer.Records != IntPtr.Zero) DnsFree(answer.Records, 1); }
            return addresses.ToArray();
        }

        private Task<IPAddress[]> ResolveAsync()
        {
            lock (dnsLock)
            {
                if (answers == null || answers.IsCompleted && (answers.IsFaulted || answers.Result.Length == 0 || DateTime.UtcNow >= expires))
                {
                    answers = Task.Run(Resolve);
                    expires = DateTime.UtcNow.AddSeconds(30);
                }
                return answers;
            }
        }

        internal void Attach(CoreWebView2 web, Action authenticated = null)
        {
            web.BasicAuthenticationRequested += (s, e) =>
            {
                // Never answer a challenge from a website or a different proxy.
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) || uri.Scheme != "http"
                    || uri.Authority != Endpoint || !e.Challenge.Contains(realm)) return;
                e.Response.UserName = "desk";
                e.Response.Password = password;
                authenticated?.Invoke();
            };
        }

        internal IWebProxy ProbeProxy() => new WebProxy("http://" + Endpoint)
            { Credentials = new NetworkCredential("desk", password) };

        private async Task AcceptAsync()
        {
            while (!shutdown.IsCancellationRequested)
            {
                try
                {
                    var client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                    if (!slots.Wait(0)) { client.Close(); continue; }
                    _ = ServeAsync(client);
                }
                catch (ObjectDisposedException) { return; }
                catch (SocketException) { if (!shutdown.IsCancellationRequested) await Task.Delay(250).ConfigureAwait(false); }
            }
        }

        private static async Task<string> ReadHeader(NetworkStream input)
        {
            var bytes = new byte[8192];
            int used = 0;
            while (used < bytes.Length)
            {
                int count = await input.ReadAsync(bytes, used, bytes.Length - used).ConfigureAwait(false);
                if (count == 0) break;
                used += count;
                if (used >= 4 && bytes[used - 4] == 13 && bytes[used - 3] == 10 && bytes[used - 2] == 13 && bytes[used - 1] == 10)
                    return Encoding.ASCII.GetString(bytes, 0, used);
            }
            return null;
        }

        private static Task Reply(NetworkStream stream, string response)
        {
            var bytes = Encoding.ASCII.GetBytes("HTTP/1.1 " + response + "\r\n\r\n");
            return stream.WriteAsync(bytes, 0, bytes.Length);
        }

        internal static bool IsTunnel(string first) => first == "CONNECT " + Host + ":443 HTTP/1.1";

        private async Task ServeAsync(TcpClient client)
        {
            try
            {
                using (client)
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token))
                using (timeout.Token.Register(client.Close))
                {
                    timeout.CancelAfter(13000);
                    var stream = client.GetStream();
                    var header = await ReadHeader(stream).ConfigureAwait(false);
                    if (header == null) return;
                    var lines = header.Split(new[] { "\r\n" }, StringSplitOptions.None);
                    if (!IsTunnel(lines[0])) { await Reply(stream, "403 Forbidden\r\nContent-Length: 0").ConfigureAwait(false); return; }
                    string auth = Convert.ToBase64String(Encoding.ASCII.GetBytes("desk:" + password));
                    if (!lines.Any(line => line.StartsWith("Proxy-Authorization: Basic ", StringComparison.OrdinalIgnoreCase)
                        && line.Substring("Proxy-Authorization: Basic ".Length) == auth))
                    {
                        await Reply(stream, "407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"" + realm
                            + "\"\r\nContent-Length: 0\r\nConnection: close").ConfigureAwait(false);
                        return;
                    }
                    var ips = await ResolveAsync().ConfigureAwait(false);
                    foreach (var ip in ips.Take(2))
                    {
                        timeout.Token.ThrowIfCancellationRequested();
                        using (var remote = new TcpClient(AddressFamily.InterNetwork))
                        using (timeout.Token.Register(remote.Close))
                        {
                            try
                            {
                                const SocketOptionName unicastInterface = (SocketOptionName)31;
                                remote.Client.SetSocketOption(SocketOptionLevel.IP, unicastInterface, IPAddress.HostToNetworkOrder(index));
                                remote.Client.Bind(new IPEndPoint(source, 0));
                                var connect = remote.ConnectAsync(ip, 443);
                                if (await Task.WhenAny(connect, Task.Delay(5500, timeout.Token)).ConfigureAwait(false) != connect) continue;
                                await connect.ConfigureAwait(false);
                            }
                            catch (SocketException) { continue; }
                            timeout.CancelAfter(Timeout.Infinite);
                            Interlocked.Increment(ref connections);
                            await Reply(stream, "200 Connection Established").ConfigureAwait(false);
                            // Relay opaque bytes. The browser negotiates TLS directly with the school.
                            var server = remote.GetStream();
                            await Task.WhenAny(stream.CopyToAsync(server), server.CopyToAsync(stream)).ConfigureAwait(false);
                            return;
                        }
                    }
                    await Reply(stream, "502 Bad Gateway\r\nContent-Length: 0").ConfigureAwait(false);
                }
            }
            catch (Exception ex) when (ex is IOException || ex is SocketException || ex is ObjectDisposedException
                || ex is OperationCanceledException || ex is InvalidOperationException) { }
            finally { slots.Release(); }
        }

        public void Dispose()
        {
            if (shutdown.IsCancellationRequested) return;
            shutdown.Cancel();
            listener.Stop();
        }
    }
}
