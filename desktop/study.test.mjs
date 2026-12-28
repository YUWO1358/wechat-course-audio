import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { assess, estimate, gapsFor, highlights, renderIndex, renderStudy, term } from './ui/study.js';

const sample = { lessonId: 'a'.repeat(32), title: '机械制造技术基础 2026-09-18第5-8节', stem: '第一讲', duration: 100 };
const clip = (from, to, extra = {}) => ({ lessonId: sample.lessonId, from, to, valid: true, audioId: String(from),
  file: '测试 (' + from + ').wav', audioSeconds: to - from, ...extra });
test('课程报告按覆盖区间去重，缺段、未采集和完整转录分别核对', () => {
  const rows = [clip(40,50), clip(0,10),clip(5,15),clip(40,60),clip(80,100),clip(60,80, { valid: false })];
  assert.deepEqual(gapsFor(rows, 100), [{ from:15, to:40 }, { from:60, to:80 }]);
  assert.deepEqual(gapsFor([clip(0,50)], 0), [{ from:50, to:null }]);
  assert.deepEqual(gapsFor([clip(0,99,{legacy:true})], 99.65), []);
  assert.deepEqual(gapsFor([clip(0,99)], 99.65), [{ from:99,to:99.65 }]);
  const data = { clips: [clip(0,80,{hasSummary:true,hasTranscript:true}),clip(79,100,{hasSummary:true,zeroSeconds:2})] };
  const report = assess([sample], data, 'ready');
  assert.equal(report.recorded, 1);
  assert.equal(report.transcripts, 0);
  assert.equal(report.summaries, 1);
  assert.equal(report.notes, 0);
  assert.equal(report.integrity, 'review');
  assert.equal(report.missingRanges, 0);
  assert.equal(assess([{...sample, done:true}], {}).recorded, 0);
});

test('10 讲验收只在十节内容有据且可核对时通过，索引、实际设备状态独立', () => {
  const lessons = Array.from({length:10}, (_,i) => ({ ...sample, lessonId: String(i).repeat(32),title:'第'+(i+1)+'讲' }));
  const clips = lessons.flatMap(l => [[0,60],[57,100]].map(([from,to]) => clip(from,to,
    { lessonId:l.lessonId, hasSummary:true, hasTranscript:true })));
  const files = lessons.flatMap(l => [{ group:'复习笔记',name:'课程 · 课堂复习 '+l.lessonId.slice(0,10)+'.md' },
    {group:'转录原文',name:'课程 · 完整转录 '+l.lessonId.slice(0,10)+'.txt'}]);
  files.push({group:'复习笔记', name:'00 自动复习索引.md'});
  const status = assess(lessons,{clips,files},'ready');
  assert.deepEqual([status.total,status.recorded,status.summaries,status.transcripts,status.notes,status.missingRanges,
    status.integrity,status.index,status.devices],[10,10,10,10,10,0,'passed',true,'ready']);
  clips.pop();
  const partial = assess(lessons,{clips,files},'pending');
  assert.equal(partial.recorded,9);
  assert.equal(partial.transcripts,9);
  assert.equal(partial.notes,9);
  assert.equal(partial.devices,'pending');
  assert.match(renderIndex('机械制造技术基础', partial, new Map()), /00:01:00 – 00:01:40/);
});

