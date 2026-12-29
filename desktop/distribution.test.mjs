// Windows tests for the actual packaged binaries. No profile, network, real
// recording, registry writes or system script policy changes are needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,existsSync} from 'node:fs';
import {mkdtemp,copyFile,readFile,writeFile,mkdir,rm,realpath,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname,basename,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';

const folder=fileURLToPath(new URL('.',import.meta.url));
const version=readFileSync(join(folder,'CourseDesk.csproj'),'utf8').match(/<Version>([^<]+)</)[1];
const src=resolve(process.env.COURSEDESK_TEST_DIR||join(folder,'bin','v'+version));
const layout=JSON.parse(readFileSync(join(folder,'package-layout.json'),'utf8'));
const enabled=process.platform==='win32'&&existsSync(join(src,'PackageFiles.json'));
const file='PackageFiles.json';
const engines=['CourseDesk.exe','powershell.exe'];
if(process.env.COURSEDESK_TEST_PWSH==='1')engines.push('pwsh.exe');
const distribution={skip:enabled?false:'Run desktop/build.ps1 -SideBySide -Package first on Windows'};

function check(dir,host){
    const native=host==='CourseDesk.exe';
    const exe=native?join(dir,host):host;
    const args=native?['--diagnose-json']:['-NoProfile','-NonInteractive','-File',join(dir,'Test-CourseDesk.ps1'),'-Json'];
    const r=spawnSync(exe,args,{windowsHide:true,encoding:'utf8',timeout:45000,cwd:tmpdir()});
    assert.ifError(r.error);
    assert.equal(r.status,0,(r.stderr||'').slice(-500));
    const json=JSON.parse(r.stdout.replace(/^\uFEFF/,''));
    assert.doesNotMatch(JSON.stringify(json),/[a-z]:[\\/]|https?:|@|\\\\Users\\\\|O'Brien|private-marker/i);
    if(native){
        assert.equal(json.Version,version);
        assert.ok(['ready','failed','timeout','blocked'].includes(json.WindowRuntime));
        assert.ok(json.Summary.includes('只读'));
    }
    if (!native) assert.equal(json.WindowRuntime,'notTested');
    if (native && json.SpeechRuntime==='ready') {
        assert.ok(['single','dualOptional'].includes(json.ParallelAdvice));
        assert.match(json.Summary,json.ParallelAdvice==='single'?/建议单路/:/可试双路/);
    } else assert.equal(json.ParallelAdvice,'notTested');
    return json;
}
function expect(dir,{match=false,issue='',bad,edition,count}={}){
    const results=engines.map(host=>check(dir,host));
    for(const [i,r] of results.entries()){
        assert.equal(r.FilesMatch,match,engines[i]+' '+JSON.stringify(r));
        assert.equal(r.InventoryIssue,issue,engines[i]);
        if(bad) assert.ok(r.MissingOrChanged.includes(bad),engines[i]+' '+bad);
        if(count!==undefined)assert.equal(r.FilesChecked,count,engines[i]);
        if(edition)assert.equal(r.Edition,edition);
        for(const key of ['InventoryIssue','FilesChecked','FilesMatch','MissingOrChanged','Architecture','WindowsBuild','Edition',
             'Windows64','WebView2Detected','VisualCppX64Registered','Framework48OrLater'])
             assert.deepEqual(r[key],results[0][key],engines[i]+' '+key);
    }
}
async function isolated(t){
    const parent=await realpath(tmpdir()),root=await mkdtemp(join(parent,'desk-qa-'));
    t.after(async()=>{
        if(dirname(await realpath(root))!==parent||!basename(root).startsWith('desk-qa-'))throw Error('Unexpected test directory');
        await rm(root,{recursive:true,force:true,maxRetries:3});
    });
    const dir=join(root,"课程 [测试] #9% & O'Brien (v19) 〇");
    await mkdir(dir);
    // Do not copy actual settings, model ZIPs or course data into the fixture.
    for(const name of [...layout.startup,...layout.extras]){
        const target=join(dir,name);
        await mkdir(dirname(target),{recursive:true});
        await copyFile(join(src,name),target);
    }
    const rows=JSON.parse(await readFile(join(src,file),'utf8')).filter(r=>!layout.offline.includes(r.name));
    const guide=join(dir,'开始使用.html');
    const kit=(await readFile(guide,'utf8')).replace(/name="coursedesk-edition" content="(?:offline|guided)"/,
        'name="coursedesk-edition" content="desktop"');
    await writeFile(guide,kit);
    rows.find(r=>r.name==='开始使用.html').sha256=createHash('sha256').update(kit).digest('hex');
    await writeFile(join(dir,file),JSON.stringify(rows));
    return {dir,rows,index:join(dir,file)};
}
test('WinPS 5 和新版 PowerShell 客户端按只读模式自检，提示词使用的工具与对应入口相符',distribution,async t=>{
    const {dir}=await isolated(t);
    const {prompts,promptText,configText}=await import('./ui/prompts.js');
    const script=join(dir,'Invoke-CourseDesk.ps1');
    const readTools=JSON.parse(configText('copilot',join(dir,'CourseDesk.exe'),false)).mcpServers.course_desk.tools;
    for(const engine of engines.slice(1)){
        const run=(...args)=>spawnSync(engine,['-NoProfile','-NonInteractive','-File',script,'-Json',...args],
            {cwd:tmpdir(),encoding:'utf8',windowsHide:true,timeout:20000});
        const invoke=(...args)=>{
            const r=run(...args);
            assert.ifError(r.error);
            assert.equal(r.status,0,(r.stderr||'').slice(-460));
            return JSON.parse(r.stdout.replace(/^\uFEFF/,''));
        };
        const hello=invoke('-ReadOnly');
        assert.equal(hello.mode,'read_only');
        assert.equal(hello.version,version);
        assert.equal(hello.toolCount,readTools.length);
        const normal=invoke('-Tool','mcp_status','-ArgumentsJson','{}');
        assert.equal(normal.mode,'control');
        for (const level of ['read','control']){
            const tools=invoke('-ListTools',...(level==='read'?['-ReadOnly']:[]));
            const names=tools.map(t=>t.name).sort();
            const mentions=new Set(prompts.filter(p=>p.level===level)
                .flatMap(p=>promptText(p.id).match(/[a-z]+(?:_[a-z]+)+/g)||[]));
            mentions.delete('course_desk');
            if(level==='read')assert.deepEqual(names,[...readTools].sort());
            assert.deepEqual([...mentions].sort(),names,level);
            assert.equal(names.length,level==='read'?hello.toolCount:normal.toolCount);
            for(const item of tools)assert.ok(item.inputSchema.properties || item.inputSchema.type==='object');
        }
        assert.notEqual(run('-ReadOnly','-Tool','mcp_status','-ArgumentsJson','[]').status,0);
        assert.notEqual(run('-ReadOnly','-Tool','desk_status').status,0);
    }
});
test('发布文件表完整，不会因工作目录多出临时页面而打入用户文件',async()=>{
    const names=[...layout.startup,...layout.extras,...layout.offline];
    assert.equal(new Set(names.map(n=>n.toLowerCase())).size,names.length);
    const pinned=JSON.parse(await readFile(join(folder,'runtime-digests.json'),'utf8'));
    const libraries=names.filter(n=>/(?:\.dll$|^WebView2-(?:LICENSE|NOTICE)\.txt$)/i.test(n));
    assert.deepEqual(Object.keys(pinned).sort(),libraries.sort());
    for (const hash of Object.values(pinned)) assert.match(hash,/^[a-f0-9]{64}$/i);
    for(const n of names)assert.ok(!n.includes('..')&&/^[\p{L}\d ./_-]+$/u.test(n)&&!n.startsWith('/'));
    for(const name of await readdir(join(folder,'ui'))){
        if(/\.(css|html|js|svg)$/.test(name))
            assert.ok(layout.startup.includes('ui/'+name),'Update package-layout.json for '+name);
    }
    assert.ok(layout.startup.includes('ui/lib/courses.js'));
});
test('原包按版别逐项核对，支持 WinPS 和无控制台的原生诊断',distribution,async()=>{
    const files=JSON.parse(await readFile(join(src,file),'utf8'));
    const edition=(await readFile(join(src,'开始使用.html'),'utf8')).match(/name="coursedesk-edition" content="(desktop|offline|guided)"/)[1];
    const media=edition==='offline'?layout.offline:edition==='guided'?layout.offline.slice(1):[];
    const names=[...layout.startup,...layout.extras,...media];
    assert.deepEqual(files.map(f=>f.name).sort(),names.sort());
    expect(src,{match:true,edition,count:names.length});
});
test('独立自检窗口在未显示时可核对高缩放布局、排障预览和返回',distribution,async t=>{
    const {dir}=await isolated(t);
    await rm(join(dir,'Microsoft.Web.WebView2.Wpf.dll'));
    const ps=join(folder,'..','tests','DiagnosticDialogProbe.ps1');
    const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-STA','-File',ps,'-App',join(dir,'CourseDesk.exe')],
        {windowsHide:true,encoding:'utf8',cwd:tmpdir(),timeout:25000});
    assert.ifError(run.error);
    assert.equal(run.status,0,run.stderr);
    assert.match(run.stdout,/PASS hidden WPF dialog/);
});
test('工作台缺少 WebView2 和 TXT 时仍可生成与向导一致的脱敏排障提示词',distribution,async t=>{
    const {dir}=await isolated(t);
    for (const file of ['Microsoft.Web.WebView2.Wpf.dll','AI-功能提示词.txt']) await rm(join(dir,file));
    const report=check(dir,engines[0]);
    assert.equal(report.MissingOrChanged.length,2);
    const {promptText}=await import('./ui/prompts.js');
    const output=spawnSync(join(dir,'CourseDesk.exe'),['--diagnose-prompt'],{
        windowsHide:true,encoding:'utf8',cwd:tmpdir(),timeout:20000});
    assert.ifError(output.error);
    assert.equal(output.status,0,output.stderr);
    assert.equal(output.stdout.trim().replaceAll('\r\n','\n'),promptText('diagnose',{report}));
    assert.doesNotMatch(output.stdout,/private-marker|WebView2\.Wpf\.dll|AI-功能提示词\.txt|O'Brien|__COURSEDESK_REPORT__/);
});
test('识别引擎检查独立于模型。清单和文件一起被替换，也不会加载异常的组件',distribution,async t=>{
    const {dir,rows,index}=await isolated(t);
    const dll='sherpa-onnx-c-api.dll',data='not a runtime';
    const state=check(dir,engines[0]);
    assert.equal(state.SpeechRuntime,'ready');
    for (const engine of engines.slice(1)) assert.equal(check(dir,engine).SpeechRuntime,'notTested');
    await writeFile(join(dir,dll),data);
    assert.equal(check(dir,engines[0]).SpeechRuntime,'skipped');
    rows.find(r=>r.name===dll).sha256=createHash('sha256').update(data).digest('hex');
    await writeFile(index,JSON.stringify(rows));
    const result=check(dir,engines[0]);
    assert.equal(result.FilesMatch,true);
    assert.equal(result.SpeechRuntime,'mismatch');
});
test('删掉全部媒体条目或只删模型条目，不能误认成较小的版本',distribution,async t=>{
    const {dir,rows,index}=await isolated(t);
    const copy=join(dir,'开始使用.html');
    const base=await readFile(copy,'utf8');
    for(const edition of ['guided','offline']) {
        const body=base.replace('content="desktop"', 'content="'+edition+'"');
        await writeFile(copy,body);
        rows.find(r=>r.name==='开始使用.html').sha256=createHash('sha256').update(body).digest('hex');
        await writeFile(index,JSON.stringify(rows));
        expect(dir,{issue:'incomplete',edition,bad:layout.offline[1]});
    }
    for(const name of layout.offline.slice(1)) {
        await writeFile(join(dir,name),name);
        rows.push({name,sha256:createHash('sha256').update(name).digest('hex')});
    }
    await writeFile(index,JSON.stringify(rows));
    expect(dir,{issue:'incomplete',edition:'offline',bad:layout.offline[0]});
});
test('异地工作目录、中文和符号路径，缺 WebView2、文件被更改、额外私人文件均有明确结果',distribution,async t=>{
    const {dir,rows}=await isolated(t);
    await writeFile(join(dir,'private-marker.txt'),'must not appear in report');
    expect(dir,{match:true,edition:'desktop',count:rows.length});
    await writeFile(join(dir,'ui/app.js'),'/* truncated */');
    expect(dir,{bad:'ui/app.js'});
    const lost='Microsoft.Web.WebView2.Core.dll';
    await rm(join(dir,lost));
    await rm(join(dir,'Microsoft.Web.WebView2.Wpf.dll'));
    await rm(join(dir,'sherpa-onnx.dll'));
    expect(dir,{bad:lost});
});
test('清单缺失、空表、截断、错误 JSON、重复、额外文件与不完整离线包均不可报告成功',distribution,async t=>{
    const {dir,rows,index}=await isolated(t);
    await rm(index);
    expect(dir,{issue:'missing',bad:file});
    const fake={name:'../private-marker.txt',sha256:'0'.repeat(64)};
    for(const [data,issue] of [
        ['[]','incomplete'],[[rows[0]],'incomplete'],['{broken','malformed'],
        [[...rows,rows[0]],'duplicate'],[[...rows,fake],'unexpected'],
        [[...rows,{name:layout.offline[0],sha256:'0'.repeat(64)}],'incomplete'],
        [[{...rows[0],sha256:'oops'}],'malformed']
    ]){
        await writeFile(index,typeof data==='string'?data:JSON.stringify(data));
        expect(dir,{issue});
    }
});
