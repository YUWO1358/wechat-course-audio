import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lessonId, makeDeskControl } from './ui/desk-control.js';
import { speechQueue, eligible, words, queued } from './ui/local-queue.js';
import { transcriptRows, matches } from './ui/transcript-search.js';
import { renderStudy, assess } from './ui/study.js';
import { configText, promptText, clients, prompts, isDeskPath, installHelp, acceptsCourse, acceptsRange,
  diagnosticFacts, matchingPrompts } from './ui/prompts.js';
import { recordingHistory, lastRecording, recordingReason } from './ui/history.js';

const url='https://look.tongji.edu.cn/livingroom?course_id=97&sub_id=3&tenant_code=100';
const row={url,group:'控制原理',title:'控制原理 2026-12-12第3-4节',duration:90};
const lesson={...row,lessonId:await lessonId(url),stem:'第3-4节'};
const wave=(index,attrs={})=>({lessonId:lesson.lessonId,audioId:String(index).repeat(32),valid:true,from:30*(index-1),
  to:30*index,audioSeconds:30,duration:90,file:'示例 '+index+'.wav',...attrs});
const wait=async probe=>{
  for (let i=0;i<100;i++) {if (probe()) return; await delay(4);}
  assert.fail('queue did not settle');
};
function mock(clips,storage=new Map()) {
  const state={folder:'示例笔记库',courses:new Map([[url,row]]),enabled:true,copyOriginal:true,groups:new Map([['group',[row]]])};
  const calls=[],exports=[],notices=[];
  const api={
    read:key=>storage.get(key),save:(key,value)=>storage.set(key,value),
    notice:text=>notices.push(text),state:()=>state,groups:()=>state.groups,groupKey:()=>'group',
    study:{
      query:async()=>({folder:'控制原理',lessons:[lesson],data:{clips},verify(){}}),
      rebuild:async(items,id)=>{exports.push(id);},
      remap:async(items)=>({items,ids:[lesson.lessonId],ranges:[[{from:30,to:90}]],durations:[90],skipped:0})
    },
    async call(action,args){
      calls.push([action,args]);
      if(action==='speechStatus')return {installed:true,busy:false};
      if(action==='speechRecognize'){
        await api.consume?.(args);
        Object.assign(clips.find(c=>c.audioId===args.audioId),{hasLocal:true,hasTranscript:true});
        return {review:1};
      }
      if(action==='speechStop')return api.stop?.();
      throw new Error('Unexpected API '+action);
    },
    started:[],start(item,taskId){api.started.push({item,taskId});},
    changed(){},finished(){},terms:()=>'',beforeCommit(){}
  };
  api.speech=speechQueue(api);
  return {api,state,calls,exports,notices,storage,speech:api.speech};
}

