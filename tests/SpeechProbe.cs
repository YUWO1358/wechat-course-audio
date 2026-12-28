// Compile with the .NET Framework 4.8 csc and System.Web.Extensions.
// Run in a disposable directory, with paths to CourseDesk.exe, the offline
// model ZIP and a known 16 kHz mono PCM speech sample (> 30 seconds).
using System;
using System.IO;
using System.Text;
using System.Reflection;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string,object>;

internal static class SpeechProbe
{
    private const BindingFlags Access = BindingFlags.Instance | BindingFlags.Public | BindingFlags.Static | BindingFlags.NonPublic;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static Type Vault, Service;

    static object Call(object obj, string method, params object[] args)
    {
        var type = obj as Type ?? obj.GetType();
        return type.GetMethod(method, Access).Invoke(obj is Type ? null : obj, args);
    }
    static void Require(bool condition, string name)
    {
        if (!condition) throw new Exception("FAIL " + name);
        Console.WriteLine("PASS " + name);
    }
    static void Job(object obj, string kind, Map data, string file)
    {
        ((Task<object>)Call(obj, "Begin", kind, data, file)).GetAwaiter().GetResult();
    }
    static string Id(string path) { return (string)Call(Vault, "ExportId", path); }
    static Map Inspect(object vault, Map input)
    {
        var clips = new List<Map>();
        Call(vault, "StudyInventory", input, clips);
        return clips.Single();
    }
    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        var app = Assembly.LoadFrom(args[0]);
        Vault = app.GetType("CourseDesk.NoteVault");
        Service = app.GetType("CourseDesk.SpeechService");
        var root = Path.GetFullPath("isolated-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var vault = Activator.CreateInstance(Vault, Access, null, new object[] { root, true }, null);
        string folder = "课堂样例", name = "温控测试.wav", lesson = new string('b', 32);
        string home = Path.Combine(root, "notes",folder);
        string target = Path.Combine(home,"音频",name);
        Directory.CreateDirectory(Path.GetDirectoryName(target));
        File.Copy(args[2],target);
        var original = File.ReadAllBytes(target);
        double seconds = (original.Length - 44) / 32000.0;
        string id = Id(target);
        var range = new Map { {"from",0.0}, {"to",seconds}, {"duration",seconds}, {"lessonId",lesson} };
        Call(vault,"ArchiveWave",folder+"/音频/"+name,id,range);
        var input = new Map {
            {"lessons",new [] { new Map { {"lessonId",lesson}, {"stem","温控"}, {"legacy",false} } }},
            {"folder",folder},{"audioId",id},{"missingOnly",true},{"details",true},{"terms","传感器,闭环,反馈"}
        };
        Map clip = Inspect(vault,input);
        Require(true.Equals(clip["valid"]) && false.Equals(clip["hasWechat"]),"receipt");
        object service=null;
        bool interrupt = true, interrupted = false;
        bool parallel = args.Length > 3 && args[3] == "--parallel";
        input["parallel"] = parallel;
        int maxWorkers = 0;
        double cursor=0, next=0;
        Action<object> changed = value => {
            var msg = Json.Deserialize<Map>(Json.Serialize(value));
            if ((string)msg["type"] != "localProgress") return;
            maxWorkers = Math.Max(maxWorkers, Convert.ToInt32(msg["workers"]));
            double now=Convert.ToDouble(msg["seconds"]);
            if (interrupt) { cursor=now; interrupt=false; Call(service,"Stop"); }
            else if(next==0) next=now;
        };
        Func<object> create = () => Activator.CreateInstance(Service,Access,null,new object[]{vault,root,changed},null);
        using (var first=(IDisposable)(service=create()))
        {
            var wrongZip = Path.Combine(root, "wrong.zip");
            using (var z = System.IO.Compression.ZipFile.Open(wrongZip,System.IO.Compression.ZipArchiveMode.Create))
                z.CreateEntry("../outside");
            bool refused=false;
            try { Job(service,"install",null,wrongZip); } catch(InvalidDataException) { refused=true; }
            Require(refused && !File.Exists(Path.Combine(root,"outside")), "bad archive refused");
            Job(service,"install",null,Path.GetFullPath(args[1]));
            Job(service,"verify",null,null);
            Require(Json.Serialize(Call(service,"Status")).Contains("\"installed\":true"),"installed and verified");
            try { Job(service,"transcribe",input,null); } catch(InvalidOperationException) { interrupted=true; }
            Require(interrupted && cursor>0 && cursor<seconds,"pause after segment");
        }
        var partial=Inspect(vault,input);
        Require(false.Equals(partial["hasLocal"]) && Convert.ToDouble(partial["localSeconds"])==cursor,"partial not counted complete");
        using (var second=(IDisposable)(service=create()))
        {
            Job(service,"transcribe",input,null);
            Require(next>cursor,"resumed after checkpoint");
            Require(maxWorkers == (parallel ? 2 : 1),"worker count " + maxWorkers);
            var done=Inspect(vault,input);
            var text=(string)done["transcript"];
            Require(true.Equals(done["hasTranscript"]) && true.Equals(done["hasLocal"]) && false.Equals(done["hasWechat"]) && text.Contains("闭环"),"merged transcript with source");
            var originalLines = (Array)done["localLines"];
            Job(service,"transcribe",input,null);
            Require((string)Inspect(vault,input)["localText"]==text && originalLines.Length>=2,"idempotent batch");
            input["offset"]=.5;input["seconds"]=1.25;
            var preview=Convert.FromBase64String((string)Call(vault,"Listen",input));
            Require(preview.Length==40044 && preview.Skip(44).SequenceEqual(original.Skip(16044).Take(40000)), "seek original PCM");
            Directory.CreateDirectory(Path.Combine(home,"微信草稿"));
            string draft=Path.Combine(home,"微信草稿","微信.md");
            File.WriteAllText(draft,"<!-- CourseDesk "+lesson+" "+id+" summary text -->\n### 摘要\n摘要不作原文\n\n### 转写原文\n微信已核对的另一份原文\n<!-- /CourseDesk -->",Encoding.UTF8);
            var pair=Inspect(vault,input);
            Require((string)pair["transcript"]=="微信已核对的另一份原文" && (string)pair["localText"]==text,"WeChat preserved, both available");
            Require(original.SequenceEqual(File.ReadAllBytes(target)),"WAV unmodified");
            Console.WriteLine("ROOT " + root);
            Console.WriteLine("LINES " + Json.Serialize(originalLines));
            File.SetLastWriteTimeUtc(target,File.GetLastWriteTimeUtc(target).AddSeconds(30));
            bool stale=false;
            try { Job(service,"transcribe",input,null); } catch(InvalidOperationException) { stale=true; }
            Require(stale && !true.Equals(Inspect(vault,input)["valid"]),"changed audio rejected");
        }
        return 0;
    }
}
