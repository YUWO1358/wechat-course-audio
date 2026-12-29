import { control } from './player.js?v=0.4.0.19';
import { lessonFile } from './lib/notes.js';

// These two routines run in the isolated world of one muted replay. No
// getUserMedia, desktop loopback, shared virtual cable or page messages.
async function attach(start) {
  const selected = window.courseAudioPlayers?.selected;
  const media = selected?.media;
  if (!media || !selected.sameSource() || !media.paused || media.playbackRate !== 1) return 'source';
  if (media.seeking || media.ended || !Number.isFinite(media.currentTime) ||
    Math.abs(media.currentTime - start) >= .15) return 'position';
  if (media.mediaKeys || typeof media.captureStream !== 'function') return 'unsupported';
  let context, stream;
  try {
    stream = media.captureStream();
    const tracks = stream.getAudioTracks();
    if (tracks.length !== 1) return 'track';
    context = new AudioContext({ sampleRate: 16000 });
    await context.resume();
    if (context.state !== 'running' || context.sampleRate !== 16000) return 'unsupported';
    const source = context.createMediaStreamSource(new MediaStream(tracks));
    const node = context.createScriptProcessor(2048, 1, 1);
    const buffer = window.courseDeskAudio = { context, stream, source, node, parts: [], problem: '' };
    node.onaudioprocess = event => {
      if (buffer.problem) return;
      if (media.playbackRate !== 1 || media.seeking || !media.isConnected || selected !== window.courseAudioPlayers?.selected
        || !selected.sameSource()) { buffer.problem = 'source'; return; }
      if (media.paused || media.ended || media.readyState < 2) return;
      if (buffer.parts.length >= 160) { buffer.problem = 'overflow'; return; }
      const floats = event.inputBuffer.getChannelData(0);
      const bytes = new Uint8Array(floats.length * 2);
      const data = new DataView(bytes.buffer);
      for (let i = 0; i < floats.length; ++i)
        data.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(floats[i] * 32768))), true);
      buffer.parts.push(String.fromCharCode(...bytes));
    };
    // The callback copies input only. Its output remains silence, and the
    // entire WebView is also muted by the host before the first navigation.
    source.connect(node);
    node.connect(context.destination);
    return 'ready';
  } catch { return 'unsupported'; }
}

function drain() {
  const buffer = window.courseDeskAudio;
  if (!buffer) return { pcm: '', problem: 'source' };
  return { pcm: btoa(buffer.parts.splice(0).join('')), problem: buffer.problem };
}

const messages = {
  position: '独立回放位置已变化，未开始采集。',
  source: '回放已变化或不在原速，已保留本次写入的部分。',
  unsupported: '该播放器不支持分路录音，请改用微信顺序连播。',
  track: '未找到唯一可采集的音轨，请改用微信顺序连播。',
  overflow: '写入速度不足，音频已标记为未完成。'
};

const invoke = (fn, args) => '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';

// Keep even unexpected native error details out of persisted MCP progress.
function audioFailure(message, stage) {
  if (/^(无法在独立窗口加载回放|还没找到课程播放器|课程音视频还在加载|课程播放器加载失败)/.test(message)) return 'loading';
  if (/回放时长与/.test(message)) return 'duration';
  if (/无法定位|回放位置|预定起点|缺口范围/.test(message)) return 'position';
  if (/音频和播放进度|进度跳变|一分钟没有前进/.test(message)) return 'timing';
  if (/有效声音|音轨|音源|不在原速|静音/.test(message)) return 'signal';
  if (/接缝|音频文件|写入|分段录音|下一段/.test(message)) return 'storage';
  return stage === 'opening' ? 'opening' : 'capture';
}

