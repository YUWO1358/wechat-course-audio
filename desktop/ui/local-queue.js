import { lessonId, newId } from './desk-control.js?v=0.4.0.19';

const key = 'speechQueue.v1', progressKey = 'speechProgress.v1';
const identifier = value => typeof value==='string' && /^[0-9a-f]{32}$/.test(value);
const storageError='无法保存转写队列。请检查系统盘剩余空间和应用数据的写入权限。已写入的分段仍保留，可从课程库重新补稿。';
export function words(raw) {
  const items = [...new Set((raw || '').split(/[，,、；;\n\r]+/).map(s => s.trim()).filter(Boolean))];
  const terms = items.join(',');
  if (terms.length > 300 || items.length > 60 || items.some(s => s.length > 32 || /[\x00-\x1f]/.test(s)))
    throw new Error('专业词最多 60 个、共 300 字，每个词最多 32 字。');
  return terms;
}
export const eligible = (clip, missing) => clip.valid && !clip.hasLocal &&
  !(missing && (clip.hasWechat ?? clip.hasTranscript));
export function queued(raw) {
  try {
    const state = JSON.parse(raw);
    if (!identifier(state.jobId) || !identifier(state.home) ||
      !Array.isArray(state.items) || state.items.length > 500 ||
      !Number.isSafeInteger(state.finished) || state.finished < 0 ||
      state.finished > Number.MAX_SAFE_INTEGER - state.items.length) return null;
    const seen = new Set(), items = [];
    for (const {id,audio,missing,words:terms} of state.items) {
      if (!identifier(id) || !identifier(audio) || seen.has(audio) || typeof missing !== 'boolean' ||
        typeof terms !== 'string' || terms.length>300 || words(terms)!==terms) return null;
      seen.add(audio);
      items.push({id,audio,missing,words:terms});
    }
    return { jobId:state.jobId,home:state.home,items,finished:state.finished,
      review:Number.isSafeInteger(state.review) && state.review>=0 ? state.review : 0,
      phase: items.length ? 'paused' : state.phase === 'cancelled' ? 'cancelled' : 'complete',
      message:state.items.length ? '上次转写尚未结束，确认课程库后可继续。' : '' };
  } catch { return null; }
}