test('本地稿和微信原文分别判断，跳过无效或已完成的 WAV',()=>{
  assert.ok(eligible(wave(1),true));
  assert.ok(!eligible(wave(2,{valid:false}),false));
  assert.ok(!eligible(wave(1,{hasTranscript:true}),true));
  assert.ok(!eligible(wave(1,{hasLocal:true}),false));
  assert.ok(eligible(wave(1,{hasWechat:true,hasTranscript:true}),false));
  assert.ok(eligible(wave(1,{hasSummary:true,localSeconds:7}),true));
  assert.equal(words(' 采样， 电阻、采样； \n霍尔传感器'), '采样,电阻,霍尔传感器');
  assert.throws(()=>words('远'.repeat(33)),/32/);
  assert.throws(()=>words('word\tinside'));
  assert.equal(queued('{"items":[{}]}'),null);
  assert.equal(queued(':'),null);
});
test('补稿去重，按顺序批量处理并按讲重建；全部模式单独生成本地副本',async()=>{
  const a=wave(1),b=wave(2,{hasWechat:true,hasTranscript:true}),c=wave(3);
  const {speech,calls,exports,storage}=mock([c,a,b]);
  speech.parallel=true;
  const job=await speech.add([row],{terms:'霍尔、霍尔'});
  assert.equal(job.added,2);
  await wait(()=>speech.current().phase==='complete');
  assert.deepEqual(calls.filter(c=>c[0]==='speechRecognize').map(c=>[c[1].audioId,c[1].terms,c[1].parallel]),
    [[a.audioId,'霍尔',true],[c.audioId,'霍尔',true]]);
  assert.equal(speech.current().review,2);
  assert.equal(exports.length,1);
  assert.equal((await speech.add([row])).added,0);
  assert.equal((await speech.add([row],{missing:false})).added,1);
  await wait(()=>speech.current().phase==='complete');
  assert.deepEqual([b.hasWechat,b.hasLocal],[true,true]);
  assert.equal(exports.length,2);
  assert.ok(!storage.get('speechQueue.v1').includes(url));
});
test('重启恢复需手动确认，不能用新笔记库误续旧队列',async()=>{
  const clips=[wave(1),wave(2)];
  const {speech,api,storage}=mock(clips);
  const started=Promise.withResolvers();
  api.consume=async()=>started.promise;
  const {jobId}=await speech.add([row]);
  await wait(()=>!!speech.detail.title);
  assert.equal((await speech.add([row])).added,0);
  speech.progress({audioId:clips[0].audioId,seconds:8,duration:30,lines:1,workers:2});
  assert.equal(speech.detail.workers,2);
  api.stop=()=>started.reject(new Error('取消当前解码'));
  await speech.control('pause',jobId);
  await wait(()=>speech.current().phase==='paused');
  const next=mock(clips,storage);
  assert.equal(next.speech.current().phase,'paused');
  assert.equal(next.calls.length,0);
  next.state.folder='另一个笔记库';
  await assert.rejects(next.speech.control('resume',jobId),/不符/);
  next.state.folder='示例笔记库';
  await next.speech.control('resume',jobId);
  await wait(()=>next.speech.current().phase==='complete');
  assert.equal(next.speech.current().completed,2);
});
test('导出出错时保留已识别的音频并仅重试导出；取消不再运行待办',async()=>{
  const {api,speech,calls}=mock([wave(1)]);
  api.study.rebuild=async()=>{throw new Error('磁盘空间不足');};
  const {jobId}=await speech.add([row]);
  await wait(()=>speech.current().phase==='paused');
  assert.match(speech.detail.message,/磁盘/);
  api.study.rebuild=async()=>{};
  await speech.control('resume',jobId);
  await wait(()=>speech.current().phase==='complete');
  assert.equal(calls.filter(c=>c[0]==='speechRecognize').length,1);
  const next=mock([wave(2)]);
  next.api.consume=async()=>{throw Error('失败');};
  const job=await next.speech.add([row]);
  await wait(()=>next.speech.current().phase==='paused');
  await assert.rejects(next.speech.control('cancel',jobId));
  await next.speech.control('cancel',job.jobId);
  assert.equal(next.speech.current().phase,'cancelled');
  assert.equal(next.speech.current().pending,0);
});
test('释放识别进程期间新加入的自动任务也会继续',async()=>{
  const list=[wave(1)], gate=Promise.withResolvers();
  const {api,speech}=mock(list);
  let seen=false;
  api.stop=()=>{seen=true;return gate.promise;};
  await speech.add([row]);
  await wait(()=>seen);
  list.push(wave(2));
  assert.equal((await speech.add([row],{automatic:true})).added,1);
  gate.resolve();
  await wait(()=>speech.current().phase==='complete');
  assert.equal(speech.current().completed,2);
});
test('转写队列拒绝重复和错误类型的标识，只恢复有效字段',()=>{
  const item={id:lesson.lessonId,audio:wave(1).audioId,missing:true,words:'',path:'不应恢复'};
  const raw={jobId:'a'.repeat(32),home:'b'.repeat(32),finished:3,items:[item],review:'100',
    phase:'running',title:'上次的课名',unexpected:'不应恢复'};
  const state=queued(JSON.stringify(raw));
  assert.equal(state.phase,'paused');
  assert.equal(state.review,0);
  assert.ok(!JSON.stringify(state).includes('不应恢复'));
  assert.ok(!state.title);
  assert.equal(queued(JSON.stringify({...raw,items:[item,item]})),null);
  assert.equal(queued(JSON.stringify({...raw,jobId:[raw.jobId]})),null);
  assert.equal(queued(JSON.stringify({...raw,items:[{...item,audio:[item.audio]}]})),null);
  assert.equal(queued(JSON.stringify({...raw,finished:Number.MAX_SAFE_INTEGER})),null);
  assert.ok(mock([],new Map([['speechQueue.v1','{}']])).notices.some(s=>s.includes('记录异常')));
});
test('保存失败不会启动未登记的转写，也不会把取消失败显示成已取消',async()=>{
  for (const rejected of [()=>false,()=>{throw Error('受限');}]) {
    const {api,speech,calls,storage}=mock([wave(1)]);
    const save=api.save;
    api.save=rejected;
    await assert.rejects(speech.add([row]),/无法保存转写队列/);
    assert.equal(speech.current(),null);
    assert.equal(speech.busy,false);
    assert.equal(calls.filter(c=>c[0]==='speechRecognize').length,0);
    api.save=save;
    api.consume=async()=>{throw Error('识别被中断');};
    const job=await speech.add([row]);
    await wait(()=>speech.current().phase==='paused');
    const snapshot=storage.get('speechQueue.v1');
    assert.doesNotMatch(snapshot,/识别被中断|控制原理/);
    api.save=rejected;
    await assert.rejects(speech.control('cancel',job.jobId),/无法保存转写队列/);
    assert.equal(speech.current().phase,'paused');
    assert.equal(speech.current().pending,1);
    assert.equal(storage.get('speechQueue.v1'),snapshot);
    api.save=save;
    await speech.control('cancel',job.jobId);
    assert.equal(queued(storage.get('speechQueue.v1')).phase,'cancelled');
  }
});
test('转写途中系统盘写满后暂停，修复后跳过已识别的 WAV 并完成剩余任务',async()=>{
  const clips=[wave(1),wave(2)];
  const {api,speech,calls,storage}=mock(clips);
  const save=api.save;
  api.consume=async({audioId})=>{
    if (audioId!==clips[0].audioId) return;
    api.save=()=>{throw Error('已满');};
    speech.progress({audioId,duration:30,seconds:19,lines:1});
  };
  const {jobId}=await speech.add([row]);
  await wait(()=>!speech.busy);
  assert.match(speech.detail.message,/无法保存转写队列/);
  assert.equal(speech.current().phase,'paused');
  assert.equal(queued(storage.get('speechQueue.v1')).items.length,2);
  assert.equal(clips[0].hasLocal,true);
  assert.equal(clips[1].hasLocal,undefined);
  api.save=save;
  await speech.control('resume',jobId);
  await wait(()=>!speech.busy);
  assert.equal(speech.current().phase,'complete');
  assert.equal(speech.current().completed,2);
  assert.equal(calls.filter(c=>c[0]==='speechRecognize').length,2);
});
test('课内搜索分来源、兼容全角和空白、保留原课与 WAV 两条时间轴',()=>{
  const rows=transcriptRows(lesson,[
    wave(2,{hasTranscript:true,hasLocal:true,hasWechat:true,transcript:'[00:02] 微信稿\n[00:09] 第二句',
      localLines:[{from:1.2,to:4.5,text:'PID 控制 ３００',review:true}]}),
    wave(3,{hasTranscript:true,localSource:true,transcript:'重复来源',localLines:[{from:3,to:6,text:'传感器'}]}),
    wave(1,{hasTranscript:true,transcript:'无时间的微信稿'})
  ]);
  assert.equal(rows.length,5);
  assert.equal(matches(rows,'微信','wechat').length,2);
  assert.equal(matches(rows,'传 感 器','local')[0].timeline,63);
  const hit=matches(rows,'pid控制300')[0];
  assert.deepEqual([hit.offset,hit.timeline,hit.seconds,hit.review],[1.2,31.2,3.3,true]);
  assert.equal(rows[0].approximate,true);
  const escaped=transcriptRows(lesson,[wave(2,{hasWechat:true,wechatText:'\\[00:18\\] x &lt; y'})])[0];
  assert.deepEqual([escaped.offset,escaped.text],[18,'x < y']);
  assert.equal(matches(rows,'第二句')[0].offset,9);
  assert.ok(rows.every(r=>r.offset>=0 && r.seconds>0 && r.seconds<=45));
});
test('本地补稿计入覆盖，微信和本地两套完整原文都保留',()=>{
  const local={hasTranscript:true,transcript:'[00:00:01] 电流反馈',localSource:true,hasLocal:true,hasWechat:false,localText:'[00:00:01] 电流反馈'};
  const clips=[wave(1,local),wave(2,{...local,hasWechat:true,localSource:false,transcript:'微信第二段'}),wave(3,local)];
  const report=assess([lesson],{clips});
  assert.equal(report.localTranscripts,1);
  assert.equal(report.wechatTranscripts,0);
  assert.equal(report.localPending,0);
  const docs=renderStudy(lesson,clips);
  assert.match(docs.local.content,/本地转写/);assert.doesNotMatch(docs.local.content,/微信第二段/);
  assert.match(docs.text.content,/微信第二段/);assert.match(docs.text.content,/来源 本地转写/);
  assert.equal(docs.local.content.match(/电流反馈/g).length,3);
});
test('本地和微信优先预览明确设备、原文、缺口，执行重新核对模型',async()=>{
  const {api}=mock([]);
  const control=makeDeskControl(api,()=>1);
  const preview=mode=>control('prepare_recording',{source:'course',course:row.group,mode},10);
  const local=(await preview('local')).value;
  assert.deepEqual([local.switchesDevices,local.usesClipboard,local.localTranscription,local.lessons[0].from],[false,false,'all',27]);
  const hybrid=(await preview('hybrid')).value;
  assert.deepEqual([hybrid.switchesDevices,hybrid.usesClipboard,hybrid.localTranscription],[true,true,'missing']);
  const {value}=await control('start_recording',{planId:hybrid.planId},10);
  assert.ok(value.accepted && api.started[0].item.autoLocal && !api.started[0].item.local);
  const other=(await preview('local')).value;
  api.speech.ready=async()=>{throw Error('missing');};
  assert.match((await control('start_recording',{planId:other.planId},10)).error,/模型/);
  assert.equal(api.started.length,1);
});
test('AI 只可发起现有录音的受控转写，不能从结果看到正文、词表、路径',async()=>{
  const {api,state}=mock([wave(1)]);
  const control=makeDeskControl(api,()=>5);
  const call=()=>control('transcribe_course',{course:row.group},10);
  state.enabled=false;assert.match((await call()).error,/关闭/);
  state.enabled=true;api.terms=()=> '秘密词表';
  assert.equal((await call()).value.added,1);
  await wait(()=>api.speech.current().phase==='complete');
  const status=(await control('desk_status',{},10)).value;
  assert.equal(status.transcription.completed,1);
  assert.doesNotMatch(JSON.stringify(status),/秘密词表|示例笔记库|http|控制原理/);
  assert.equal(api.started.length,0);
});
test('AI 连接提示词按客户端与实际路径区分权限，全体提示词可单独使用',()=>{
  const path="D:\\AI 学习\\O'Neil\\CourseDesk.exe";
  assert.ok(isDeskPath(path));assert.ok(isDeskPath('C:\\CourseDesk.exe'));
  for(const part of ['CONIN$','CONOUT$.log','cOm¹','LPT1 .data','NＵL','ＡＵＸ','…','目录\u202eabc','不可\u2066见','目录／..','带空格 '])
    assert.ok(!isDeskPath('D:\\'+part+'\\CourseDesk.exe'),part);
  for(const safe of ['软件 (2026)','AI 学习','C++ 课堂','卷一 #30% ! & O’Brien','contemporary','com10'])
    assert.ok(isDeskPath('D:\\'+safe+'\\CourseDesk.exe'),safe);
  for (const p of ['D:\\MyCourseDesk.exe','D:\\app','C:\\..\\CourseDesk.exe','http://url/','x\\CourseDesk.exe','D:\\CourseDesk.exe --other'])
    assert.equal(isDeskPath(p),false);
  for(const [client] of clients) for(const control of [true,false]){
    const config=configText(client,path,control);
    const text=promptText('connect',{client,command:path,control});
    assert.ok(text.includes(config));
    assert.equal(text.includes('--mcp-control'),control);
    if(['cursor','claude','vscode','copilot'].includes(client)){
      const obj=JSON.parse(config);
      assert.equal((obj.servers||obj.mcpServers).course_desk.command,path);
    }
  }
  assert.ok(prompts.length>=42);
  assert.equal(new Set(prompts.map(p=>p.id)).size,prompts.length);
  for(const {id} of prompts){
    const text=promptText(id);
    assert.ok(text.length>180);
    assert.match(text,/登录/);
    assert.doesNotMatch(text,/Users[\\/]+[^\\/\s]+|github project|undefined/i);
  }
  assert.match(promptText('connect',{command:'javascript:bad'}),/占位符/);
});
test('只将选定课次用于可限定范围的任务，诊断只接收列出的状态',()=>{
  const report={Version:'0.4.0-preview.19',Edition:'offline',FilesMatch:false,MissingOrChanged:['私有文件'],
    WindowsBuild:19045,Framework48OrLater:true,Architecture:'AMD64',WebView2Detected:false,
    InventoryIssue:'incomplete',FilesChecked:18,Summary:'私有消息',url:'私有链接',VisualCppX64Registered:'私有内容'};
  const facts=diagnosticFacts(report);
  for (const state of ['ready','skipped','mismatch','dependency','architecture','blocked','timeout','unknown','notTested'])
    assert.deepEqual(JSON.parse(diagnosticFacts({SpeechRuntime:state})),{SpeechRuntime:state});
  assert.equal(diagnosticFacts({SpeechRuntime:'私有路径',ParallelAdvice:'私有硬件值',WindowRuntime:'私有路径'}),'');
  assert.equal(diagnosticFacts({WindowRuntime:'failed'}),'{"WindowRuntime":"failed"}');
  assert.match(promptText('diagnose'),/WindowRuntime[\s\S]+较浅/);
  for (const advice of ['single','dualOptional','notTested']) {
    const summary=diagnosticFacts({ParallelAdvice:advice,FreeMemory:11111,ProcessorCount:12});
    assert.deepEqual(JSON.parse(summary),{ParallelAdvice:advice});
  }
  assert.deepEqual(JSON.parse(facts),{Version:report.Version,Edition:'offline',FilesMatch:false,ProblemCount:1,
    WindowsBuild:19045,Framework48OrLater:true,Architecture:'AMD64',WebView2Detected:false,InventoryIssue:'incomplete',FilesChecked:18});
  assert.equal(diagnosticFacts({WindowsBuild:'私有',Version:'私有',Architecture:'私有',Edition:'私有',InventoryIssue:'私有',FilesMatch:'false'}),'');
  for (const p of prompts){
    const value=promptText(p.id,{course:'课名标记\n"第1讲"',range:'课次标记\u202e第二讲',report,command:'D:\\路径标记\\CourseDesk.exe'});
    assert.equal(value.includes('课名标记'),acceptsCourse(p),p.id);
    assert.equal(value.includes('课次标记'),acceptsRange(p),p.id);
    assert.equal(value.includes('路径标记'),p.id==='connect',p.id);
    assert.equal(value.includes(facts),p.id==='diagnose',p.id);
    assert.doesNotMatch(value,/私有文件|私有消息|私有链接|私有内容|\u202e/);
    if (p.level==='read') assert.doesNotMatch(value,/--mcp-control|desk_status|start_recording|transcribe_course|open_workbench/);
    if (p.level==='control') assert.match(value,/mcp_status[\s\S]+desk_status/);
    if (value.includes('start_recording')) assert.match(value,/等我明确同意录课后.*planId/);
  }
  assert.match(promptText('pilot'),/只包含已确认的一个编号/);
  assert.match(promptText('pet'),/仍在尝试与更新/);
  assert.match(promptText('readProgress'),/recording_status[\s\S]+queue_progress/);
  assert.match(promptText('onlyOne',{range:'第3讲'}),/第3讲.*禁止扩大/);
  assert.doesNotMatch(promptText('study',{range:'第3讲'}),/第3讲/);
});
test('提示词能按全角字母和多个关键词检索，空结果不回退到其他任务',()=>{
  for(const [query,id] of [['安装包 选哪个','install'],['单路 加速','parallel'],[' ＶＳＣＯＤＥ  配置 ','connect'],['单讲 补稿','onlyOne'],['换机 迁移','transfer'],
    ['　复习 教材','textbook'],['B站 连播','playlist'],['桌宠 deepseek','pet'],['检查 运行库','diagnose']])
    assert.ok(matchingPrompts(query).some(p=>p.id===id),query);
  assert.equal(matchingPrompts('完全不匹配的功能').length,0);
  assert.equal(matchingPrompts('   ').length,prompts.length);
});
test('首次安装只选一个主包，验证连接先查模式，读课表前需同意并且限制条数',()=>{
  const install=promptText('install');
  for (const name of ['带教程版','-guided.zip','标准版','-offline.zip','SHA256SUMS.txt','-LiteralPath','导入离线包'])
    assert.ok(install.includes(name),name);
  for (const id of ['connect','verify'])
    assert.match(promptText(id),/mcp_status[\s\S]+我同意[\s\S]+limit=1/);
  assert.match(promptText('diagnose'),/ParallelAdvice[\s\S]+dualOptional/);
  assert.match(promptText('parallel'),/可试双路/);
});
test('联网排障只出现在安装问题中，提示词不继承课程、客户端或路径',()=>{
  assert.match(promptText('install'),/跟随系统/);
  assert.doesNotMatch(promptText('install'),/VPN|代理|自动切换/i);
  assert.deepEqual(prompts.filter(p=>/VPN/i.test(promptText(p.id))).map(p=>p.id),['vpn']);
  for (const [id] of installHelp) {
    const base=promptText(id);
    assert.equal(promptText(id,{course:'私有课程',command:'D:\\demo\\CourseDesk.exe',client:'cursor',control:true}),base);
  }
  const vpn=promptText('vpn');
  for (const word of ['跟随系统','检测连接','学校','仅普通网卡直连','自动切换','恢复原选项','证书']) assert.ok(vpn.includes(word));
  assert.doesNotMatch(vpn,/https?:|\d+\.\d+\.\d+\.\d+|[A-Z]:\\|@/i);
  assert.match(promptText('textbook'),/样章[\s\S]+PDF[\s\S]+HTML/);
});
test('解压版指引可离线使用，首装、联网排障和教材自测各有入口',async t=>{
  const root=await mkdtemp(join(tmpdir(),'course-guide-'));
  t.after(async()=>{
    for(const file of ['开始使用.html','AI-功能提示词.txt'])
      await unlink(join(root,file)).catch(e=>{if(e.code!=='ENOENT')throw e;});
    await rmdir(root);
  });
  execFileSync(process.execPath,[fileURLToPath(new URL('./release.mjs',import.meta.url)),'--guide',root],
    {windowsHide:true});
  const guide=await readFile(join(root,'开始使用.html'),'utf8');
  const main=guide.slice(guide.indexOf('<main>'),guide.indexOf('</main>'));
  const issues=main.indexOf('id="issues"'),study=main.indexOf('id="study"');
  assert.ok(issues>0&&study>issues);
  assert.match(main.slice(0,issues),/跟随系统/);
  assert.doesNotMatch(main.slice(0,issues),/VPN|自动切换/i);
  assert.match(main.slice(issues,study),/安装过程中可能碰到的问题[\s\S]+data-prompt="vpn"/);
  assert.match(main.slice(study),/id="sample"[\s\S]+data-answer="-1"[\s\S]+data-prompt="textbook"/);
  assert.doesNotMatch(guide,/<(?:script|iframe|video|img)\b[^>]*\bsrc=/i);
  const catalog=(await readFile(join(root,'AI-功能提示词.txt'),'utf8')).replaceAll('\r','');
  for(const {id} of prompts) assert.ok(catalog.includes(promptText(id)),id);
  for(const [client] of clients) for(const control of [false,true])
    assert.ok(catalog.includes(promptText('connect',{client,control})),client);
});
test('独立录制的回执按音频计数，网站故障反馈不持久化网址',()=>{
  const history=[];
  const recorder=recordingHistory([row],true,x=>history.push({...x,local:true}));
  recorder.checkpoint('opening',{index:0});recorder.checkpoint('saved',{from:0,to:60,part:1,audioId:'b'.repeat(32)});
  recorder.finish('paused');
  const txt=lastRecording(JSON.stringify(history.at(-1)),new Map([[url,row]]),String).description;
  assert.match(txt,/1 段音频/);assert.doesNotMatch(txt,/摘要/);
  assert.doesNotMatch(recordingReason('HTTP 503  https://invalid.test/'),/http/i);
});

