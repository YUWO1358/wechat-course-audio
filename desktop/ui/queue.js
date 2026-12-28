import { lessonFile, renderNote } from './lib/notes.js';
import { formatTime } from './lib/progress.js';

const defaultMinutes = 30;

// A pending summary is not a successful summary. Only an explicit reply
// from the owned recording and its matching finalized WAV can bridge a
// slow WeChat export. Exceptions, old files and partial WAVs never qualify.
function pendingReceipt(ended, expected, partial, recordedAt) {
  if (ended?.summaryPending !== true) return null;
  const audio = ended.audio;
  const base = expected && expected.folder + '/音频/' + expected.stem;
  const suffix = base && typeof audio?.path === 'string' && audio.path.startsWith(base)
    ? audio.path.slice(base.length) : '';
  if (partial || ended.recordingStopped !== true || !expected || !/^(?: \([1-9]\d*\))?\.wav$/.test(suffix)
      || audio?.warning !== '' || !Number.isFinite(audio.seconds) || audio.seconds <= 0)
    throw new Error('微信摘要待核对，未确认本段录音结束和完整 WAV，已停止连播。');
  const timestamp = new Date(recordedAt).toLocaleString('zh-CN', { hour12: false });
  return '【微信摘要待补】本段开始于 ' + timestamp + '。录音已结束，WAV 已保存。'
    + '请按开始时间在微信录音笔中核对，使用设置中的“补存微信笔记”。';
}