// Bind the cold player first. A classroom replay can finish its own resume
// seek just after metadata arrives. Re-check the requested point while the
// original player is held; never record the default position as a fallback.
async function seekAudio(player, call, clock, expected, duration) {
  const until = clock() + 30000;
  for (const delay of [600, 900, 1000, 1000]) {
    if (clock() >= until) break;
    await call('pulse', { ms: delay });
    try {
      const reached = await player('seek', expected);
      if (!Number.isFinite(reached.duration) || Math.abs(reached.duration - duration) > 1)
        throw new Error('回放时长与定位前不符。');
      if (!reached.paused || !Number.isFinite(reached.seconds) || Math.abs(reached.seconds - expected) >= .15) continue;
      await call('pulse', { ms: 450 });
      const held = await player('pause');
      if (!Number.isFinite(held.duration) || Math.abs(held.duration - duration) > 1)
        throw new Error('回放时长与定位前不符。');
      if (held.paused && !held.ended && held.rate === 1 && Math.abs(held.seconds - expected) < .15)
        return held;
    } catch (error) {
      if (error.code !== 'seek' && error.code !== 'loading') throw error;
    }
  }
  throw new Error('无法定位到已核实的缺口，未从头录制。');
}

export async function recordAudio({ items, call, signal, onUpdate, clock = () => performance.now(),
  lessonIds = [], windows = [], checkpoint = () => false, segment = false, segmentSeconds = 7200, onCommit = () => {} }) {
  if (![1800,2700,3600,7200].includes(segmentSeconds)) throw new Error('录制分段长度无效。');
  if (items.length < 1 || items.length > 2 || new Set(items.map(r => r.url)).size !== items.length ||
    !items.every(item => item.url.startsWith('https://look.tongji.edu.cn/livingroom?')))
    throw new Error('请选择一节或两节不同的同济回放。');
  const states = items.map(item => ({ title: item.title, seconds: 0, duration: 0, stage: 'opening', file: '' }));
  const report = () => onUpdate(states.map(s => ({ ...s })));
  report();
  const lane = async (item, i) => {
    const key = crypto.randomUUID(), state = states[i];
    const { folder, stem } = lessonFile({ ...item, course: item.group, started: Date.now() });
    const run = (fn, ...args) => {
      signal.throwIfAborted();
      return call('audioRun', { key, script: invoke(fn, args) });
    };
    const window = windows[i];
    const expected = Math.max(0, (window?.from || 0) - 3);
    const player = (action, seconds) => control(run, action, { url: item.url, seconds });
    try {
      signal.throwIfAborted();
      await call('audioOpen', { key, url: item.url, folder, stem });
      const until = clock() + 25000;
      let status;
      for (;;) {
        try { status = await player('prepare', expected ? null : 0); break; }
        catch (error) {
          signal.throwIfAborted();
          if (clock() > until || /静音|多个音源|无法定位/.test(error.message)) throw error;
          await call('pulse', { ms: 600 });
        }
      }
      if (window && (!Number.isFinite(status.duration) || item.duration && Math.abs(item.duration - status.duration) > 2 ||
        window.to != null && window.to > status.duration + .05))
        throw new Error('回放时长与课次记录不符。');
      if (expected) status = await seekAudio(player, call, clock, expected, status.duration);
      state.duration = status.duration;
      let start = status.seconds;
      state.from = start;
      state.seconds = start;
      if (window && Math.abs(start - expected) > .5) throw new Error('分路回放位置与课程不符。');
      if (segment && (!window || !Number.isFinite(start) || start < 0 || start > window.from + .05 ||
        !Number.isFinite(status.duration) || status.duration <= window.from ||
        item.duration && Math.abs(item.duration - status.duration) > 2 ||
        window.to != null && window.to > status.duration + .05))
        throw new Error('回放与已核实的缺口范围不符。');
      const target = window?.to ?? state.duration;
      // Balance cuts so there is no tiny planned tail.
      const nextCut = () => start + (target - start) / Math.ceil((target - start) / segmentSeconds);
      let cut = segment ? nextCut() : target;
      const result = await run(attach, start);
      if (result !== 'ready') throw new Error(messages[result] || messages.unsupported);
      status = await player('play');
      let last = start, moved = clock(), previous = null;
      state.seconds = start;
      state.stage = 'playing';
      report();
      for (;;) {
        await call('pulse', { ms: 800 });
        signal.throwIfAborted();
        status = await player('status');
        const sample = await call('audioDrain', { key, script: invoke(drain, []) });
        state.audioId = sample.audioId;
        state.heard = !!sample.heard;
        state.audioSeconds = sample.seconds;
        signal.throwIfAborted();
        if (sample.problem) throw new Error(messages[sample.problem] || messages.unsupported);
        if (!sample.heard && (status.seconds - start > 90 || status.ended))
          throw new Error('未收到有效声音，请用微信顺序连播。');
        if (status.rate !== 1 || !Number.isFinite(status.seconds) || !Number.isFinite(status.duration) ||
          Math.abs(status.duration - state.duration) > 1 ||
          !Number.isFinite(sample.seconds) || Math.abs(sample.seconds - (status.seconds - start)) > 5)
          throw new Error('音频和播放进度不一致，已保留未完成文件。');
        const offset = status.seconds - start - sample.seconds;
        if (segment && (!/^[a-f0-9]{32}$/.test(sample.audioId) ||
          previous && (sample.audioId !== previous.id || sample.seconds < previous.audio ||
            status.seconds < state.seconds - .1 || Math.abs(offset - previous.offset) > 1.5)))
          throw new Error('分段音轨已变化或进度跳变，已保留未完成文件。');
        previous = { id: sample.audioId, audio: sample.seconds, offset };
        if (status.seconds > last + .1) { last = status.seconds; moved = clock(); }
        if (!status.ended && clock() - moved > 60000) throw new Error('独立回放一分钟没有前进。');
        state.seconds = status.seconds;
        report();
        if (status.ended) break;
        // Commit a file without reloading the lesson or seeking the player.
        // A fresh file clock cannot conceal a jump in the live sample stream.
        const delta = Math.abs(offset);
        const stop = checkpoint();
        const split = segment && !stop && target - status.seconds > 12 &&
          (status.seconds >= cut || delta >= 3.5 && status.seconds - start >= 900);
        if (split) {
          const duration = status.seconds - start;
          if (status.paused || !sample.heard || delta > Math.min(5, Math.max(1.5, duration * .008)))
            throw new Error('无法核实分段录音和回放位置。');
          const next = await call('audioRotate', { key, audioId: sample.audioId, duration,
            range: { lessonId: lessonIds[i], from: start, to: status.seconds, duration: state.duration } });
          if (!next?.file || next.previousId !== sample.audioId || !/^[a-f0-9]{32}$/.test(next.audioId) ||
            next.audioId === sample.audioId || next.seconds !== 3)
            throw new Error('未能核实下一段的音频文件和接缝。');
          onCommit({ part:(state.rotations || 0)+1, from:start, to:status.seconds, audioId:sample.audioId });
          start = status.seconds - next.seconds;
          cut = nextCut();
          previous = { id: next.audioId, audio: next.seconds, offset: 0 };
          Object.assign(state, { from: start, audioId: next.audioId, audioSeconds: next.seconds,
            heard: false, rotations: (state.rotations || 0) + 1 });
          report();
          signal.throwIfAborted();
          continue;
        }
        if (stop || window?.to != null && window.to < status.duration - .05 && status.seconds >= window.to) {
          status = await player('pause');
          const end = await call('audioDrain', { key, script: invoke(drain, []) });
          if (end.problem) throw new Error(messages[end.problem] || messages.unsupported);
          if (segment && (!status.paused || !end.heard || end.audioId !== state.audioId ||
            !Number.isFinite(end.seconds) || !Number.isFinite(status.seconds) || status.rate !== 1 ||
            end.seconds < state.audioSeconds || Math.abs(status.seconds - start - end.seconds - offset) > 1.5 ||
            Math.abs(status.seconds - start - end.seconds) > 5 || status.seconds < state.seconds - .1 ||
            !Number.isFinite(status.duration) || Math.abs(status.duration - state.duration) > 1))
            throw new Error('未确认分段的原音与回放位置，已保留未完成文件。');
          state.audioSeconds = end.seconds;
          state.audioId = end.audioId;
          state.seconds = status.seconds;
          break;
        }
      }
      signal.throwIfAborted();
      const to = status.ended ? state.duration : status.seconds;
      if (segment && (!(to > window.from) || to > state.duration + .05 || !state.heard ||
        Math.abs(state.audioSeconds - (to - start)) > Math.min(5, Math.max(1.5, (to - start) * .008))))
        throw new Error('分路回放未覆盖预定起点或实际录音时长异常。');
      state.file = await call('audioFinish', { key, duration: to - start, range: lessonIds[i] ?
        { lessonId: lessonIds[i], from: start, to, duration: state.duration } : undefined });
      if (!state.file) throw new Error('未确认音频写入。');
      state.seconds = to;
      state.stage = 'saved';
    } catch (error) {
      // Only retry a transient page load before opening the media stream.
      // Seek, identity, routing and capture failures require a new verified plan.
      state.issue = signal.aborted ? '' : audioFailure(error.message, state.stage);
      state.retryable = segment && state.stage === 'opening' && !state.duration && state.issue === 'loading';
      state.stage = signal.aborted ? 'stopped' : 'failed';
      state.reason = error.message;
    } finally {
      await call('audioClose', { key }).catch(() => {});
      report();
    }
  };
  // A failed player must never close its sibling or mix either audio source.
  await Promise.all(items.map(lane));
  return states;
}

