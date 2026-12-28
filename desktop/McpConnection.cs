using System;
using System.Collections;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace CourseDesk
{
    // Used only by Settings in the trusted local WebView. The configuration
    // path and process launcher are never exposed as MCP tools.
    internal static class McpConnection
    {
        internal static readonly string Binary = typeof(DeskMcp).Assembly.Location;

        internal static async Task<object> Test(bool control)
        {
            var start = new ProcessStartInfo(Binary, control ? "--mcp-control" : "--mcp") {
                WorkingDirectory = Path.GetDirectoryName(Binary), UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8
            };
            var meta = new Map {
                ["io.modelcontextprotocol/protocolVersion"] = "2026-07-28",
                ["io.modelcontextprotocol/clientInfo"] = new { name = "course-desk-test", version = DeskMcp.Version },
                ["io.modelcontextprotocol/clientCapabilities"] = new { }
            };
            var frames = new object[] {
                new { jsonrpc = "2.0", id = 1, method = "server/discover", @params = new { _meta = meta } },
                new { jsonrpc = "2.0", id = 2, method = "tools/list", @params = new { _meta = meta } },
                new { jsonrpc = "2.0", id = 3, method = "tools/call", @params = new { _meta = meta, name = "mcp_status", arguments = new { } } }
            };
            var json = new JavaScriptSerializer();
            try
            {
                using (var child = Process.Start(start))
                {
                    try
                    {
                        var output = child.StandardOutput.ReadToEndAsync();
                        var input = Encoding.UTF8.GetBytes(String.Join("\n", frames.Select(json.Serialize)) + "\n");
                        await child.StandardInput.BaseStream.WriteAsync(input, 0, input.Length);
                        child.StandardInput.BaseStream.Close();
                        if (!await Task.Run(() => child.WaitForExit(10000)) || child.ExitCode != 0 ||
                            await Task.WhenAny(output, Task.Delay(1500)) != output) throw new InvalidDataException();
                        var lines = (await output).Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
                        if (lines.Length != frames.Length) throw new InvalidDataException();
                        Map Result(int id)
                        {
                            var response = json.Deserialize<Map>(lines[id - 1]);
                            var result = (Map)response["result"];
                            if (!id.Equals(response["id"]) || !Equals(result["resultType"], "complete") ||
                                id < 3 && (!(result["ttlMs"] is int ttl) || ttl < 0 || !Equals(result["cacheScope"], "private")))
                                throw new InvalidDataException();
                            return result;
                        }
                        var versions = ((IEnumerable)Result(1)["supportedVersions"]).Cast<string>();
                        var names = ((IEnumerable)Result(2)["tools"]).Cast<Map>().Select(tool => tool["name"]).ToArray();
                        var status = (Map)Result(3)["structuredContent"];
                        if (!versions.Contains("2026-07-28") || !names.Contains("mcp_status") ||
                            names.Contains("start_recording") != control || names.Contains("stop_recording") != control ||
                            !Equals(status["mode"], control ? "control" : "read_only") ||
                            !Equals(status["version"], DeskMcp.Version) || !Equals(status["toolCount"], names.Length))
                            throw new InvalidDataException();
                        return new { version = DeskMcp.Version, toolCount = names.Length, control };
                    }
                    finally
                    {
                        if (!child.HasExited) try { child.Kill(); } catch (InvalidOperationException) { }
                    }
                }
            }
            catch (Exception)
            {
                throw new InvalidOperationException("MCP 服务自检未通过。请确认已完整解压新版，且允许此目录的程序运行。");
            }
        }
    }
}