// Every segment owns one WeChat session. Only an acknowledged write can advance
// a local-note queue. Never end or export a session twice, including on errors.
export async function playQueue({ lessons, record, save, resume, signal, call, open, reopen, control,
  update, progress, complete, delay, phase = () => {}, clock = () => performance.now(),
  splitMinutes = defaultMinutes, stopRequested = () => false, checkpoint = () => {}, resumeFrom,
  backupAudio = false, copyOriginal = false, audioResult = () => {}, lessonIds = [], ranges = [], durations = [], pauseRequested = () => false }) {
  const interval = (save && [30, 45, 60, 120].includes(splitMinutes) ? splitMinutes : save ? defaultMinutes : 120) * 60000;
  let routed = false, current, preparing = false, playing = false, failure, lastFile = '';
  let active = null, status = null;
  const check = () => signal.throwIfAborted();
  const attempt = async work => { check(); const result = await work(); check(); return result; };
  const player = (action, seconds) => attempt(() => control(action, { url: current.url, seconds }));
  const release = async () => {
    if (!current || !preparing) return;
    preparing = false;
    try { await control('release', { url: current.url }); } catch { /* Previous document is gone. */ }
    current = null;
  };
  const finish = async (final, partial = false) => {
    const segment = active;
    active = null;
    const { item, part, started, from, show } = segment;
    const to = status.seconds;
    const exportNote = save && Number.isFinite(to) && to > from;
    phase(exportNote ? '整理笔记' : '结束录音');
    show(exportNote ? '等待微信整理第 ' + part + ' 段摘要' : '正在结束本段录音');
    checkpoint('finishing', { part, to });
    const rangeInfo = segment.lessonId && exportNote && !partial ?
      { lessonId: segment.lessonId, from, to, duration: status.duration } : undefined;
    const ended = await attempt(() => call('finish', { save: exportNote, partial, range: rangeInfo,
      ...(copyOriginal && backupAudio && rangeInfo ? { copyOriginal: true } : {}) }));
    if (!save) return;
    if (!exportNote && stopRequested() && to === from) return;
    if (!exportNote) throw new Error('没有可确认的播放进度，请在微信中核对本段录音。');
    const receipt = pendingReceipt(ended, segment.backup, partial, segment.recordedAt);
    const summary = receipt || (typeof ended === 'string' ? ended : ended?.summary);
    show(receipt ? '保存第 ' + part + ' 段音频链接，微信摘要待补' : '保存第 ' + part + ' 段笔记');
    const transcript = !receipt && typeof ended?.transcript === 'string' ? ended.transcript.trim() : '';
    const source = { title: item.title, course: item.group, url: item.url, started, summary, transcript };
    const range = { index: part, from, to, final, interrupted: partial };
    const note = renderNote(source, range);
    if (part > 1) note.recovery = renderNote(source, { ...range, standalone: true }).content;
    if (backupAudio) {
      if (rangeInfo && /^[a-f0-9]{32}$/.test(segment.audioKey)) {
        const tag = '<!-- CourseDesk ' + segment.lessonId + ' ' + segment.audioKey + ' ' +
          (receipt ? 'pending' : 'summary') + ' ' + (transcript ? 'text' : 'none') + ' -->\n';
        const mark = text => text.replace('### 摘要\n', tag + '### 摘要\n') + '<!-- /CourseDesk -->\n';
        note.content = mark(note.content);
        if (note.recovery) note.recovery = mark(note.recovery);
      }
      const { path, seconds, warning } = ended?.audio || { path: '', seconds: 0, warning: '未收到本段 WAV 写入确认，请检查音频目录。' };
      const filename = path?.split('/').at(-1);
      const link = filename && filename.endsWith('.wav') && path === note.folder + '/音频/' + filename
        ? '[本段 WAV · ' + formatTime(seconds) + '](../音频/' + encodeURIComponent(filename).replaceAll('(', '%28').replaceAll(')', '%29') + ')'
        : '';
      const extra = '\n' + [link, warning].filter(Boolean).join('　') + '\n';
      note.content += extra;
      if (note.recovery) note.recovery += extra;
      audioResult({ warning: warning || ended?.audio?.receiptWarning || '', path, seconds });
    }
    note.stem = note.stem.replace(/\s+·$/, '');
    checkpoint('writing', { part, to });
    // A canceled task can still receive an already committed disk write.
    check();
    const saved = await call('save', { ...note, append: part > 1, receipt: true });
    lastFile = typeof saved === 'string' ? saved : saved?.path;
    if (!lastFile) throw new Error('没有收到笔记写入确认，请核对笔记库。');
    const audioWarning = backupAudio && (!ended?.audio?.path || !!ended.audio.warning || !!ended.audio.receiptWarning);
    checkpoint(receipt ? 'deferred' : 'saved', { part, from, to, recordedAt: segment.recordedAt, noteId: saved?.noteId,
      audioId: segment.audioKey, audioWarning, transcript: !!transcript });
    if (ranges.length && audioWarning && !partial) throw new Error('音频或区间凭据未确认，已保留笔记，请在课程报告中补录。');
    check();
  };
  const stopped = () => new DOMException(save && lastFile
    ? '已结束任务，本段已保存到 ' + lastFile : '任务已结束。', 'AbortError');
  const prepare = async seconds => {
    const deadline = clock() + 24000;
    preparing = true;
    for (;;) {
      try { return await player('prepare', seconds); }
      catch (error) {
        check();
        if (clock() >= deadline || /静音|多个音源|无法定位/.test(error.message)) throw error;
        await delay(650);
      }
    }
  };
  const salvage = async () => {
    await attempt(() => call('hold'));
    if (playing) {
      try {
        const last = await player('pause');
        if (last.seconds >= status.seconds) { status = last; progress(current, last); }
        playing = false;
      } catch { check(); /* Use the last verified position even if the WebView exited. */ }
    }
    await finish(false, true);
  };
  try {
    for (const [i, item] of lessons.entries()) {
      check();
      if (stopRequested()) throw stopped();
      current = item;
      status = null;
      const prefix = (i + 1) + ' / ' + lessons.length + '  ·  ';
      const show = text => update(item.title, prefix + text);
      const tongji = item.url.startsWith('https://look.tongji.edu.cn/livingroom?');
      // Keep a verified recovery anchor even if navigation or seeking fails
      // before the first recording session starts.
      const gaps = ranges[i];
      let gapIndex = 0;
      const anchor = gaps ? gaps[0].from : i === 0 && Number.isFinite(resumeFrom) && resumeFrom >= 0 ? resumeFrom : item.seconds;
      checkpoint('opening', { index: i, recoveryAnchor: i === 0 && resume && !item.done && Number.isFinite(resumeFrom) ? anchor : null });
      phase('打开回放');
      show('正在打开回放');
      await attempt(() => open(item.url));
      const seconds = (gaps || resume && !item.done) && anchor > 3 ? anchor - 3 : 0;
      phase('准备播放');
      show('等待播放器就绪');
      status = await prepare(seconds);
      if (gaps && durations[i] && Math.abs(status.duration - durations[i]) > 2)
        throw new Error('播放器时长与已核对的课次不同，请先在课程库确认回放。');
      if (record && !routed) {
        routed = true;
        show('切换到虚拟扬声器和麦克风');
        await attempt(() => call('route'));
      }
      const started = Date.now();
      // A normal lecture break can straddle a save boundary. Carry the
      // confirmed audio state into the next part, excluding export time.
      let hasAudio = false, silence = 0, reopened = false;
      for (let part = 1; ; part++) {
        if (stopRequested()) throw stopped();
        const from = status.seconds;
        if (record) {
          phase('等待微信');
          show('确认微信开始录音 · 第 ' + part + ' 段');
          checkpoint('starting', { part, from });
          let args;
          if (backupAudio && save) {
            const { folder, stem } = lessonFile({ title: item.title, course: item.group, started });
            args = { backup: { folder, stem: stem + ' · 第' + String(part).padStart(2, '0') + '段' } };
          }
          const session = await attempt(() => call('start', args));
          // A safe stop can arrive while the helper is confirming its
          // session. Close only that session without starting the player.
          const stopBeforePlay = async () => {
            await attempt(() => call('finish', { save: false, partial: true }));
            throw stopped();
          };
          if (stopRequested()) await stopBeforePlay();
          const ready = await player('status');
          if (!ready.paused || Math.abs(ready.seconds - from) > 0.5) throw new Error('录音准备期间进度已改变，请重新开始。');
          if (stopRequested()) await stopBeforePlay();
          await attempt(() => call('transfer'));
          if (stopRequested()) await stopBeforePlay();
          active = { item, part, started, from, show, backup: args?.backup, audioKey: session?.audioKey,
            lessonId: lessonIds[i], recordedAt: Date.now() };
        }
        const began = clock();
        let moved = began, heard = began - silence, high = from, tries = 0;
        let retryAt = 0, recoveringSince = null, stalled;
        playing = true;
        status = await player('play');
        checkpoint('playing', { part, from, audioKey: active?.audioKey });
        for (;;) {
          if (status.ended) break;
          const now = clock();
          const boundary = gaps?.[gapIndex]?.to;
          if (record && (stopRequested() || boundary != null && boundary < status.duration - .05 && status.seconds >= boundary
            || now - began >= interval && !status.manualPause && recoveringSince === null)) {
            status = await player('pause');
            progress(item, status);
            break;
          }
          if (record && now - moved > 90000) {
            stalled = new Error('视频超过 90 秒没有前进，请检查网络或播放器。');
            break;
          }
          if (record && now - heard > (hasAudio && tongji ? 1200000 : 120000))
            throw new Error((hasAudio && tongji ? '二十' : '两') + '分钟未检测到网页声音，请检查正片和播放器音量。');
          const state = status.paused ? record && tongji && !status.manualPause ? '暂停中，等待自动恢复' : '已暂停，请在网页继续'
            : record ? '录音中 · 第 ' + part + ' 段' : '播放中';
          phase(status.paused ? '已暂停' : record ? '录音中' : '播放中');
          show(state + ' · ' + formatTime(status.seconds) + ' / ' + formatTime(status.duration)
            + (record && now - heard > 20000 ? tongji && hasAudio ? ' · 暂时安静，等待讲课声' : ' · 暂未检测到声音' : ''));
          await delay(800);
          try {
            status = await player('status');
            recoveringSince = null;
          } catch (e) {
            check();
            // A temporary network buffer underrun is not a new video.
            if (!record || !tongji || stopRequested()) throw e;
            if (e.code === 'pagefault' || e.code === 'error') { stalled = e; break; }
            if (e.code !== 'loading') throw e;
            recoveringSince ??= clock();
            if (clock() - recoveringSince >= 30000) { stalled = e; break; }
            phase('等待缓冲');
            show('同济回放正在缓冲，等待原播放器恢复');
            continue;
          }
          if (status.seconds > high + 0.1) {
            high = status.seconds;
            moved = clock();
          }
          if (record && await attempt(() => call('sample'))) { heard = clock(); hasAudio = true; }
          progress(item, status);
          if (!record || !tongji || status.ended || stopRequested() || status.manualPause) continue;
          // Recover only the bound, unchanged Tongji player. An explicit user
          // pause, a new source, a different lesson and a second audio source
          // must never trigger an automatic replay.
          const stuck = clock() - moved;
          if (stuck < 2000) tries = 0;
          if (tries < 3 && clock() >= retryAt && stuck >= (status.paused ? 4000 : 25000)) {
            tries++;
            retryAt = clock() + 15000;
            phase('恢复播放');
            show('尝试恢复同济回放 · 第 ' + tries + ' 次');
            checkpoint('recovering', { part, to: status.seconds });
            try {
              status = await player('recover', status.seconds);
            } catch (e) {
              check();
              if (e.code !== 'loading') throw e;
            }
          }
        }
        if (stalled) {
          // A single recovery navigation is allowed only after confirming
          // a disk write for this segment. Never reopen a changed media source,
          // a manually paused lecture or an unrelated URL.
          if (!save || !tongji || !reopen || reopened || status.manualPause || !(status.seconds > from)) throw stalled;
          reopened = true;
          await salvage();
          if (stopRequested() || status.manualPause) throw stopped();
          const position = Math.max(0, status.seconds - 3);
          const duration = status.duration;
          await release();
          current = item;
          playing = false;
          checkpoint('reopening', { part, to: status.seconds });
          phase('重新连接');
          show('本段已保存，正在重新打开本节回放');
          await attempt(() => reopen(item.url));
          status = await prepare(position);
          if (status.url !== item.url || !status.paused || !Number.isFinite(status.duration) ||
            Math.abs(status.duration - duration) > 2 || !Number.isFinite(status.seconds) || Math.abs(status.seconds - position) > .5)
            throw new Error('重新加载后的回放地址、时长或进度不一致，请手动核对。本段笔记已保留。');
          hasAudio = false;
          silence = 0;
          continue;
        }
        playing = false;
        silence = hasAudio && tongji ? Math.max(0, clock() - heard) : 0;
        const boundary = gaps?.[gapIndex]?.to;
        const covered = boundary != null && boundary < status.duration - .05 && status.seconds >= boundary;
        const final = status.ended || covered && gapIndex + 1 === gaps.length;
        if (record) await finish(final, !final && stopRequested() && !pauseRequested());
        if (final) break;
        if (stopRequested()) throw stopped();
        show('继续本节课');
        if (covered) {
          ++gapIndex;
          status = await player('seek', Math.max(0, gaps[gapIndex].from - 3));
        } else status = await player('seek', status.seconds);
      }
      await complete(item, status);
      checkpoint('complete', { index: i });
      await release();
    }
  } catch (error) {
    failure = signal.aborted ? signal.reason : error;
    // Freeze the verified player before waiting for a summary. When the
    // binding is gone, never seek or control its replacement.
    if (active && save && !signal.aborted && status?.seconds > active.from) {
      try {
        await salvage();
        failure = new Error(error.message + ' 中断前的摘要已保存到 ' + lastFile);
      } catch (backup) {
        failure = new Error(error.message + ' 本段未能自动保存。' + backup.message);
      }
    }
  } finally {
    if (routed) {
      try { await call('restore'); }
      catch (error) { failure = new Error([failure?.message, error.message].filter(Boolean).join(' ')); }
    }
    if (playing) {
      try { await control('pause', { url: current.url }); } catch { /* A replaced player is never controlled. */ }
    }
    await release();
  }
  if (failure) throw failure;
  check();
  return lastFile;
}