// Assign pending work to the first free player, just as the worker pool does.
// A lecture without a known duration makes the whole ETA unknown.
export function audioProgress(rows, coverage) {
  const work = rows.flatMap((row, i) => {
    if (!['playing', 'opening', 'retrying', 'queued'].includes(row.stage)) return [];
    const gaps = coverage?.ranges[i] || [{ from: 0, to: null }];
    let left = 0;
    for (const gap of gaps) {
      const end = gap.to ?? row.duration;
      if (!end) { left = null; break; }
      left += Math.max(0, end - Math.max(0, gap.from - 3, row.seconds));
    }
    return [{ i, row, left }];
  });
  const active = work.filter(r => r.row.stage !== 'queued');
  const lead = active.sort((a, b) => (b.left ?? Infinity) - (a.left ?? Infinity))[0] || work[0];
  const { row, i } = lead || { row: rows[0], i: 0 };
  const loads = [active[0]?.left ?? 0, active[1]?.left ?? 0];
  for (const next of work) if (next.row.stage === 'queued')
    loads[loads[0] <= loads[1] ? 0 : 1] += next.left ?? 0;
  const left = work.some(r => r.left == null) ? null : Math.max(...loads);
  return { index: i + 1, position: row.seconds, duration: row.duration, part: row.part || 1,
    estimate: { seconds: left == null ? null : Math.ceil(left) },
    queuedCount: work.length - active.length,
    failedCount: rows.filter(r => r.stage === 'failed').length,
    lanes: rows.map(r => [r.stage, r.part || 1, r.savedParts ?? Number(r.stage === 'saved')].join('/')).join(',') };
}

