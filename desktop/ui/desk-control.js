// Only the trusted workbench imports this module. The transport never receives
// a course URL, vault path, authentication data or arbitrary WebView script.
import { lastRecording } from './history.js?v=0.4.0.19';

export const newId = () => crypto.randomUUID().replaceAll('-', '');
export async function lessonId(url) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return Array.from(new Uint8Array(bytes, 0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

const errors = {
  model: '请在桌面版「下载与 AI 配置」中安装或核对本地模型。不会自动下载。',
  local: '独立本地录制限同济回放。已有 WAV 请使用 transcribe_course。',
  speech: '转写队列或可用录音有变化，请核对 desk_status 和 course_report。',
  disabled: '本机控制已关闭。请在桌面版设置中启用。',
  expired: '指令或预览已过期，请重新查询状态并预览。',
  changed: '课程、进度或保存设置有变化，请重新预览。',
  busy: '工作台正在处理其他操作，请先查询 desk_status。',
  missing: '找不到对应的课次或队列不完整，请重新核对课程库。',
  empty: '没有未完成的课次。请先核对课程和上次任务。',
  ambiguous: '有多个同名教学班，请用课次编号指定队列。',
  folder: '尚未选择可用的笔记库。请在桌面版设置中选择一次。',
  invalid: '请核对参数、课次顺序和保存方式。',
  mismatch: '任务编号不匹配，没有停止任何录音。',
  page: '请先在内置浏览器打开支持的课程页面，等待加载完成。',
  current: '当前页面还没有对应的课次。请打开具体回放，调用 scan_courses 识别后再预览。',
  selection: '工作台尚未勾选课次。请先勾选，或改用 lessons 传入课次编号。',
  rewind: 'rewindTo 只能向前补录。请核对最后确认保存的位置，填写不超过该位置的整秒。',
  verify: '无法核对现有音频区间。请检查课程库和录制记录，刷新课程报告。',
  paused: '找不到对应的可继续任务。请先核对 desk_status 中的 resumable，再预览新任务。',
  unknown: '工作台未能确认操作，请先查询 desk_status。'
};
const fail = code => { throw new Error(code); };
const round = v => Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
const stamp = rows => JSON.stringify(rows.map(r => [r.url, r.title, r.group, r.seconds, r.duration, r.done, r.updated]));

// Resolve against the live in-memory library, preserving exact history order.
// A missing row must not silently shorten a requested queue.
function oneCourse(groups, name) {
  const matches = [...groups.values()].map(list => list.filter(r => r.group === name)).filter(r => r.length);
  if (matches.length > 1) fail('ambiguous');
  if (!matches.length) fail('missing');
  return matches[0];
}

async function plan(args, state, keyed, api) {
  const { courses, history, groups, folder, archive, minutes, singleSave } = state;
  if ('rewindTo' in args && (args.source !== 'resume' || !Number.isSafeInteger(args.rewindTo) || args.rewindTo < 0)) fail('invalid');
  if ('fromStart' in args && (typeof args.fromStart !== 'boolean' || args.source === 'resume')) fail('invalid');
  const intervals = [30, 45, 60, 120];
  if ('splitMinutes' in args && !intervals.includes(args.splitMinutes)) fail('invalid');
  const audioOnly = args.mode === 'audio';
  const repairAudio = audioOnly && args.fromStart === false;
  let local=args.mode==='local', autoLocal=args.mode==='hybrid';
  let items, last, recent, resumeFrom, clipped = 0, study = args.mode === 'study' || local || autoLocal;
  switch (args.source) {
    case 'resume': {
      last = lastRecording(history, courses, String);
      if (!last?.remaining.length) fail('empty');
      recent = JSON.parse(history);
      if (recent.outcome === 'cancelled') fail('empty');
      if (!args.mode && recent.study) {
        study = true;
        local = !!recent.local;
        autoLocal = !!recent.autoLocal && !local;
      }
      const first = recent.index + (recent.stage === 'complete' ? 1 : 0);
      if (first < 0 || first >= recent.urls.length || recent.urls.length - first !== last.remaining.length)
        fail('missing');
      const expected = last.remaining.map(url => courses.get(url));
      items = study ? expected : expected.filter(r => !r.done);
      clipped = expected.length - items.length;
      if (items[0] === last.item && last.missingFrom !== null) resumeFrom = last.missingFrom;
      if ('rewindTo' in args) {
        const limit = resumeFrom ?? items[0]?.seconds;
        if (!Number.isFinite(limit) || args.rewindTo > limit) fail('rewind');
        resumeFrom = args.rewindTo;
      }
      break;
    }
    case 'course': {
      const matches = oneCourse(groups, args.course);
      items = study || repairAudio ? matches : matches.filter(r => !r.done);
      clipped = matches.length - items.length;
      break;
    }
    case 'lessons': {
      if (!Array.isArray(args.lessonIds)) fail('invalid');
      items = args.lessonIds.map(id => keyed.get(id));
      if (items.some(r => !r)) fail('missing');
      break;
    }
    case 'selection': {
      if (!state.selected?.size) fail('selection');
      items = [...groups.values()].flat().filter(r => state.selected.has(r.url));
      if (items.length !== state.selected.size) fail('missing');
      break;
    }
    case 'current': {
      const item = courses.get(state.current);
      if (!state.canScan || !item) fail('current');
      items = [item];
      break;
    }
    default: fail('invalid');
  }
  if (!items.length) fail('empty');
  if (items.length > 120 || new Set(items.map(r => r.url)).size !== items.length) fail('invalid');
  if (audioOnly && ((args.source !== 'lessons' && !(repairAudio && args.source === 'course')) ||
    !repairAudio && items.length > 2 || 'saveNotes' in args || 'backupAudio' in args
    || ('fromStart' in args && !repairAudio) || 'splitMinutes' in args
    || items.some(r => !r.url.startsWith('https://look.tongji.edu.cn/livingroom?')))) fail('invalid');
  let coverage;
  if (study || repairAudio) {
    if (!folder) fail('folder');
    if (study && ('rewindTo' in args || 'fromStart' in args || args.saveNotes === false || args.backupAudio === false)) fail('invalid');
    try { coverage = await api.study.remap(items, { requireVerified: repairAudio }); } catch { fail('verify'); }
    items = coverage.items;
    clipped += coverage.skipped;
    if (!items.length) fail('empty');
    if (local && items.some(r=>!r.url.startsWith('https://look.tongji.edu.cn/livingroom?'))) fail('local');
    if (local || autoLocal) {
      try { await api.speech.ready(); } catch { fail('model'); }
    }
    resumeFrom = undefined;
  }
  const save = study || !audioOnly && (args.saveNotes ?? (items.length > 1 || args.backupAudio === true || 'splitMinutes' in args || (last?.save ?? !!singleSave)));
  if (!audioOnly && !save && (items.length > 1 || args.backupAudio || 'splitMinutes' in args)) fail('invalid');
  if ((save || audioOnly) && !folder) fail('folder');
  const priorBackup = recent?.save && typeof recent.backupAudio === 'boolean' ? recent.backupAudio : archive;
  const priorInterval = recent?.save && intervals.includes(recent.splitMinutes) ? recent.splitMinutes : minutes;
  const backupAudio = study || save && (args.backupAudio ?? priorBackup);
  const splitMinutes = audioOnly ? null : save ? (args.splitMinutes ?? (study ? recent?.splitMinutes ?? 30 : priorInterval)) : 120;
  const fromStart = audioOnly ? !repairAudio : args.fromStart === true;
  const ids = new Map([...keyed].map(([id, row]) => [row.url, id]));
  const lessons = items.map((row, i) => {
    const anchor = coverage ? coverage.ranges[i][0].from : i === 0 && resumeFrom !== undefined ? resumeFrom : row.seconds;
    if (anchor != null && (!Number.isFinite(anchor) || anchor < 0)) fail('invalid');
    return { index: i + 1, lessonId: ids.get(row.url), course: row.group.slice(0, 160), title: row.title.slice(0, 160),
      from: !fromStart && (coverage || !row.done) && anchor > 3 ? round(anchor - 3) : 0, duration: round(coverage?.durations[i] || row.duration),
      ...(coverage ? { gaps: coverage.ranges[i] } : {}), replay: !!row.done };
  });
  const preview = { source: args.source, lessons, count: lessons.length, skippedCompleted: clipped,
    mode: local ? 'local' : autoLocal ? 'hybrid' : study ? 'study' : audioOnly ? 'audio' : 'wechat',
    switchesDevices: !audioOnly && !local, writesWave: audioOnly || backupAudio,
    ...(study ? { checksAudio: true, reviewNotes: true, transcript: local ? 'local' : state.copyOriginal ? 'whenAvailable' : 'off',
      usesClipboard: !local && !!state.copyOriginal, fallback: local ? 'none' : 'tongjiAudio',
      ...(local || autoLocal ? {localTranscription:local?'all':'missing'} : {}) } : {}),
    ...(repairAudio ? { repairAudio: true, overlapSeconds: 3, maxParallel: Math.min(2, lessons.length), openRetries: 2 } : {}),
    saveNotes: save, backupAudio, splitMinutes, fromStart, quiet: true,
    recoveringUnsavedPart: !!last && items[0] === last.item && last.missingFrom !== null };
  return { items, save, backupAudio, audioOnly, local, autoLocal, splitMinutes, fromStart, resumeFrom, preview, study, coverage,
    fingerprint: JSON.stringify([stamp(items), preview, save || audioOnly ? folder : '', last ? history : null]) };
}

export function makeDeskControl(api, now = Date.now) {
  let pending, lastStarted, lastStop, lastAction, lastResume;
  const guard = deadline => {
    const s = api.state();
    if (!s.enabled) fail('disabled');
    if (!Number.isFinite(deadline) || deadline <= now()) fail('expired');
    return s;
  };
  const idle = deadline => {
    const s = guard(deadline);
    if (s.task || s.blocked || s.scanning || s.loading || lastAction?.state === 'running') fail('busy');
    return s;
  };
  function status() {
    const s = api.state(), t = s.task;
    if (!s.enabled) return { connected: true, enabled: false };
    return { connected: true, enabled: true, folderSelected: !!s.folder, scanning: s.scanning, loading: s.loading,
      busy: !!(t || s.scanning || s.loading || s.blocked || lastAction?.state === 'running'),
      page: s.page, platform: s.platform ?? null, canScan: !!s.canScan, currentIdentified: !!s.current && s.courses.has(s.current),
      lessonCount: s.courses.size, selectedCount: s.selected?.size ?? 0, backupDefault: s.archive, splitMinutes: s.minutes,
      copyOriginal: !!s.copyOriginal,
      localModelInstalled: !!api.speech?.installed, transcription:api.speech?.current() ?? null,
      action: lastAction ?? null, lastResult: s.lastResult ?? null, resumable: t ? null : s.resumable ?? null,
      task: !t ? null : { taskId: t.taskId, kind: t.dual ? 'audio' : t.record ? 'recording' : 'playback',
        initiator: t.initiator, stage: t.stage, study: !!t.study, local:!!t.local, pausing: !!t.pausing, fallback: !!t.fallback,
        remainingSeconds: t.estimate?.seconds ?? null, estimatedLessons: t.estimate?.inferred ?? 0,
        stopping: !!(t.graceful || t.signal.aborted),
        index: t.index ?? null, total: t.total ?? null, part: t.part ?? null, lessonId: t.lessonId ?? null,
        ...(t.dual && t.lanes ? { lanes: t.lanes, queuedCount: t.queuedCount ?? 0, failedCount: t.failedCount ?? 0 } : {}),
        position: round(t.position), duration: round(t.duration), savedCount: t.savedCount ?? 0, deferredCount: t.deferredCount ?? 0,
        transcriptCount: t.transcriptCount ?? 0, missingTranscripts: t.missingTranscripts ?? 0,
        audioConfirmed: !!t.audioConfirmed, saveNotes: !!t.save, backupAudio: !!t.backupAudio, splitMinutes: t.splitMinutes ?? null } };
  }
  const action = (name, run) => {
    const value = lastAction = { actionId: newId(), name, state: 'running' };
    Promise.resolve().then(run).then(ok => {
      value.state = ok ? 'complete' : 'unconfirmed';
      if (name === 'scan_courses' && Number.isInteger(ok)) value.recognized = ok;
    }, () => { value.state = 'failed'; }).finally(() => api.changed?.());
    return { accepted: true, actionId: value.actionId };
  };
  async function execute(name, args, deadline) {
    if (name === 'desk_status') return status();
    if (name === 'control_transcription') {
      guard(deadline);
      if (api.speech.current()?.jobId!==args.jobId) fail('mismatch');
      try { await api.speech.control(args.operation,args.jobId); } catch { fail('speech'); }
      return {accepted:true,transcription:api.speech.current()};
    }
    if (name === 'transcribe_course') {
      const state=idle(deadline);
      if (!state.folder) fail('folder');
      let items=oneCourse(state.groups,args.course);
      if ('lessonIds' in args) {
        const ids=args.lessonIds;
        if (!Array.isArray(ids) || !ids.length || ids.length>120 || new Set(ids).size!==ids.length) fail('invalid');
        const index=new Map(await Promise.all(items.map(async row=>[await lessonId(row.url),row])));
        if (ids.some(id=>!index.has(id))) fail('missing');
        items=ids.map(id=>index.get(id));
      }
      try { await api.speech.ready(); } catch { fail('model'); }
      idle(deadline);
      try {
        const result=await api.speech.add(items,{missing:args.scope!=='all',terms:api.terms(items),
          beforeCommit:()=>idle(deadline)});
        return { ...result,transcription:api.speech.current() };
      } catch { fail('speech'); }
    }
    if (name === 'course_report' || name === 'rebuild_notes') {
      const state = name === 'course_report' ? guard(deadline) : idle(deadline);
      if (!state.folder) fail('folder');
      const items = oneCourse(state.groups, args.course);
      if (name === 'rebuild_notes') return action(name, () => api.study.rebuild(items));
      let report;
      try { report = await api.study.report(items); } catch { fail('verify'); }
      guard(deadline);
      return report;
    }
    if (['stop_recording', 'pause_recording', 'cancel_recording'].includes(name)) {
      const { task, resumable } = guard(deadline);
      if (lastStop?.id === args.taskId && lastStop.name === name) return { accepted: true, taskId: args.taskId, duplicate: true };
      if (name === 'cancel_recording' && !task && resumable?.taskId === args.taskId) {
        api.cancelPending(args.taskId);
        lastStop = { id: args.taskId, name };
        return { accepted: true, taskId: args.taskId, cancelled: true };
      }
      if (!task || (!task.record && !task.dual) || task.taskId !== args.taskId) fail('mismatch');
      if (task.graceful || task.signal.aborted || task.stage === 'organizing' ||
         name === 'pause_recording' && (!task.save || task.dual)) fail('busy');
      api.stop(task, name);
      lastStop = { id: task.taskId, name };
      return { accepted: true, taskId: task.taskId, stopping: true };
    }
    if (name === 'start_recording' && lastStarted && lastStarted.planId === args.planId) {
      guard(deadline);
      return { accepted: true, taskId: lastStarted.taskId, duplicate: true };
    }
    if (name === 'resume_recording' && args.taskId === lastResume?.previous) {
      guard(deadline);
      return { accepted: true, taskId: lastResume.taskId, duplicate: true };
    }
    const s = idle(deadline);
    if (name === 'scan_courses') {
      if (!s.canScan) fail('page');
      return action(name, api.scan);
    }
    if (name === 'open_course' && args.platform) return action(name, () => api.openPlatform(args.platform));
    if (name === 'start_recording' && (!pending || pending.id !== args.planId || pending.until <= now())) fail('expired');
    const snapshot = [...s.courses.values()];
    const keyed = new Map(await Promise.all(snapshot.map(async row => [await lessonId(row.url), row])));
    const fresh = idle(deadline);
    if (fresh.courses !== s.courses || keyed.size !== fresh.courses.size) fail('changed');
    if (name === 'open_course') {
      const row = keyed.get(args.lessonId);
      if (!row) fail('missing');
      return action(name, () => api.open(row.url));
    }
    if (name === 'resume_recording') {
      if (fresh.resumable?.taskId !== args.taskId) fail('paused');
      const item = await plan({ source: 'resume' }, fresh, keyed, api);
      const ready = idle(deadline);
      if (ready.resumable?.taskId !== args.taskId || ready.history !== fresh.history || ready.folder !== fresh.folder ||
        ready.courses !== fresh.courses) fail('changed');
      const id = newId();
      pending = undefined;
      api.start(item, id);
      lastResume = { previous: args.taskId, taskId: id };
      return { accepted: true, taskId: id, count: item.items.length, duplicate: false };
    }
    if (name === 'prepare_recording') {
      const preview = await plan(args, fresh, keyed, api);
      idle(deadline);
      pending = { id: newId(), until: now() + 300000, args, fingerprint: preview.fingerprint };
      return { planId: pending.id, expiresAt: pending.until, ...preview.preview };
    }
    if (name !== 'start_recording') fail('invalid');
    if (!pending || pending.id !== args.planId || pending.until <= now()) fail('expired');
    const current = await plan(pending.args, fresh, keyed, api);
    const ready = idle(deadline);
    if (ready.folder !== fresh.folder || ready.courses !== fresh.courses || !pending || pending.id !== args.planId || pending.until <= now()) fail('changed');
    if (pending.fingerprint !== current.fingerprint) fail('changed');
    const id = newId();
    pending = undefined;
    // start() claims the queue synchronously. A receipt is not proof that
    // WeChat has begun capturing audio; desk_status reports that separately.
    api.start(current, id);
    lastStarted = { planId: args.planId, taskId: id };
    return { accepted: true, taskId: id, count: current.items.length, duplicate: false };
  }
  return async (name, args, deadline) => {
    try { return { value: await execute(name, args, deadline) }; }
    catch (e) { return { error: Object.hasOwn(errors, e.message) ? errors[e.message] : errors.unknown }; }
  };
}
