import { term, time, estimate } from './study.js?v=0.4.0.19';
import { resumableTask, taskArchive } from './workflow.js?v=0.4.0.19';
import { transcriptSearch } from './transcript-search.js?v=0.4.0.19';
import { words } from './local-queue.js?v=0.4.0.19';

const $ = id => document.getElementById(id);
const el = (tag, text = '', style = '') => {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (style) element.className = style;
  return element;
};
const action = (text, call, style = 'secondary') => {
  const control = el('button', text, style);
  control.type = 'button';
  control.onclick = async () => {
    if (control.disabled) return;
    control.disabled = true;
    try { await call(); } finally { control.disabled = false; }
  };
  return control;
};
const row = (title, detail, ...buttons) => {
  const line = el('div', '', 'line');
  const label = el('div');
  label.append(el('strong', title));
  if (detail) label.append(el('p', detail));
  line.append(label, ...buttons);
  return line;
};
const heading = (text, ...controls) => {
  const head = el('div', '', 'studyTitle');
  head.append(el('h2', text), ...controls);
  return head;
};
const panel = () => el('div', '', 'panel');
const hint = text => el('p', text, 'tip');
const display = {
  active:'上次中断', failed:'录制中断', paused:'已暂停', stopped:'已结束', cancelled:'已取消', complete:'已完成',
  preparing:'核对课次', opening:'打开回放', starting:'等待微信录音', playing:'正在录音', recovering:'恢复回放',
  finishing:'等待微信整理', writing:'写入文件', saved:'本段已保存', deferred:'已保存音频', reopening:'重新打开',
  organizing:'生成复习索引', interrupted:'上次中断', ready:'无待恢复设备', pending:'设备待恢复', inUse:'设备使用中', unknown:'设备状态待核对'
};
const gapText = list => list.slice(0,3).map(g => time(g.from) + ' 至 ' + (g.to == null ? '结尾' : time(g.to))).join('、') +
  (list.length > 3 ? ' 等 ' + list.length + ' 处' : '');
const dateLabel = ts => new Date(ts).toLocaleString('zh-CN', {hour12:false,dateStyle:'short',timeStyle:'short'});
const pageNames = { courses:'课程库', tasks:'录制任务', notes:'笔记库' };