// Only accept the remapped ranges from StudyInventory. A caller cannot
// provide its own URL, time, output name or receipt through MCP.
export async function fillAudio({ items, lessonIds, coverage, call, signal, onUpdate, clock }) {
  if (!items.length || items.length > 120 || new Set(items.map(item => item.url)).size !== items.length ||
      items.length !== lessonIds.length || items.length !== coverage?.ranges?.length ||
      items.length !== coverage.ids?.length || items.length !== coverage.durations?.length ||
      new Set(lessonIds).size !== lessonIds.length) throw new Error('请核对要补录的课次。');
  for (const [i, item] of items.entries()) {
    const gaps = coverage.ranges[i], expected = coverage.durations[i];
    if (!item.url.startsWith('https://look.tongji.edu.cn/livingroom?') || lessonIds[i] !== coverage.ids[i] ||
      !/^[a-f0-9]{32}$/.test(lessonIds[i]) || !Number.isFinite(expected) || expected < 0 ||
      !Array.isArray(gaps) || !gaps.length || gaps.some(({ from, to }, j) =>
        !Number.isFinite(from) || from < 0 || (j && from <= gaps[j - 1].to) ||
        (to === null ? j !== gaps.length - 1 || expected > 0 :
          !Number.isFinite(to) || to <= from || expected > 0 && to > expected + .05)))
      throw new Error('课次与音频缺口不匹配。');
  }
  const states = items.map((item, i) => ({ title: item.title, part: 0, savedParts: 0, stage: 'queued', retries: 0,
    seconds: Math.max(0, coverage.ranges[i][0].from - 3), duration: coverage.durations[i], file: '' }));
  const report = () => onUpdate(states.map(s => ({ ...s })));
  const lane = async (item, i) => {
    const state = states[i], gaps = coverage.ranges[i];
    try {
      for (const [j, gap] of gaps.entries()) {
        let cursor = gap.from;
        for (;;) {
          signal.throwIfAborted();
          state.part++;
          const part = state.part, saved = state.savedParts;
          const attempt = () => recordAudio({ items: [{ ...item, duration: state.duration }], lessonIds: [lessonIds[i]],
            windows: [{ from: cursor, to: gap.to }], segment: true, call, signal, clock,
            onUpdate([row]) {
              // Do not report the whole lane saved at an internal boundary.
              if (row.stage === 'saved' || row.retryable) return;
              Object.assign(state, row, { duration: row.duration || state.duration,
                part: part + (row.rotations || 0), savedParts: saved + (row.rotations || 0), issue: row.issue || '',
                seconds: row.stage === 'opening' ? Math.max(0, cursor - 3) : row.seconds,
                audioId: row.audioId || '', audioSeconds: row.audioSeconds || 0, heard: !!row.heard,
                from: row.from ?? Math.max(0, cursor - 3) });
              report();
            } });
          let [taken] = await attempt();
          for (const wait of [3, 10]) {
            if (!taken.retryable || signal.aborted) break;
            state.stage = 'retrying';
            state.issue = taken.issue;
            state.retries++;
            report();
            for (let second = 0; second < wait; second++) {
              signal.throwIfAborted();
              await call('pulse', { ms: 1000 });
            }
            signal.throwIfAborted();
            [taken] = await attempt();
          }
          if (taken.stage !== 'saved') {
            Object.assign(state, taken, { duration: taken.duration || state.duration,
              seconds: taken.audioId ? taken.seconds : Math.max(0, cursor - 3), from: taken.from ?? Math.max(0, cursor - 3) });
            return;
          }
          const target = gap.to ?? taken.duration;
          if (taken.seconds <= cursor || !taken.file) throw new Error('未取得有效的补录进度。');
          cursor = taken.seconds;
          state.savedParts++;
          Object.assign(state, taken, { stage: cursor >= target - .05 && j === gaps.length - 1 ? 'saved' : 'opening' });
          report();
          if (cursor >= target - .05) break;
        }
      }
    } catch (error) {
      state.issue = signal.aborted ? '' : audioFailure(error.message, state.stage);
      state.stage = signal.aborted ? 'stopped' : 'failed';
      state.reason = error.message;
    } finally { report(); }
  };
  let next = 0;
  const worker = async () => {
    while (!signal.aborted && next < items.length) {
      const i = next++;
      await lane(items[i], i);
    }
  };
  await Promise.all([worker(), worker()]);
  if (signal.aborted) {
    for (const row of states) if (row.stage === 'queued') row.stage = 'stopped';
    report();
  }
  return states;
}