test('补录一段只自动转写本次取得的 WAV，选整课后才补同讲旧录音',async()=>{
  const old=wave(1), fresh=wave(2);
  const {speech,calls}=mock([old,fresh]);
  const args={automatic:true,missing:false,onlyAudio:fresh.audioId};
  await assert.rejects(speech.add([row],{...args,onlyAudio:''}),/文件标识/);
  assert.equal((await speech.add([row],args)).added,1);
  await wait(()=>speech.current().phase==='complete');
  assert.deepEqual(calls.filter(([key])=>key==='speechRecognize').map(([,o])=>o.audioId),[fresh.audioId]);
  assert.equal(old.hasLocal,undefined);
  assert.equal((await speech.add([row],args)).added,0);
  assert.equal((await speech.add([row],{automatic:true,missing:false})).added,1);
  await wait(()=>speech.current().phase==='complete');
  assert.ok(old.hasLocal);
});

test('AI 按课次编号补稿必须全部来自选定课程，错误编号不得扩大到整课',async()=>{
  const {api,state}=mock([]);
  const next={...row,url:url.replace('sub_id=3','sub_id=5')};
  state.groups.get('group').push(next);
  state.courses.set(next.url,next);
  let calls=0,picked,missing;
  api.speech.add=async(items,options)=>{calls++;picked=items;missing=options.missing;return {added:1};};
  const control=makeDeskControl(api,()=>5);
  const send=lessonIds=>control('transcribe_course',{course:row.group,lessonIds,scope:'all'},10);
  const id=await lessonId(next.url);
  for(const ids of [[],null,[id,id],[id,'0'.repeat(32)],Array(121).fill(id)]) assert.ok((await send(ids)).error);
  assert.equal(calls,0);
  assert.equal((await send([id])).value.added,1);
  assert.deepEqual(picked,[next]);assert.equal(missing,false);
  assert.equal((await send([id,lesson.lessonId])).value.added,1);
  assert.deepEqual(picked,[next,row]);
  assert.match(promptText('onlyOne'),/lessonIds/);
});