export function learningPages(api) {
  const root = $('learning');
  const search = transcriptSearch(api);
  let generation = 0, cohort, filter = '', current = [], selection = new Set(), picked = false;
  let taskLine, taskDetail, taskBar, lastTask, planBlocked = false;
  const state = () => api.state();
  const wrap = fn => async () => {
    try { await fn(); } catch (error) { api.notice(error.message, true); }
  };
  const select = (value, label, options, changed) => {
    const list = el('select');
    list.setAttribute('aria-label',label);
    for (const [key,text] of options) {
      const option = el('option',text);
      option.value = key;
      list.append(option);
    }
    list.value = value;
    list.onchange = () => changed(list.value);
    return list;
  };
  function groups() {
    return [...api.groups()].map(([key,items]) => {
      const first = items[0];
      return { key, items, title:first.group, term:term(first.title), last:Math.max(...items.map(i=>i.updated || 0)) };
    }).sort((a,b)=>b.last-a.last || a.title.localeCompare(b.title,'zh-CN'));
  }
  function renderCourses(list) {
    const terms = [...new Set(list.map(i=>i.term))].sort().reverse();
    if (!terms.includes(filter)) filter = '';
    const controls = select(filter,'按学期筛选',[['','全部学期'], ...terms.map(t=>[t,t])], value => {
      filter = value;
      cohort = undefined;
      refresh();
    });
    root.append(heading('我的课程', controls));
    const container = panel();
    root.append(container);
    for (const course of list.filter(i => !filter || i.term === filter)) {
      const subtitle = [course.term, course.items.length + ' 讲', course.items.filter(i=>i.done).length + ' 讲已听完'].join(' · ');
      const setCourse = () => { cohort = course.key; picked = false; refresh(); };
      const details = action(course.title, setCourse, 'courseName');
      details.append(el('small',subtitle));
      const line = el('div','','courseLine');
      line.append(details, action('选择课次', setCourse));
      container.append(line);
    }
    root.append(hint('学期按授课日期归类。左侧可按课名、简称或日期检索。点击课程查看音频覆盖范围。'));
  }
  function showStats(report) {
    const stats = el('div','','studyStats');
    const pairs = [['录制完成',report.recorded + ' / ' + report.total], ['微信摘要',report.summaries + ' 讲'],
      ['完整转录',report.transcripts + ' 讲'],['课堂笔记',report.notes + ' 讲']];
    for (const [label,value] of pairs) {
      const metric = el('div');
      metric.append(el('small', label), el('b',value));
      stats.append(metric);
    }
    root.append(stats);
    root.append(hint('按原音覆盖核对　微信原文 '+report.wechatTranscripts+' 讲　·　本地稿 '+
      report.localTranscripts+' 讲　·　有音频待补稿 '+report.localPending+' 段'));
    const integrity = report.integrity === 'passed' ? '音频检查通过' : report.integrity === 'review' ? '音频需回听核对' :
      '待录 ' + report.missingRanges + ' 处' + (report.unknownDuration ? '（含 ' + report.unknownDuration + ' 讲待取时长）' : '');
    root.append(hint([integrity, report.index ? '已有复习索引' : '索引待生成',display[report.devices] || display.unknown].join('　·　')));
    if (report.unassignedAudio) root.append(hint('还有 ' + report.unassignedAudio + ' 份音频缺少课次或时间凭据，未计入已录区间。'));
    if (report.issues.length) root.append(hint('部分录制记录读取失败。请核对笔记库内的文件后再录制。'));
  }
  function localTools(course,result) {
    const valid=result.data.clips.filter(c=>c.valid);
    const box=panel(),list=el('div','','localTools');
    const stored='vocab.'+course.key;
    const dict=el('details','','speechWords'), summary=el('summary','专业词表 · 可选');
    const vocab=el('textarea');vocab.rows=2;vocab.value=api.preference(stored)||'';
    vocab.setAttribute('aria-label','本课专业词表');
    vocab.placeholder='输入本课术语，用逗号分隔，例如 闭环控制、霍尔传感器、采样频率';
    const saveWords=()=>{
      const value=words(vocab.value);
      api.savePreference(stored,value);return value;
    };
    dict.append(summary,vocab,el('small','已有进度按原词表继续。新任务最多使用 60 个词。'),
      action('保存词表',wrap(()=>{saveWords();api.notice('已保存本课的转写词表。');})));
    const scope=select('all','本地转写范围',[['all','整门课'],...result.lessons.map(l=>[l.lessonId,l.title])],()=>update());
    const enqueue=missing=>wrap(async()=>{
      result.verify();
      if (!api.speech.installed) return api.configure('model');
      const items=course.items.filter((_,i)=>scope.value==='all'||scope.value===result.lessons[i].lessonId);
      const answer=await api.speech.add(items,{missing,terms:saveWords()});
      if (answer.added || answer.jobId) api.show('tasks');
    });
    const fill=action('补缺失原文',enqueue(true),'primary'),all=action('生成独立本地稿',enqueue(false));
    fill.id='fillLocal';all.id='transcribeLocal';
    const label=el('p','','localCounts');
    function update(){
      const subset=valid.filter(c=>scope.value==='all'||scope.value===c.lessonId);
      const total=subset.filter(c=>!c.hasLocal).length;
      const missing=subset.filter(c=>!c.hasLocal&&!(c.hasWechat??c.hasTranscript)).length;
      fill.disabled=!missing;all.disabled=!total;
      label.textContent='有效 WAV '+subset.length+' 段，缺原文 '+missing+' 段，已有本地稿 '+(subset.length-total)+' 段。'+
        (subset.some(c=>c.localError)?' 有旧进度文件异常，请核对「本地转写」目录。':'');
    }
    const buttons=el('div','','speechActions');
    buttons.append(scope,fill,all);
    list.append(label,buttons,dict);box.append(list);
    root.append(heading('已有录音 · 本地转写',action(api.speech.installed?'管理模型':'安装模型',()=>api.configure('model'))),box,
      hint('补稿只读取没有原文的录音。独立本地稿也会转写已有微信原文的录音，两份分别保留。两种操作都不会重新录课。'));
    update();
    return saveWords;
  }
  function renderDetail(course, result) {
    const { report } = result;
    showStats(report);
    const pending = report.lessons.filter(lesson=>!lesson.recordingComplete);
    const settings = panel();
    const canLocal=course.items.every(r=>r.url.startsWith('https://look.tongji.edu.cn/livingroom?'));
    const choices=[['study','微信转写'],['hybrid','微信优先 · 本地补稿']];
    if (canLocal) choices.push(['local','独立本地转写']);
    const remembered=api.preference('recordMode.'+course.key);
    const mode=select(choices.some(([k])=>k===remembered)?remembered:'study','转写方式',choices,value=>{
      api.savePreference('recordMode.'+course.key,value);count();
    });
    mode.id='studyMode';
    let saveWords;
    const include=el('input'),previous=el('label','','line includeOriginal'),previousLabel=el('span');
    include.type='checkbox';include.id='includeExisting';previous.append(include,previousLabel);
    const launch = action('开始整理',wrap(async () => {
      if (planBlocked || state().task) return;
      const entries = current.filter(i=>selection.has(i.item.url));
      if (!entries.length) return;
      planBlocked = true;
      try {
        const items = entries.map(i=>i.item);
        if (mode.value!=='study') {
          saveWords();
          if (!api.speech.installed) return api.configure('model');
        }
        if (mode.value!=='study' && !previous.hidden && include.checked) {
          result.verify();
          await api.speech.add(course.items,{automatic:true,missing:mode.value==='hybrid',terms:saveWords()});
        }
        await api.launch(items,null,mode.value);
      } finally { planBlocked = false; }
    }),'primary');
    launch.id = 'startStudy';
    const setup = row('后台静音 · 缺失区间才录制','选择转写方式',mode,launch);
    setup.classList.add('captureSetup');
    settings.append(setup,previous);
    const statusLine = hint('');
    root.append(settings, statusLine);
    const table = panel(), all = action('所有未完成', () => {
      picked = false;
      paint();
    });
    all.id = 'chooseMissing';
    const only = action('清空', () => { picked = true; selection.clear(); paint(); });
    const reverse = action('反向排序', () => { current.reverse(); paint(); });
    root.append(heading('录制范围', all, only, reverse),table);
    const getStatus = item => item.recordingComplete ? item.warnings ? '已录完 · 有静音段需核对' : '已录完' :
      item.verifiedParts ? '补录 ' + gapText(item.gaps) : '待录制';
    current = course.items.map((item,i)=>({ item, report:report.lessons[i] }));
    if (picked) selection = new Set([...selection].filter(url=>current.some(i=>i.item.url===url && !i.report.recordingComplete)));
    function count() {
      const chosen = current.filter(i=>selection.has(i.item.url));
      const duration = estimate(chosen.map(r=>r.report),0,0,chosen.map(r=>r.report.gaps));
      const eta = !chosen.length ? '' : duration.seconds == null ? '　·　打开回放后估算时长' :
        '　·　预计播放 ' + time(duration.seconds) + (duration.inferred ? '（含估算）' : '') + '，另计转写时间';
      setup.querySelector('p').textContent=mode.value==='local' ?
        '同济回放独立保存 WAV，每段约 30 分钟。按讲排队转写，生成复习索引。不调用微信，不切换声卡。':
        '每 30 分钟保存 WAV 和微信笔记。'+(state().copyOriginal?'复制原文会替换剪贴板。':'已关闭微信原文导出。')+
        (mode.value==='hybrid'?'本地自动补缺失的原文。':'同济回放在微信不可用时优先保留音频。');
      const old=result.data.clips.filter(c=>c.valid && !c.hasLocal && (mode.value==='local'||!c.hasWechat));
      previous.hidden=mode.value==='study'||!chosen.length||!old.length;
      previousLabel.textContent='同时'+(mode.value==='local'?'转写':'补稿')+'整门课已有的 '+old.length+' 段录音，包括已录完的课次。保留微信稿。';
      statusLine.textContent = '选择 ' + chosen.length + ' / ' + pending.length + ' 讲未完成课次' + eta;
      launch.disabled = !chosen.length || !!report.issues.length;
      launch.textContent = !pending.length ? '音频已齐' : mode.value!=='study'&&!api.speech.installed?'安装模型':'开始整理';
    }
    function paint() {
      table.replaceChildren();
      if (!picked) selection = new Set(current.filter(i=>!i.report.recordingComplete).map(i=>i.item.url));
      for (const [i,entry] of current.entries()) {
        const { item, report:info } = entry;
        const line = el('div','','studyLesson');
        const label = el('label'), check = el('input');
        check.type = 'checkbox';
        check.disabled = info.recordingComplete;
        check.checked = selection.has(item.url);
        check.onchange = () => {
          picked = true;
          if (check.checked) selection.add(item.url); else selection.delete(item.url);
          count();
        };
        const description = el('span');
        description.append(el('b', item.title.replace(course.title,'').trim() || item.title),
          el('small', [getStatus(info),info.duration ? time(info.duration) : '', info.verifiedParts && !info.transcript ? '转录未齐' : ''].filter(Boolean).join(' · ')));
        if (info.recordingComplete) description.className = 'recorded';
        label.append(check,description);
        line.append(label);
        const launchItem = action('回放', () => api.openLesson(item.url), 'minor');
        line.append(launchItem);
        for (const [offset, text, hint] of [[-1,'↑','上移'],[1,'↓','下移']]) {
          const move = action(text, () => {
            current.splice(i,1);
            current.splice(i+offset,0,entry);
            paint();
            table.children[i+offset]?.querySelectorAll('button')[offset < 0 ? 1 : 2]?.focus();
          }, 'minor');
          move.title = hint;
          move.setAttribute('aria-label',hint+' '+item.title);
          move.disabled = i+offset < 0 || i+offset >= current.length;
          line.append(move);
        }
        table.append(line);
      }
      count();
    }
    paint();
    if (pending.length && result.data.clips.some(c=>c.valid)) {
      const jump=action('已有录音 · 补稿与词表',()=>{
        root.querySelector('.localTools').parentElement.previousElementSibling.scrollIntoView({block:'start'});
      });
      jump.id='showLocalTools';
      const shortcuts=el('div','','localShortcuts');shortcuts.append(jump,action('搜索与回听',()=>api.show('notes')));
      statusLine.after(shortcuts);
    }
    const extended=el('div','','studyTitle');
    extended.append(hint('微信录音会临时使用虚拟声卡。'+(!canLocal?'此平台请先用微信录制保存 WAV。':'')),action('搜索与回听',()=>api.show('notes')));
    if (!root.querySelector('#showLocalTools')) root.append(extended);
    saveWords=localTools(course,result);
    if (!pending.length) {
      const localBox=root.querySelector('.localTools').parentElement;
      const first=localBox.previousElementSibling,foot=localBox.nextElementSibling;
      settings.before(first,localBox,foot);
    }
  }
  function renderNotes(course, result) {
    const { data, folder, report } = result;
    showStats(report);
    search.render(root,result);
    localTools(course,result);
    const actions = panel();
    const regenerate = action('重新整理',wrap(async () => {
      if (state().task || planBlocked) return;
      planBlocked = true;
      try {
        await api.study.rebuild(course.items);
        await refresh();
        api.notice('已按现有材料更新复习索引，未取得原文的片段仍会显示待补。');
      } finally { planBlocked = false; }
    }));
    regenerate.disabled = !data.clips.some(c=>c.valid);
    actions.append(row('课堂复习与原文', '从已有文字提取必考点依据、反复强调的知识点和易错点。', regenerate,
      action('打开文件夹',wrap(api.openFolder))));
    root.append(actions);
    const ordered = ['复习笔记','转录原文','微信草稿'];
    if (!data.files.length) { root.append(hint('这门课程还没有笔记。已录音的课次可在取得原文后继续整理。')); return; }
    for (const group of ordered) {
      const files = data.files.filter(file=>file.group===group && file.id);
      if (!files.length) continue;
      const list = panel();
      root.append(heading(group),list);
      for (const file of files) {
        const show = action(file.name,wrap(async () => {
          const stamp = generation;
          result.verify();
          const text = await api.call('readStudy',{ folder,group,name:file.name,fileId:file.id });
          if (stamp !== generation) return;
          search.silence();
          root.replaceChildren(heading(group,action('返回列表', refresh)));
          const reader = el('article','','studyReader');
          reader.append(el('h3',file.name));
          const body = el('pre',text);
          reader.append(body);
          root.append(reader);
          $('stage').scrollTop = 0;
        }),'noteFile');
        show.append(el('small',dateLabel(Date.parse(file.modified))));
        list.append(show);
      }
    }
  }
  function drawSpeech() {
    const slot=$('speechTask');
    if (!slot || state().view!=='tasks') return;
    const s=api.speech.detail;
    slot.replaceChildren();
    if (!s.jobId) {
      slot.append(row('没有本地转写任务','从课程库选择已有的 WAV，可离线批量补稿。',action('查看课程',()=>api.show('courses'))));
      return;
    }
    const operate=(text,name)=>action(text,wrap(()=>api.speech.control(name,s.jobId)),name==='resume'?'primary':'secondary');
    const buttons=[];
    if (s.phase==='running') buttons.push(operate('暂停转写','pause'));
    if (s.phase==='paused') buttons.push(operate('继续转写','resume'));
    if (['paused','running'].includes(s.phase)) buttons.push(operate('取消队列','cancel'));
    if (s.phase==='complete') buttons.push(action('查看笔记',()=>api.show('notes'),'primary'));
    const title=({running:'转写中',paused:'已暂停',stopping:'正在保存',complete:'已完成',cancelled:'已取消'})[s.phase];
    const detail=['已完成 '+s.completed+' 份',s.pending?'队列剩余 '+s.pending+' 份':'',s.duration?time(s.seconds)+' / '+time(s.duration):'',
      s.segments? s.segments+' 段已保存':'',s.workers===2?'双路识别':'',s.review?s.review+' 段需回听':'',s.message].filter(Boolean).join(' · ');
    const item=row([title,s.title].filter(Boolean).join('　'),detail,...buttons);
    if(s.pending){
      const bar=el('progress');bar.max=s.completed+s.pending;bar.value=s.completed+(s.duration?s.seconds/s.duration:0);
      bar.setAttribute('aria-label','本地转写总进度');item.firstChild.append(bar);
    }
    slot.append(item);
  }
  api.speech.listen(drawSpeech);
  function progress() {
    const { task, view } = state();
    $('viewTask').hidden = !task || view === 'tasks';
    $('pauseTask').hidden = !task?.record || !task.save || task.graceful || task.signal.aborted || task.stage === 'organizing';
    if (view !== 'tasks') return;
    if (task !== lastTask || task && !taskLine) { renderTasks(); return; }
    if (!task) return;
    const item = task.entries?.[(task.index || 1)-1];
    taskLine.textContent = (task.index || 1)+' / '+(task.total || '–')+'　'+(item?.title || '核对课程');
    const remaining = task.estimate?.seconds;
    const cancel = taskLine.closest('.line').querySelector('button');
    cancel.hidden = !!task.graceful || task.stage === 'organizing' || task.signal.aborted;
    taskDetail.textContent = [display[task.stage] || '处理中', task.part ? '第 ' + task.part + ' 段' : '',
      task.duration && Number.isFinite(task.position) ? time(task.position) + ' / ' + time(task.duration) : '',
      remaining ? '预计还需播放 ' + time(remaining) : '', task.graceful ? '保存后退出' : ''].filter(Boolean).join(' · ');
    taskBar.value = task.stage==='organizing' ? 1 :
      Math.min(1, Math.max(0, ((task.index||1) - 1 + ((task.position||0)/(task.duration||1))) / (task.total||1)));
    for (const [i, child] of [...root.querySelectorAll('.waitingRow')].entries()) {
      child.lastChild.textContent = i < task.index - 1 ? '已处理' : i === (task.index || 1) - 1 ? '当前' : '等待';
    }
  }
  function renderTasks() {
    const { task, history, courses } = state();
    lastTask = task;
    root.replaceChildren(heading('录制任务'));
    const pane = panel();
    root.append(pane);
    const speechPanel=panel();speechPanel.id='speechTask';
    root.append(heading('本地转写'),speechPanel);
    drawSpeech();
    taskLine = null;
    if (task) {
      const line = row('正在处理', '准备中', action('取消任务',wrap(()=>api.stop('cancel_recording'))));
      taskLine = line.querySelector('strong');
      taskDetail = line.querySelector('p');
      taskBar = el('progress');
      taskBar.max = 1;
      taskBar.setAttribute('aria-label','整组任务进度');
      line.firstChild.append(taskBar);
      pane.append(line);
      const waiting = panel();
      root.append(heading('播放顺序'),waiting);
      (task.entries || []).forEach((item,index)=>{
        const text = el('div','','waitingRow');
        text.append(el('span',(index+1)+'. '+item.title),el('small'));
        waiting.append(text);
      });
      progress();
      return;
    }
    const last = resumableTask(history,courses);
    if (last) {
      const details = JSON.parse(history);
      const title = courses.get(details.urls[details.index])?.title || '上次录制';
      const cancel = action('取消任务', wrap(()=>{ api.cancelPending(last.taskId); renderTasks(); }));
      pane.append(row(title, [display[last.outcome],'余下 ' + last.remaining + ' 讲',last.outcome==='failed' ? details.reason : ''].filter(Boolean).join(' · '),
        action(last.outcome==='failed'?'重试':'继续',wrap(()=>api.resume(last.taskId)),'primary'),cancel));
    } else pane.append(row('当前没有录制任务','选择课程后，可以一次整理所有未完成的课次。',action('查看课程',()=>api.show('courses'))));
    const previous = taskArchive(api.preference('taskArchive'));
    if (!previous.length) return;
    const past = panel();
    root.append(heading('最近任务'),past);
    for (const entry of previous) {
      const detail = [dateLabel(entry.stamp), display[entry.outcome] || '未完成',entry.reason,
        entry.local ? '独立本地转写' : entry.autoLocal ? '微信优先 · 本地补稿' : entry.fallback ? '含独立音频' : '', entry.transcriptCount ? '已导出 ' + entry.transcriptCount + ' 段原文' : '',
        entry.missingTranscripts ? entry.missingTranscripts + ' 段原文待补' : '',entry.noteWarning ? '复习笔记待重试' : ''].filter(Boolean).join(' · ');
      past.append(row(entry.title || '录音', detail,el('small', (entry.index || 1) + ' / ' + (entry.total||1))));
    }
  }
  async function refresh() {
    search.silence();
    const stamp = ++generation;
    const { view, folder } = state();
    if (!pageNames[view]) return;
    if (view === 'tasks') return renderTasks();
    const list = groups();
    root.replaceChildren();
    if (!list.length) {
      const pane = panel();
      pane.append(row('从一门课开始', '在内置浏览器登录学校账号，识别课次后即可选择录制范围。', action('打开同济看课',api.school,'primary')));
      root.append(heading(pageNames[view]),pane);
      return;
    }
    let selected = list.find(c=>c.key===cohort);
    if (view === 'courses' && !selected) return renderCourses(list);
    selected ||= list[0];
    cohort = selected.key;
    const back = action('所有课程',()=>{ cohort = undefined; if (view==='notes') api.show('courses'); else refresh(); });
    const picker = select(cohort,'选择课程',list.map(c=>[c.key,c.title+' · '+c.items.length+' 讲']), key=>{
      cohort = key; picked = false; refresh();
    });
    root.append(heading(view==='courses'?'课次管理':'课程笔记',picker,back), el('h1',selected.title));
    if (!folder) {
      const pane = panel();
      pane.append(row('选择本地课程库','选定后将按课名和日期保存录音、转录和复习笔记。',action('选择文件夹',wrap(async () => {
        await api.choose();
        if (state().folder) refresh();
      }),'primary')));
      root.append(pane);
      return;
    }
    const message = hint('正在核对本地音频和笔记…');
    root.append(message);
    try {
      const data = await api.study.query(selected.items);
      if (stamp !== generation) return;
      message.remove();
      if (view === 'notes') renderNotes(selected, data);
      else renderDetail(selected, data);
    } catch (error) {
      if (stamp !== generation) return;
      message.textContent = error.message;
      root.append(action('重新核对', refresh));
    }
  }
  return {
    progress, refresh, silence:search.silence, get blocked() { return planBlocked; },
    transcribed(){
      if (state().view==='tasks') drawSpeech();
      else if (['notes','courses'].includes(state().view))
        api.notice('本地转写状态已更新。重新打开课程或笔记库查看最新文字。');
    },
    view(name) {
      root.hidden = !pageNames[name];
      for (const [key,id] of [['courses','coursesPage'],['tasks','tasksPage'],['notes','open']])
        $(id).setAttribute('aria-current',name===key?'page':'false');
      if (pageNames[name]) $('heading').textContent = pageNames[name];
      progress();
      refresh().catch(error=>api.notice(error.message,true));
    },
    course(key, selected = false) {
      cohort = key;
      picked = selected;
      selection = selected ? new Set(state().selected) : new Set();
      api.show('courses');
    },
    finished(task) {
      progress();
      if (task.study && task.entries?.length) {
        cohort = api.groupKey(task.entries[0]);
        picked = false;
        if (state().view==='tasks') refresh();
      }
    }
  };
}
