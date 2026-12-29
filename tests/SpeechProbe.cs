// Compile with the .NET Framework 4.8 csc and System.Web.Extensions.
// Run in a disposable directory, with paths to CourseDesk.exe, the offline
// model ZIP and a known 16 kHz mono PCM speech sample (> 30 seconds).
using System;
using System.IO;
using System.Text;
using System.Reflection;
using System.IO.Compression;
using System.Threading;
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
        if (!condition) {
            Console.WriteLine("FAIL " + name);
            throw new Exception("FAIL " + name);
        }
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
    static void Downloads(Type model, string root)
    {
        var path = Path.Combine(root, "network.part");
        using (var file = new FileStream(path,FileMode.CreateNew,FileAccess.ReadWrite))
        {
            Action<string,bool,string,long> receive = (text,whole,range,length) => {
                using (var input = new MemoryStream(Encoding.ASCII.GetBytes(text)))
                    Call(model,"Receive",input,file,8L,7L,whole,length,range,CancellationToken.None,new Action<long>(n => {}));
            };
            Func<string> cached = () => {
                file.Position=0;
                byte[] b=new byte[file.Length];
                file.Read(b,0,b.Length);
                return Encoding.ASCII.GetString(b);
            };
            file.Write(Encoding.ASCII.GetBytes("abcd"),0,4);
            foreach (var trial in new Action[]{
                () => receive("ef",false,"bytes 4-7/8",-1),
                () => receive("efgh",false,"bytes 3-6/8",4),
                () => receive("efghx",false,"bytes 4-7/8",-1),
                () => receive("e",false,"bytes 4-7/8",1),
                () => receive("xy",true,null,-1),
                () => receive("abcdef",true,null,-1)
            }) {
                bool refused=false;
                try { trial(); }
                catch(TargetInvocationException e) { refused=e.InnerException is IOException || e.InnerException is InvalidDataException; }
                Require(refused && cached()=="abcd","interrupted or invalid body preserves committed prefix");
            }
            receive("efgh",false,"Bytes 4-7/8",4);
            Require(cached()=="abcdefgh","HTTP 206 resumed");
            file.SetLength(4);
            receive("abcdefgh",true,null,8);
            Require(cached()=="abcdefgh","HTTP 200 without range support");
        }
        // A tiny manifest with the same names avoids copying the full 814 MiB
        // archive just to test duplicate names and unrelated zip members.
        var fake=Activator.CreateInstance(model,Access,null,new object[]{root},null);
        var names=new List<string>();
        foreach(var asset in (Array)model.GetField("assets",Access).GetValue(fake)) {
            names.Add((string)asset.GetType().GetProperty("Name").GetValue(asset,null));
            asset.GetType().GetProperty("Size").SetValue(asset,1L,null);
        }
        foreach(var extra in new [] { names[0], names[0].ToUpperInvariant(), "../outside", "unexpected.exe", "SpeechNotices.txt" }) {
            using (var buffer = new MemoryStream()) {
                using (var archive = new ZipArchive(buffer,ZipArchiveMode.Create,true)) {
                    archive.CreateEntry(extra);
                    foreach (string name in names) using (var data=archive.CreateEntry(name).Open()) data.WriteByte(1);
                }
                buffer.Position=0;
                using (var archive = new ZipArchive(buffer,ZipArchiveMode.Read)) {
                    bool rejected=false;
                    try { Call(fake,"ValidateArchive",archive); }
                    catch(TargetInvocationException e) { if (!(e.InnerException is InvalidDataException)) throw; rejected=true; }
                    Require(rejected==(extra!="SpeechNotices.txt"),"model ZIP directory policy");
                }
            }
        }
    }
    static object CopyLibrary(string root, out string next)
    {
        next = root + "-换机 " + Guid.NewGuid().ToString("N").Substring(0, 8);
        var copy = Activator.CreateInstance(Vault, Access, null, new object[] { next, true }, null);
        foreach (var path in Directory.EnumerateFiles(Path.Combine(root,"notes"),"*",SearchOption.AllDirectories)) {
            var dest = next + path.Substring(root.Length);
            Directory.CreateDirectory(Path.GetDirectoryName(dest));
            File.Copy(path, dest);
            // A real copy utility or non-NTFS drive may round the original date.
            if (path.EndsWith(".wav")) File.SetLastWriteTimeUtc(dest, File.GetLastWriteTimeUtc(path).AddSeconds(12));
        }
        return copy;
    }
    static Map Prepare(object vault, string root)
    {
        return Json.Deserialize<Map>(Json.Serialize(Call(vault, "PrepareTransfer", Path.Combine(root, "notes"), CancellationToken.None, null)));
    }
    static void Relocate(object vault, Map input, string root, string target, byte[] pcm)
    {
        string first, second;
        string id = Id(target);
        var unbound = CopyLibrary(root, out first);
        Require(!true.Equals(Inspect(unbound, input)["valid"]), "no implicit match by name");
        Require((int)Prepare(unbound, first)["skipped"]==1, "new PC cannot create proof for an unverified copy");
        bool outside=false, cancelled=false;
        try { Call(vault,"PrepareTransfer",Path.GetDirectoryName(target),CancellationToken.None,null); }
        catch (TargetInvocationException e) { outside = e.InnerException is InvalidOperationException; }
        try { Call(vault,"PrepareTransfer",Path.Combine(root,"notes"),new CancellationToken(true),null); }
        catch (TargetInvocationException e) { cancelled = e.InnerException is OperationCanceledException; }
        Require(outside && cancelled, "folder scope and cancellation");
        var added=Prepare(vault, root);
        Require((int)added["added"]==1 && (int)added["skipped"]==0, "create proof on source");
        var verified=Prepare(vault, root);
        Require((int)verified["verified"]==1 && (int)verified["added"]==0, "repeat transfer check is read-only");
        Require(File.ReadAllBytes(target).SequenceEqual(pcm), "source WAV retained");
        var copy=CopyLibrary(root,out second);
        var file=second+target.Substring(root.Length);
        var local=Id(file);
        var other=new Map(input);other["audioId"]=local;other["offset"]=.5;other["seconds"]=1.25;
        var clip=Inspect(copy,other);
        Require(local!=id && true.Equals(clip["valid"]) && (string)clip["audioId"]==local &&
            (string)clip["receiptId"]==id,"verified new file ID, original receipt retained");
        var excerpt=Convert.FromBase64String((string)Call(copy,"Listen",other));
        Require(excerpt.Length==40044 && excerpt.Skip(44).SequenceEqual(pcm.Skip(16044).Take(40000)), "seek after transfer");
        var proof=Directory.EnumerateFiles(Path.Combine(second,"notes"),"*.sha256",SearchOption.AllDirectories).Single();
        var stamp=File.GetLastWriteTimeUtc(file);
        var saved=File.ReadAllText(proof);
        Require(!saved.Contains(id) && !saved.Contains(file) && saved.Length<128,"proof contains no paths or IDs");
        var changed=(byte[])pcm.Clone();
        changed[changed.Length-1]^=1;
        File.WriteAllBytes(file,changed);
        File.SetLastWriteTimeUtc(file,stamp);
        Require(!true.Equals(Inspect(copy,other)["valid"]),"changed contents rejected even with same byte count and timestamp");
        File.WriteAllBytes(file,pcm);
        Require(true.Equals(Inspect(copy,other)["valid"]),"verified restored content");
        File.WriteAllText(proof, "invalid");
        Require(!true.Equals(Inspect(copy,other)["valid"]) && (int)Prepare(copy, second)["skipped"]==1 &&
            File.ReadAllText(proof)=="invalid", "invalid proof never overwritten");
        File.WriteAllText(proof, saved);
        var receipt=Path.ChangeExtension(proof,".json");
        File.AppendAllText(receipt," ");
        Require(!true.Equals(Inspect(copy,other)["valid"]), "changed receipt rejected");
        Require(true.Equals(Inspect(vault,input)["valid"]), "source unaffected by copy tests");
    }
    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        var app = Assembly.LoadFrom(args[0]);
        Vault = app.GetType("CourseDesk.NoteVault");
        Service = app.GetType("CourseDesk.SpeechService");
        const ulong gib = 1UL << 30;
        Func<int, ulong, ulong, bool> allowPair = (cpu, free, minimum) =>
            (bool)Call(Service, "CanRunPair", cpu, free, minimum);
        Require(!allowPair(2, 16 * gib, 8) && !allowPair(3, 8 * gib, 8), "fewer than four processors use one recognizer");
        Require(!allowPair(8, 8 * gib - 1, 8) && allowPair(4, 8 * gib, 8), "start two workers only at 8 GiB free");
        Require(!allowPair(8, 2 * gib - 1, 2) && allowPair(4, 2 * gib, 2), "in-flight memory fallback at 2 GiB");
        var root = Path.GetFullPath("isolated-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        Downloads(app.GetType("CourseDesk.SpeechModel"),root);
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
        if (args.Contains("--transfer-only")) { Relocate(vault,input,root,target,original); return 0; }
        object service=null;
        bool interrupt = true, interrupted = false;
        bool fallback = args.Contains("--fallback");
        bool parallel = args.Contains("--parallel") || fallback;
        bool dropped = false, recovered = false;
        input["parallel"] = parallel;
        int maxWorkers = 0;
        double cursor=0, next=0;
        Action<object> changed = value => {
            var msg = Json.Deserialize<Map>(Json.Serialize(value));
            if ((string)msg["type"] != "localProgress") return;
            maxWorkers = Math.Max(maxWorkers, Convert.ToInt32(msg["workers"]));
            if (dropped && Convert.ToInt32(msg["workers"])==1) recovered=true;
            if (fallback && !dropped && next>0 && Convert.ToInt32(msg["workers"])==2) {
                var spare=(IDisposable)Service.GetField("second",Access).GetValue(service);
                spare.Dispose();
                dropped=true;
            }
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
            object model=Service.GetField("model",Access).GetValue(service);
            string dir=(string)model.GetType().GetField("Home",Access).GetValue(model);
            string config=Path.Combine(dir,"tokenizer","tokenizer_config.json");
            Directory.CreateDirectory(Path.GetDirectoryName(config));
            using (var partialFile=File.Create(config+".part")) partialFile.SetLength(131072);
            Job(service,"install",null,Path.GetFullPath(args[1]));
            Require(!File.Exists(config+".part") && File.Exists(config),"oversized temporary file repaired");
            Job(service,"verify",null,null);
            Require(Json.Serialize(Call(service,"Status")).Contains("\"installed\":true"),"installed and verified");
            byte[] bytes=File.ReadAllBytes(config);
            bytes[0]^=1;
            File.WriteAllBytes(config,bytes);
            bool damaged=false;
            try { Job(service,"verify",null,null); } catch(InvalidOperationException) { damaged=true; }
            var state=Json.Deserialize<Map>(Json.Serialize(Call(service,"Status")));
            Require(damaged && false.Equals(state["installed"]) && true.Equals(state["needsRepair"]),"same-size damage does not report ready");
            Job(service,"install",null,Path.GetFullPath(args[1]));
            Job(service,"verify",null,null);
            state=Json.Deserialize<Map>(Json.Serialize(Call(service,"Status")));
            Require(true.Equals(state["installed"]) && false.Equals(state["needsRepair"]),"repair recovers ready state");
            try { Job(service,"transcribe",input,null); } catch(InvalidOperationException) { interrupted=true; }
            Require(interrupted && cursor>0 && cursor<seconds,"pause after segment");
        }
        var partial=Inspect(vault,input);
        Require(false.Equals(partial["hasLocal"]) && Convert.ToDouble(partial["localSeconds"])==cursor,"partial not counted complete");
        if (args.Contains("--resume-copy"))
        {
            Require((int)Prepare(vault,root)["added"]==1, "prepare before moving interrupted transcription");
            // Only this disposable probe switches locales. Exercise a target PC
            // that formats fractions with a comma instead of a decimal point.
            var alternate = System.Globalization.CultureInfo.GetCultureInfo("fr-FR");
            System.Globalization.CultureInfo.DefaultThreadCurrentCulture = alternate;
            Thread.CurrentThread.CurrentCulture = alternate;
            Require((1.25).ToString() == "1,25", "destination uses decimal commas");
            string nextRoot;
            var nextVault=CopyLibrary(root,out nextRoot);
            target=nextRoot+target.Substring(root.Length);
            home=nextRoot+home.Substring(root.Length);
            var nextId=Id(target);
            input["audioId"]=nextId;
            var checkpoint=Inspect(nextVault,input);
            Require(id!=nextId && false.Equals(checkpoint["hasLocal"]) &&
                Convert.ToDouble(checkpoint["localSeconds"])==cursor, "reopen partial text on verified copy");
            vault=nextVault;
        }
        using (var second=(IDisposable)(service=create()))
        {
            Job(service,"transcribe",input,null);
            Require(next>cursor,"resumed after checkpoint");
            Require(maxWorkers == (parallel ? 2 : 1),"worker count " + maxWorkers);
            if (fallback) Require(dropped && recovered,"secondary worker exit continues single");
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
            if (args.Contains("--resume-copy"))
            {
                var replaced=(byte[])original.Clone();
                replaced[replaced.Length-1]^=1;
                File.WriteAllBytes(target,replaced);
            }
            File.SetLastWriteTimeUtc(target,File.GetLastWriteTimeUtc(target).AddSeconds(30));
            bool stale=false;
            try { Job(service,"transcribe",input,null); } catch(InvalidOperationException) { stale=true; }
            Require(stale && !true.Equals(Inspect(vault,input)["valid"]),"changed audio rejected");
        }
        return 0;
    }
}