test('暂停与重新打开保留已保存的段数和原课位置，过期进度不会串到别的 WAV',async()=>{
  const clip=wave(1), gate=Promise.withResolvers();
  const {speech,api,storage}=mock([clip]);
  api.consume=async()=>gate.promise;
  const {jobId}=await speech.add([row]);
  await wait(()=>!!speech.detail.title);
  speech.progress({audioId:clip.audioId,seconds:19.8,duration:30,lines:1,workers:2});
  speech.progress({audioId:'e'.repeat(32),seconds:22,duration:30,lines:2,workers:1});
  assert.equal(speech.current().seconds,19.8);
  await speech.control('pause',jobId);gate.reject(new Error('paused'));
  await wait(()=>speech.current().phase==='paused');
  assert.equal(speech.current().seconds,19.8);
  const again=mock([clip],storage);
  assert.equal(again.speech.current().segments,1);
  assert.equal(again.speech.current().duration,30);
  assert.equal(again.speech.current().workers,2);
  assert.equal(again.speech.current().phase,'paused');
  storage.set('speechProgress.v1',JSON.stringify({jobId,audioId:clip.audioId,seconds:39,duration:30,lines:1}));
  assert.equal(mock([clip],storage).speech.current().seconds,0);
  await again.speech.control('cancel',jobId);
  assert.equal(again.speech.current().seconds,0);
});