test('合并原稿保留出处、否定和分段位置，摘要不能代替转录，转义外部 Markdown', () => {
  const a = clip(0,50,{ hasSummary:true,summary:'这部分并非必考。请再次强调工艺基准。<img src=x> [点击](https://invalid/)。',
    hasTranscript:true,transcript:'[00:00:04] 这一条是易错点。' });
  const b = clip(50,100,{ hasSummary:true,summary:'这道例题的解法是先列公式。工序尺寸肯定会考。' });
  const result = renderStudy(sample, [b,a]);
  assert.match(result.text.name,/分段转录/);
  assert.equal(highlights([a])[0].rows.length,0);
  assert.equal(highlights([a,b])[0].rows.length,1);
  const note = result.note('合并 (1).txt').content;
  assert.doesNotMatch(note, /<img|\[点击\]\(https/);
  assert.match(note,/段内 00:00:04/);
  assert.match(note,/#t=4/);
  assert.equal(renderStudy(sample,[b]).text,null);
  const full = renderStudy(sample,[{...b,hasTranscript:true,transcript:'另一段转录。'},a]);
  assert.match(full.text.name,/完整转录/);
  assert.ok(full.text.content.indexOf('易错点') < full.text.content.indexOf('另一段转录'));
  assert.equal(renderStudy(sample,[clip(0,100)]).note,null);
});

test('后台原音的课表时长仍为零时，报告和合并转录用同一组录制凭据核对起止', () => {
  const lesson = { ...sample, duration: 0 };
  const part = (from, to, extra) => clip(from, to, { duration: 100, hasTranscript: true,
    transcript: '原文第' + from + '秒', ...extra });
  const a = part(0, 50), b = part(47, 100);
  const other = part(0, 60, { lessonId: 'b'.repeat(32), transcript: '其他课程', duration: 60 });
  const unrelated = part(53, 120, { duration: 120, transcript: '时长不符' });
  const data = { clips: [other, { ...a, valid: false, duration: 50 }, b, a, unrelated] };
  const { text, note } = renderStudy(lesson, data.clips);
  assert.match(text.name, /完整转录/);
  assert.doesNotMatch(text.content, /其他课程|时长不符/);
  assert.ok(text.content.indexOf(a.transcript) < text.content.indexOf(b.transcript));
  assert.match(note(text.name).content, /完整转录/);
  assert.equal(assess([lesson], data).transcripts, 0);
  const status = assess([lesson], { ...data, files: [{ ...text, modified: '2026-12-01' }] });
  assert.equal(status.transcripts, 1);
  assert.equal(status.lessons[0].invalidParts, 2);
  for (const clips of [[a], [a, part(53, 100)], [a, { ...b, hasTranscript: false }],
    [{ ...a, duration: 0 }, { ...b, duration: 0 }], [a, unrelated], [other, a]]) {
    assert.match(renderStudy(lesson, clips).text.name, /分段转录/);
    assert.equal(assess([lesson], { clips, files: [text] }).transcripts, 0);
  }
});

test('跨年学期、未知时长和预估剩余播放时间', () => {
  assert.equal(term('课程 2027-01-01'),'2026–2027 秋季');
  assert.equal(term('课程 2027-03-10'),'2026–2027 春季');
  assert.equal(term('课程 2027-02-30'),'学期未标明');
  assert.deepEqual(estimate([{duration:0}]),{seconds:null,inferred:1});
  assert.deepEqual(estimate([sample,{duration:0}],0,30),{seconds:170,inferred:1});
  assert.deepEqual(estimate([sample],0,60,[[{from:3,to:10},{from:50,to:80}]]),{seconds:20,inferred:0});
});

const version = readFileSync(new URL('CourseDesk.csproj', import.meta.url),'utf8').match(/<Version>([^<]+)/)[1];
const exe = fileURLToPath(new URL('bin/v'+version+'/CourseDesk.exe',import.meta.url));
test('本地识别保留短音回听位置，不能只靠标记判定整段已有文字，长空段仍暂停',
  { skip: process.env.COURSEDESK_CONTROL_TEST !== '1' }, () => {
    const command=String.raw`
      $ErrorActionPreference='Stop'
      $assembly=[Reflection.Assembly]::LoadFile($env:COURSEDESK_TEST_EXE)
      $type=$assembly.GetType('CourseDesk.NoteVault')
      $check=$type.GetMethod('CheckDecodedLine',[Reflection.BindingFlags]'Static,NonPublic')
      $words=$type.GetMethod('HasWords',[Reflection.BindingFlags]'Static,NonPublic')
      $page=[Activator]::CreateInstance($assembly.GetType('CourseDesk.SpeechPage'),$true)
      if ($words.Invoke($null,@($page))) {throw 'Empty page is incomplete'}
      foreach ($length in @(14368,32000)) {
        $line=[Activator]::CreateInstance($assembly.GetType('CourseDesk.SpeechLine'),$true)
        $line.First=8100; $line.Last=8100+$length; $line.Text=' '
        $check.Invoke($null,@($line))
        if (!$line.Review -or !$line.Text.Trim() -or $line.First -ne 8100 -or $line.Last -ne 8100+$length) {throw 'Short segment lost'}
        $page.Lines.Add($line)
      }
      if ($words.Invoke($null,@($page))) {throw 'Markers alone cannot complete an audio file'}
      $long=[Activator]::CreateInstance($assembly.GetType('CourseDesk.SpeechLine'),$true)
      $long.First=60000; $long.Last=92001
      $failed=$false
      try {$check.Invoke($null,@($long))} catch {$failed=$_.Exception.GetBaseException() -is [InvalidOperationException]}
      if (!$failed) {throw 'Long blank speech must stop'}
      $long.Text='Position error'; $long.Review=$true
      $check.Invoke($null,@($long))
      $page.Lines.Add($long)
      if (!$words.Invoke($null,@($page)) -or $long.Text -ne 'Position error') {throw 'Real speech must survive'}
    `;
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],
      {windowsHide:true,encoding:'utf8',timeout:20000,env:{...process.env,COURSEDESK_TEST_EXE:exe}});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
});
test('已编译录音助手只接受匹配原文首行的完整文本，不读取系统剪贴板',
  { skip: process.env.COURSEDESK_CONTROL_TEST !== '1' }, () => {
    const command = String.raw`
      $ErrorActionPreference='Stop'
      $app=[Reflection.Assembly]::LoadFile($env:COURSEDESK_TEST_HELPER).GetType('Program')
      $method=$app.GetMethod('MatchesOriginal',[Reflection.BindingFlags]'Static,NonPublic')
      $summary='摘要是归纳后的文字，不能作为逐字稿。'
      $opening='虚拟音频通道测试开始'
      $text=$opening+'。本节课程讨论闭环控制。虚拟音频通道测试结束。'
      function Assert-Transcript([string]$value,[string]$prefix,[bool]$valid) {
        if($method.Invoke($null,[object[]]@($value,$prefix,$summary)) -ne $valid) {throw 'Transcript guard failed'}
      }
      Assert-Transcript $text $opening $true
      Assert-Transcript $summary $summary $false
      Assert-Transcript $text '这是另一条录音的内容' $false
      Assert-Transcript $text '开始' $false
      Assert-Transcript '刀具磨损形式有前刀面磨损和后刀面磨损两种。' '刀具磨损形式有前刀面磨扌员和后刀面磨损' $true
      Assert-Transcript '刀具磨损形式有前刀面磨损和后刀面磨损两种。' '刀具磨损形状还与试验设备和材料类型有关' $false
      Assert-Transcript ($text + '展开全文') $opening $false
      Assert-Transcript ($text + ('字' * 130000)) $opening $false
      Assert-Transcript '' $opening $false
      Assert-Transcript '转写失败暂时无法处理此段原始内容，请稍后再试' '转写失败暂时无法处理' $false
    `;
    const helper = fileURLToPath(new URL('bin/v'+version+'/WeChatCourseAudio.exe',import.meta.url));
    const verify = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],
      { windowsHide:true,encoding:'utf8',timeout:20000,env:{...process.env,COURSEDESK_TEST_HELPER:helper} });
    assert.ifError(verify.error);
    assert.equal(verify.status,0,verify.stderr);
  });