// Persist identities, not microphone state. A restart always requires an
// explicit resume. Each item is independently verified again before decoding.
export function speechQueue(api) {
  const saved=api.read(key);
  let state = queued(saved), running = null, changing = false, stopping = '';
  if (saved && !state) api.notice('上次转写队列的记录异常，已停止自动恢复。原有文件保留，请从课程库重新选择补稿。',true);
  let progress = null, model = {}, worker = false;
  // Only display committed progress belonging to the exact queue and WAV.
  // Decoding always resumes from the independently validated on-disk page.
  function reading(value) {
    if (!state?.items[0] || value?.audioId!==state.items[0].audio || !Number.isFinite(value.duration) ||
        !Number.isFinite(value.seconds) || value.seconds<0 || value.seconds>value.duration ||
        !Number.isSafeInteger(value.lines) || value.lines<0) return null;
    return {audioId:value.audioId,seconds:value.seconds,duration:value.duration,lines:value.lines,
      workers:value.workers===2?2:1};
  }
  try {
    const stored=JSON.parse(api.read(progressKey));
    if (stored?.jobId===state?.jobId) progress=reading(stored);
  } catch { /* A missing display cache does not invalidate the queue. */ }
  // Work must be committed before reporting that it was added, advanced or
  // cancelled. Never write a course title or a native error message to this log.
  function commit(next) {
    const {home,jobId,phase,items,finished,review}=next;
    try {
      if (api.save(key,JSON.stringify({home,jobId,phase,items,finished,review}))===false) throw new Error();
    } catch { throw new Error(storageError); }
    state=next;
  }
  const current = () => state && ({
    jobId:state.jobId, phase:state.phase, completed:state.finished, pending:state.items.length,
    current:state.items[0]?.id, seconds:progress?.seconds || 0, duration:progress?.duration || 0,
    segments:progress?.lines || 0, workers:progress?.workers || 0, review:state.review || 0
  });
  const listeners = new Set();
  const update = () => { for (const fn of listeners) fn(); api.changed(); };
  async function inspect() {
    model = (await api.call('speechStatus')) || { installed:false, busy:false };
    return model;
  }
  async function ready() {
    const status=await inspect();
    if (status.needsRepair) throw new Error('模型未通过校验。请在「下载与 AI 配置 → 本地模型」选择「检查并修复」或重新导入离线包。');
    if (!status.installed) throw new Error('请先打开「下载与 AI 配置」安装本地模型。');
    if (model.busy && model.operation !== 'transcribe') throw new Error('请等待模型操作完成。');
  }
  async function lookup(id) {
    const rows = Array.from(api.state().courses.values());
    const ids = await Promise.all(rows.map(r=>lessonId(r.url)));
    const match = rows[ids.indexOf(id)];
    if (!match || api.state().courses.get(match.url) !== match) throw new Error('找不到原课次。请先恢复课程库，再继续。');
    return match;
  }
  async function sameLibrary() {
    if (!api.state().folder || await lessonId(api.state().folder) !== state.home)
      throw new Error('当前笔记库与转写队列不符，请切回原目录，或取消旧队列。');
  }
  async function process() {
    try {
      while (state.items.length && !stopping) {
        const item = state.items[0];
        const row = await lookup(item.id);
        await sameLibrary();
        const { folder, lessons, data, verify } = await api.study.query([row]);
        const clip = data.clips.find(c=>c.lessonId===item.id && c.audioId===item.audio && c.valid);
        if (!clip) throw new Error('找不到原来的有效录音，请核对录制记录。');
        if (stopping) break;
        state.title=row.title;
        progress = { audioId:item.audio, seconds:clip.localSeconds || 0,duration:clip.audioSeconds,lines:clip.localSegments || 0 };
        update();
        if (eligible(clip,item.missing)) {
          worker = true;
          try {
            const res = await api.call('speechRecognize', { folder, lessons, audioId:item.audio,
              missingOnly:item.missing, terms:item.words, parallel:api.read('parallelSpeech')==='on' });
            state.review = (state.review || 0) + (res.review || 0);
          } finally { worker=false; }
        }
        if (stopping) break;
        // Only advance the queue after the searchable and review documents
        // were committed. Retrying a failed export won't redo recognition.
        verify();
        await sameLibrary();
        const group = api.groups().get(api.groupKey(row));
        if (!group) throw new Error('课程库已变化，请重新核对。');
        if (state.items[1]?.id !== item.id) await api.study.rebuild(group,item.id);
        commit({...state,items:state.items.slice(1),finished:state.finished+1});
        progress = null;
        update();
      }
    } catch (error) {
      if (!stopping) state.message = error.message || '转写失败，请检查原音和可用空间。';
    } finally {
      const drained=!state.items.length && !stopping && !state.message;
      try { await api.call('speechStop'); } catch { /* A failed worker is also closed by the host. */ }
      // A new recording can finish while we are releasing the recognizer.
      // In that case keep the newly appended work running.
      if (drained && state.items.length && !stopping) {
        running=null;
        start();
        return;
      }
      const phase=stopping==='cancel' ? 'cancelled' : state.items.length ? 'paused' : 'complete';
      const next={...state,phase,items:phase==='cancelled'?[]:state.items,message:stopping?'':state.message};
      try { commit(next); }
      catch {
        // The on-disk queue is still safe. A failed cancel must not appear to
        // have succeeded and then unexpectedly reappear after restarting.
        state.phase=state.items.length?'paused':'complete';
        state.message=storageError;
      }
      if (state.phase!=='paused') progress=null;
      stopping=''; running=null;
      update();
      if (state.message) api.notice('本地转写已暂停。'+state.message,true);
      else if (state.phase==='complete') api.notice('本地转写完成，可在「笔记库」搜索和回听。');
      api.finished();
    }
  }
  function start() {
    if (running || !state?.items.length || stopping) return;
    state.phase='running'; state.message='';
    running = Promise.resolve().then(process);
    update();
  }
  async function add(items, { missing=true, terms='', automatic=false, onlyAudio, beforeCommit }={}) {
    if (onlyAudio !== undefined && !identifier(onlyAudio)) throw new Error('新录音的文件标识无效。');
    if (changing || stopping || !items?.length) throw new Error('请稍后再添加转写任务。');
    changing = true;
    try {
      const vocabulary = words(terms);
      await ready();
      const root=api.state().folder;
      if (!root) throw new Error('请先选择本地课程库。');
      const home=await lessonId(root);
      if ((running || state?.items.length) && home!==state.home) throw new Error('请先处理上一个笔记库的转写队列。');
      const { data, lessons, verify } = await api.study.query(items);
      verify();
      beforeCommit?.();
      if (api.state().folder!==root || stopping) throw new Error('目录或队列发生变化，请重试。');
      const already = new Set(state?.items.map(i=>i.audio));
      const added = [];
      for (const l of lessons) {
        const clips = data.clips.filter(c=>c.lessonId===l.lessonId && (onlyAudio===undefined || c.audioId===onlyAudio) && eligible(c,missing) &&
          (!l.duration || !c.duration || Math.abs(l.duration-c.duration)<=2)).sort((a,b)=>a.from-b.from);
        for (const c of clips) {
          if (already.has(c.audioId)) continue;
          added.push({ id:l.lessonId,audio:c.audioId,missing,words:vocabulary });
          already.add(c.audioId);
        }
      }
      if (!added.length) {
        if (!automatic) api.notice('没有需要新转写的有效 WAV。已完成和已排队的录音已跳过。');
        return { added:0, jobId:state?.items.length ? state.jobId : null };
      }
      if (already.size>500) throw new Error('队列一次最多 500 份录音，请分批添加。');
      const base=!state?.items.length && !running
        ? { home,jobId:newId(),phase:'ready',items:[],finished:0,review:0 } : state;
      commit({...base,items:[...base.items,...added]});
      update();
      if (state.phase!=='paused') start();
      if (!automatic) api.notice('已加入 '+added.length+' 份录音。'+(state.phase==='paused'?'队列已暂停，点继续开始。':'可在录制任务中查看进度。'));
      return { added:added.length, jobId:state.jobId };
    } finally { changing=false; }
  }
  async function control(kind, id) {
    if (!state?.items.length || state.jobId!==id || changing || stopping) throw new Error('请核对当前转写任务。');
    if (kind==='resume') {
      if (running) return;
      changing=true;
      try { await sameLibrary(); await ready(); commit(state); start(); } finally { changing=false; }
      return;
    }
    if (!['pause','cancel'].includes(kind)) throw new Error('转写操作无效。');
    if (!running) {
      if (kind==='cancel') {
        commit({...state,items:[],phase:'cancelled',message:''});
        progress=null;update();
      }
      return;
    }
    stopping=kind; state.phase='stopping';update();
    if (worker) await api.call('speechStop');
  }
  return {
    ready,inspect,add,control,current,
    get parallel(){return api.read('parallelSpeech')==='on';},
    set parallel(on){api.save('parallelSpeech',on?'on':'off');},
    get installed(){return !!model.installed;},
    get busy(){return !!running || changing;},
    get detail(){return { ...current(), title:state?.title, message:state?.message };},
    listen(fn){listeners.add(fn);return ()=>listeners.delete(fn);},
    progress(value){
      const point=reading(value);
      if (!point || !running || !worker) return;
      progress=point;
      try { api.save(progressKey, JSON.stringify({jobId:state.jobId,...point})); }
      catch { /* The progress badge is optional. The actual transcript is committed on disk. */ }
      update();
    }
  };
}