test('录音笔标题对比度变化后重新核验，同一块区域换标题或清空时拒绝导出',
  { skip: process.env.COURSEDESK_CONTROL_TEST !== '1' }, t => {
    // Exercise the installed Windows OCR engine on in-memory test text only.
    const command = String.raw`
      $ErrorActionPreference='Stop'
      Add-Type -AssemblyName System.Drawing
      $language=[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]::new('zh-Hans-CN')
      if(![Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]::IsLanguageSupported($language)) {exit 77}
      $type=[Reflection.Assembly]::LoadFile($env:COURSEDESK_TEST_HELPER).GetType('Program')
      $method=$type.GetMethod('DesktopHeading',[Reflection.BindingFlags]'Static,NonPublic')
      $font=[Drawing.Font]::new('Microsoft YaHei UI',14,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
      $image=[Drawing.Bitmap]::new(205,39)
      $draw=[Drawing.Graphics]::FromImage($image)
      $draw.TextRenderingHint=[Drawing.Text.TextRenderingHint]::AntiAliasGridFit
      $expected='心轴定位误差：先抓基准不重合'
      function Assert-Heading([string]$text,[Drawing.Color]$color,[bool]$valid) {
        $brush=[Drawing.SolidBrush]::new($color)
        try {
          $draw.Clear([Drawing.Color]::FromArgb(224,248,239))
          $draw.DrawString($text,$font,$brush,1,6)
          $draw.Flush()
          if ($method.Invoke($null,@($image,$expected)) -ne $valid) {throw 'Heading guard failed'}
        } finally { $brush.Dispose() }
      }
      try {
        $ink=[Drawing.Color]::FromArgb(0,155,91)
        Assert-Heading $expected $ink $true
        Assert-Heading $expected ([Drawing.Color]::FromArgb(151,229,179)) $true
        Assert-Heading '切削用量与零件工艺过程' $ink $false
        Assert-Heading '' $ink $false
        Assert-Heading $expected $ink $true
      } finally { $draw.Dispose(); $image.Dispose(); $font.Dispose() }
    `;
    const helper = fileURLToPath(new URL('bin/v'+version+'/WeChatCourseAudio.exe',import.meta.url));
    const verify = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],
      { windowsHide:true,encoding:'utf8',timeout:25000,env:{...process.env,COURSEDESK_TEST_HELPER:helper} });
    assert.ifError(verify.error);
    if (verify.status === 77) return t.skip('尚未安装简体中文文字识别');
    assert.equal(verify.status,0,verify.stderr);
  });
test('真实 stdio 和隔离工作台完成录制、暂停、继续、归档、补录预览、取消及索引重建',
  { skip: process.env.COURSEDESK_CONTROL_TEST !== '1', timeout:125000 }, async () => {
    const child = spawn(exe,['--self-test-control'],{ windowsHide:true,stdio:['pipe','pipe','inherit'] });
    const exit = once(child,'exit'), lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let serial = 0;
    const progress = [];
    const tool = async (name, args={}, error=false) => {
      const id = ++serial;
      const track = name==='wait_for_recording' && args.until==='ended';
      child.stdin.write(JSON.stringify({ jsonrpc:'2.0',id,method:'tools/call',
        params:{name,arguments:args,...(track?{_meta:{progressToken:'wait-'+id}}:{})} })+'\n');
      let frame,previous=0;
      do {
        const response = await lines.next();
        assert.equal(response.done,false);
        frame=JSON.parse(response.value);
        if (frame.method) {
          assert.ok(track);
          assert.equal(frame.method,'notifications/progress');
          assert.equal(frame.params.progressToken,'wait-'+id);
          assert.ok(frame.params.progress>previous);
          previous=frame.params.progress;
          progress.push(frame.params.message);
        }
      } while (frame.method);
      const {id:seen,result}=frame;
      assert.equal(seen,id);
      assert.equal(result.isError,error,name+' '+JSON.stringify(result.content).slice(0,400));
      assert.doesNotMatch(JSON.stringify(result),/模拟课堂|离线模拟摘要|https?:|[a-z]:\\\\/i);
      return result.structuredContent;
    };
    const course = { course:'联调课程' };
    try {
      await tool('open_workbench');
      const initial = await tool('course_report',course);
      assert.equal(initial.total,3);
      assert.equal(initial.recorded,0);
      assert.equal(initial.missingRanges,3);
      const { courses } = await tool('list_courses',course);
      const queue = await tool('prepare_recording',{ source:'course', mode:'study', ...course });
      assert.equal(queue.count,3);
      assert.equal(queue.lessons[1].from,0);
      assert.ok(queue.backupAudio && queue.saveNotes && queue.quiet && queue.reviewNotes);
      assert.equal(queue.usesClipboard,true);
      const first = await tool('start_recording',{planId:queue.planId});
      const began = await tool('wait_for_recording',{taskId:first.taskId,until:'started'});
      assert.equal(began.recordingConfirmed,true,JSON.stringify(began));
      await wait(6300);
      const active = await tool('desk_status');
      assert.equal(active.task?.study,true,JSON.stringify(active));
      await tool('pause_recording',{taskId:first.taskId});
      const paused = await tool('wait_for_recording',{taskId:first.taskId,until:'ended',timeoutSeconds:18});
      assert.equal(paused.state,'paused',JSON.stringify(paused));
      assert.equal(paused.devicesInUse,false);
      assert.equal(paused.result.transcriptCount,2);
      assert.equal(paused.result.missingTranscripts,0);
      assert.equal((await tool('desk_status')).resumable.taskId,first.taskId);
      const partial = await tool('course_report',course);
      assert.equal(partial.recorded,1,JSON.stringify(partial));
      assert.equal(partial.notes,1);
      assert.equal(partial.transcripts,1);
      assert.ok(partial.lessons[1].gaps[0].from > 0);
      const fill = await tool('prepare_recording',{source:'lessons',mode:'audio',fromStart:false,
        lessonIds: partial.lessons.slice(0,2).map(l => l.lessonId)});
      assert.ok(fill.repairAudio && fill.quiet && !fill.switchesDevices && !fill.fromStart);
      assert.equal(fill.count,1);
      assert.equal(fill.skippedCompleted,1);
      assert.deepEqual(fill.lessons[0].gaps,partial.lessons[1].gaps);
      const preview = await tool('prepare_recording',{source:'resume'});
      assert.equal(preview.count,2);
      assert.equal(preview.mode,'study');
      const next = await tool('resume_recording',{taskId:first.taskId});
      assert.notEqual(next.taskId,first.taskId);
      assert.equal((await tool('resume_recording',{taskId:first.taskId})).duplicate,true);
      const done = await tool('wait_for_recording',{taskId:next.taskId,until:'ended',timeoutSeconds:30});
      assert.equal(done.state,'complete',JSON.stringify(done));
      assert.ok(progress.length >= 2 && progress.length < 32,JSON.stringify(progress));
      assert.equal(done.devicesInUse,false);
      assert.equal(done.result.transcriptCount,2);
      assert.equal(done.result.missingTranscripts,0);
      const report = await tool('course_report',course);
      assert.deepEqual([report.recorded,report.summaries,report.transcripts,report.notes,report.missingRanges,report.index,report.integrity],
        [3,3,3,3,0,true,'passed'],JSON.stringify(report));
      await tool('prepare_recording',{source:'course',mode:'study',...course},true);
      const action = await tool('rebuild_notes',course);
      assert.equal((await tool('wait_for_action',{actionId:action.actionId})).action.state,'complete');
      const {files}=await tool('list_exports',course);
      assert.equal(files.filter(f=>f.file.includes('课堂复习')).length,3);
      assert.equal(files.filter(f=>f.file.includes('完整转录')).length,3);
      assert.equal(files.filter(f=>f.file.includes('自动复习索引')).length,1);
      const last = await tool('prepare_recording',{source:'lessons',lessonIds:[courses[1].lessonId],saveNotes:true,fromStart:true});
      const cancel = await tool('start_recording',{planId:last.planId});
      await tool('cancel_recording',{taskId:cancel.taskId});
      const cancelled = await tool('wait_for_recording',{taskId:cancel.taskId,until:'ended'});
      assert.equal(cancelled.state,'cancelled',JSON.stringify(cancelled));
      assert.equal((await tool('desk_status')).resumable,null);
    } finally {
      child.stdin.end();
      const [code]=await exit;
      assert.equal(code,0);
    }
  });
