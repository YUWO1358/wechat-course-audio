// npm run build && node --test desktop/queue.test.mjs
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { correctedPosition, lastRecording, recordingHistory, recordingReason } from './ui/history.js';

const scratch = fileURLToPath(new URL('../tests/.run/', import.meta.url));
test('手动补存可选择更正已核对的视频位置，空值不改进度，拒绝越界和无效时间', () => {
  assert.equal(correctedPosition(' ', 5994.539), null);
  assert.equal(correctedPosition('54:33', 5994.539), 3273);
  assert.equal(correctedPosition('01：24：11', 5994.539), 5051);
  for (const text of ['01:75:12', '-1:00', '90:60', '0:00', '01:39:55', '1:23:60', '5m']) {
    assert.throws(() => correctedPosition(text,5994.539));
  }
});
let dir, playQueue, fillAudio, audioProgress;
before(async () => {
  await mkdir(scratch, { recursive: true });
  dir = await mkdtemp(join(scratch, 'queue-'));
  await cp(new URL('ui/queue.js', import.meta.url), join(dir, 'queue.js'));
  for (const name of ['audio.js', 'player.js', 'directory.js'])
    await cp(new URL('ui/' + name, import.meta.url), join(dir, name));
  await cp(new URL('../dist/', import.meta.url), join(dir, 'lib'), { recursive: true });
  ({ playQueue } = await import(pathToFileURL(join(dir, 'queue.js'))));
  ({ fillAudio, audioProgress } = await import(pathToFileURL(join(dir, 'audio.js'))));
});
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

// Exercise the actual player protocol without requesting an account or a
// microphone. Only the native WebView and the PCM sample counter are simulated.
function parallelFixture(durations, ranges, options = {}) {
  const active = new Map(), opened = [], closed = [], written = [], snapshots = [];
  let serial = 0;
  const newId = () => String(++serial).padStart(32, '0');
  const controller = new AbortController();
  const items = durations.map((duration, i) => ({ duration, group: '联调', title: '第' + i + '讲',
    url: 'https://look.tongji.edu.cn/livingroom?course_id=33&sub_id=' + (i + 1) + '&tenant_code=222' }));
  const lessonIds = items.map((_, i) => String(i + 1).repeat(32));
  const coverage = { ids: [...lessonIds], durations, ranges };
  const call = async (name, data) => {
    const { key, script } = data;
    if (name === 'audioOpen') {
      const i = items.findIndex(item => item.url === data.url);
      const entry = { i, id: newId(), duration: durations[i], url: data.url };
      opened.push(entry);
      active.set(key, entry);
      if (active.size > 2) throw new Error('不应创建第三个播放器');
      if (options.openError?.(i, opened.length)) throw new Error('无法在独立窗口加载回放，请检查登录状态或改用顺序连播。');
      return;
    }
    if (name === 'pulse') {
      if (data.ms === 1000 && options.stopRetry) controller.abort();
      return;
    }
    const s = active.get(key);
    if (name === 'audioClose') { closed.push(s.id); active.delete(key); return; }
    if (name === 'audioRun') {
      if (script.startsWith('(() => location.href)')) return s.url;
      if (script.startsWith('(function locatePlayers')) return 'ready';
      if (script.startsWith('(async function attach')) {
        s.attached = s.pos;
        return options.attachProblem || 'ready';
      }
      const [action, url, , start] = JSON.parse(script.slice(script.lastIndexOf(')(...') + 5, -1));
      assert.equal(url, s.url);
      if (action === 'prepare') s.from = s.pos = start ?? options.initial ?? 0;
      if (action === 'seek') {
        s.seeks = (s.seeks || 0) + 1;
        if (options.stopOnSeek) controller.abort();
        if (options.sourceChanged) return 'changed';
        if (s.seeks <= (options.seekFailures || 0)) return 'seek';
        s.from = s.pos = start;
      }
      if (action === 'pause' && !s.attached && s.seeks && s.seeks <= (options.seekReset || 0)) s.pos = 0;
      if (action === 'status') s.pos = Math.min(s.duration, s.pos + (options.step || 1));
      return { duration: s.duration + (s.seeks && options.jumpDuration || 0), seconds: s.pos, rate: 1,
        ended: s.pos >= s.duration, paused: action === 'pause' && !options.badPause || ['prepare','seek'].includes(action) };
    }
    if (name === 'audioDrain') {
      const delta = options.delta?.(s) || 0;
      return { seconds: s.pos - s.from - delta, heard: !options.silent, audioId: s.id };
    }
    if (name === 'audioRotate') {
      const previousId = s.id;
      assert.equal(data.audioId, previousId);
      assert.equal(data.duration, s.pos - s.from);
      assert.equal(data.range.from, s.from);
      assert.equal(data.range.to, s.pos);
      if (options.refuse) throw new Error('无法核实分段录音的接缝。');
      written.push(data.range);
      s.from = s.pos - 3;
      s.id = newId();
      if (options.stop) controller.abort();
      return { previousId, file: previousId + '.wav', audioId: s.id, seconds: 3, ...options.badRotation };
    }
    if (name === 'audioFinish') {
      written.push(data.range);
      if (options.stop) controller.abort();
      return s.id + '.wav';
    }
    throw new Error('意外调用 ' + name);
  };
  const run = () => fillAudio({ items, lessonIds, coverage, signal: controller.signal, clock: () => 0, call,
    onUpdate: rows => snapshots.push(rows) });
  return { run, coverage, opened, written, snapshots, closed };
}

test('并行原音只补核验缺口，保留 3 秒接缝且长课分段保存', async () => {
  const f = parallelFixture([12941, 13160], [[{ from: 8100, to: 12941 }], [{ from: 0, to: 13160 }]], { step: 10 });
  const rows = await f.run();
  assert.deepEqual(rows.map(r => [r.stage, r.savedParts]), [['saved',1],['saved',2]], JSON.stringify(rows));
  assert.deepEqual(f.written.map(r => [r.from, r.to]), [[8097,12941],[0,6580],[6577,13160]]);
  assert.equal(f.opened.length, 2);
  assert.equal(new Set(f.closed).size, 2);
  assert.ok(f.snapshots.some(([a,b]) => a.stage === 'playing' && b.stage === 'playing'));
  assert.ok(!f.snapshots.some(([,b]) => b.stage === 'saved' && b.savedParts < 2));
  assert.ok(f.snapshots.some(([,b]) => b.stage === 'playing' && b.savedParts === 1 &&
    b.duration === 13160 && b.from === 6577 && b.part === 2));
});

test('冷启动定位优先等同一播放器稳定。进度回弹可重试，切换、取消、位置或时长不符均不采集', async () => {
  const make = options => parallelFixture([12979.405], [[{ from: 6685.16, to: 12979.405 }]],
    { ...options, initial: 124, step: 20 });
  const correct = make({ seekFailures: 1, seekReset: 2 });
  assert.equal((await correct.run())[0].stage, 'saved');
  assert.equal(correct.opened.length, 1);
  assert.equal(correct.opened[0].seeks, 3);
  assert.equal(correct.opened[0].attached, 6682.16);
  assert.deepEqual(correct.written.map(r => [r.from, r.to]), [[6682.16, 12979.405]]);
  for (const [options, attempts, issue] of [[{ seekFailures: 5 },4,'position'], [{ seekReset: 8 },4,'position'],
    [{ sourceChanged: true },1,'signal'], [{ jumpDuration: 3 },1,'duration'], [{ stopOnSeek: true },1,'']]) {
    const f = make(options);
    const [row] = await f.run();
    assert.equal(row.stage, options.stopOnSeek ? 'stopped' : 'failed');
    assert.equal(row.issue, issue);
    assert.equal(f.opened.length, 1);
    assert.equal(f.opened[0].seeks, attempts);
    assert.equal(f.opened[0].attached, undefined);
    assert.deepEqual(f.written, []);
  }
  const late = make({ attachProblem: 'position' });
  assert.equal((await late.run())[0].issue, 'position');
  assert.deepEqual(late.written, []);
});

test('同一播放器不断流换文件，接缝或凭据有误就停止，不能退回开头重录', async () => {
  const run = options => parallelFixture([21630], [[{ from: 60, to: 21630 }]], { step: 5, ...options });
  const many = run({});
  const [row] = await many.run();
  assert.equal(row.stage, 'saved');
  assert.equal(row.savedParts, 3);
  assert.equal(row.part, 3);
  assert.equal(many.opened.length, 1);
  assert.equal(many.written.length, 3);
  assert.equal(many.written[0].from, 57);
  assert.equal(many.written[2].to, 21630);
  for (const i of [1,2]) assert.equal(many.written[i - 1].to - many.written[i].from, 3);
  for (const badRotation of [{ seconds: 0 }, { audioId: '1'.padStart(32,'0') }, { file: '' }, { previousId: '0'.repeat(32) }]) {
    const bad = run({ badRotation });
    const [result] = await bad.run();
    assert.equal(result.stage, 'failed');
    assert.equal(result.issue, 'storage');
    assert.equal(bad.opened.length, 1);
    assert.equal(bad.written.length, 1);
  }
  const fail = run({ refuse: true });
  assert.equal((await fail.run())[0].stage, 'failed');
  assert.equal(fail.written.length, 0);
  const stop = run({ stop: true });
  const [cancelled] = await stop.run();
  assert.equal(cancelled.stage, 'stopped');
  assert.equal(cancelled.savedParts, 1);
  assert.equal(stop.opened.length, 1);
  assert.equal(stop.closed.length, 1);
  assert.equal(stop.written.length, 1);
});

test('慢漂移提前归档并接续，跳变、无声及暂停未确认时不能写入完整凭据', async () => {
  const f = parallelFixture([7000], [[{ from: 0, to: 7000 }]], { step: 10, delta: s => .001 * (s.pos - s.from) });
  const rows = await f.run();
  assert.equal(rows[0].stage, 'saved', JSON.stringify(rows));
  assert.equal(f.written[0].to, 3500);
  assert.equal(f.written[1].from, 3497);
  assert.equal(f.written.at(-1).to, 7000);
  assert.equal(f.opened.length, 1);
  for (const options of [{ delta: s => s.pos >= 27 ? 2 : 0 }, { badPause: true }, { silent: true }]) {
    const bad = parallelFixture([160], [[{ from: 20, to: 130 }]], options);
    assert.equal((await bad.run())[0].stage, 'failed');
    assert.deepEqual(bad.written, []);
    assert.equal(bad.closed.length, 1);
  }
});

test('补录可跨多个缺口，取消后不重开下段，编号不符时不接触播放器', async () => {
  const coverage = [[{ from: 0, to: 32 }, { from: 80, to: 160 }]];
  const f = parallelFixture([160], coverage);
  await f.run();
  assert.deepEqual(f.written.map(r => [r.from, r.to]), [[0,32],[77,160]]);
  const stop = parallelFixture([160], coverage, { stop: true });
  assert.equal((await stop.run())[0].stage, 'stopped');
  assert.equal(stop.opened.length, 1);
  const other = parallelFixture([160], coverage);
  other.coverage.ids[0] = 'f'.repeat(32);
  await assert.rejects(other.run(), /不匹配/);
  assert.equal(other.opened.length, 0);
});

test('并行预计剩余时长只统计活动分路的缺口，一路中断后另一节仍能归档', async () => {
  const f = parallelFixture([200,140], [[{ from: 0, to: 200 }],[{ from: 35, to: 140 }]],
    { delta: s => s.i === 0 && s.pos >= 12 ? 7 : 0 });
  const rows = await f.run();
  assert.deepEqual(rows.map(row => row.stage), ['failed','saved']);
  const live = f.snapshots.find(([a,b]) => a.stage === 'failed' && b.stage === 'playing');
  const status = audioProgress(live, f.coverage);
  assert.equal(status.index, 2);
  assert.equal(status.estimate.seconds, 140 - live[1].seconds);
  assert.equal(audioProgress(rows, f.coverage).estimate.seconds, 0);
  assert.equal(audioProgress([{ stage: 'opening', seconds: 0, duration: 0 }]).estimate.seconds, null);
});

test('多课次按选择顺序补录，空闲播放器立即接下一讲，队列 ETA 包括待录项目', async () => {
  const sizes = [84, 11, 21, 12, 17];
  const f = parallelFixture(sizes, sizes.map(to => [{ from: 0, to }]));
  const result = await f.run();
  assert.ok(result.every(row => row.stage === 'saved' && row.savedParts === 1));
  assert.deepEqual(f.opened.map(s => s.i), [0, 1, 2, 3, 4]);
  assert.deepEqual(f.written.map(r => r.to), [11, 21, 12, 17, 84]);
  assert.equal(f.closed.length, 5);
  const first = f.snapshots.find(rows => rows.filter(r => r.stage === 'playing').length === 2);
  const progress = audioProgress(first, f.coverage);
  assert.equal(progress.queuedCount, 3);
  assert.equal(progress.estimate.seconds, 84);
  assert.equal(audioProgress([{ stage: 'playing', seconds: 20, duration: 40 },
    { stage: 'playing', seconds: 15, duration: 30 }, { stage: 'queued', seconds: 0, duration: 40 }]).estimate.seconds, 55);
  assert.equal(audioProgress([{ stage: 'playing', seconds: 20, duration: 40 },
    { stage: 'queued', seconds: 0, duration: 0 }]).estimate.seconds, null);
});

test('开播前加载失败只重试两次，重试沿用原缺口，已写入后不会重录，停止不会启动下一讲', async () => {
  const make = options => parallelFixture([50], [[{ from: 21, to: 50 }]], options);
  const ok = make({ openError: (i, n) => n <= 2 });
  assert.equal((await ok.run())[0].retries, 2);
  assert.equal(ok.opened.length, 3);
  assert.equal(ok.closed.length, 3);
  assert.deepEqual(ok.written.map(r => [r.from, r.to]), [[18, 50]]);
  assert.ok(ok.snapshots.some(([r]) => r.stage === 'retrying' && r.seconds === 18));
  const sizes = [31, 9, 7, 13];
  const failed = parallelFixture(sizes, sizes.map(to => [{ from: 0, to }]), { openError: i => i === 0 });
  const results = await failed.run();
  assert.equal(failed.opened.filter(r => r.i === 0).length, 3);
  assert.equal(results[0].duration, 31);
  assert.equal(results[0].issue, 'loading');
  assert.deepEqual(results.map(s => s.stage), ['failed', 'saved', 'saved', 'saved']);
  assert.equal(audioProgress(results, failed.coverage).failedCount, 1);
  const stopped = make({ openError: () => true, stopRetry: true });
  assert.equal((await stopped.run())[0].stage, 'stopped');
  assert.equal(stopped.opened.length, 1);
  const canceled = parallelFixture(sizes, sizes.map(to => [{ from: 0, to }]), { stop: true });
  assert.equal((await canceled.run())[3].stage, 'stopped');
  assert.equal(canceled.opened.length, 2);
});

function fixture({ durations = [6, 5], rate = 1, fail, cancel, resume = 0, skip = false, noAudio = false } = {}) {
  const events = [], notes = [], done = [], backups = [];
  const controller = new AbortController();
  const lessons = durations.map((_, index) => ({
    title: '机械制造技术基础 2026-10-' + (12 + index) + '第5-8节', group: '机械制造技术基础',
    url: 'https://look.tongji.edu.cn/livingroom?course_id=5&sub_id=' + (10 + index) + '&tenant_code=1',
    seconds: resume
  }));
  let i = -1, time = 0, position = 0, playing = false, recording = false;
  const hit = action => {
    events.push(action);
    if (action === cancel) controller.abort(new Error('手动取消'));
    if (action === fail) throw new Error('模拟失败 ' + action);
  };
  const state = () => ({ seconds: position, duration: durations[i], ended: position >= durations[i], rate, paused: !playing });
  const run = (override = {}) => playQueue({
    lessons, record: true, save: true, resume: true, signal: controller.signal,
    clock: () => time, update() {}, progress() {},
    open(url) { ++i; assert.equal(url, lessons[i].url); hit('open'); },
    delay(ms) {
      time += ms;
      if (playing && !skip) position = Math.min(durations[i], (Math.round(position * 1000) + rate * ms) / 1000);
    },
    complete(item) { done.push(item); hit('complete'); },
    async control(action, { url, seconds }) {
      assert.equal(url, lessons[i].url);
      if (action === 'prepare' || action === 'seek') position = seconds;
      if (action === 'prepare') events.push('at ' + seconds);
      if (action === 'play') {
        if (override.record !== false) assert.ok(recording, 'started before WeChat confirmation');
        playing = true;
      }
      if (['pause', 'release'].includes(action)) playing = false;
      if (action !== 'status') hit(action);
      return state();
    },
    async call(action, data) {
      if (action === 'sample') return typeof noAudio === 'function' ? !noAudio(position) : !noAudio;
      hit(action);
      if (action === 'start') { recording = true; backups.push(data?.backup); }
      if (action === 'finish') {
        recording = false;
        const part = backups.at(-1);
        if (override.finishReply) return override.finishReply(part, backups.length);
        if (part && !override.missingBackup) return {
          summary: '微信摘要',
          audio: { path: part.folder + '/音频/' + part.stem + ' (2).wav', seconds: 20, warning: override.backupProblem || '' }
        };
        return '微信摘要';
      }
      if (action === 'save') { notes.push(data); return data.stem + '.md'; }
    },
    ...override
  });
  return { run, events, notes, done, lessons, backups };
}

test('按音频缺口补录，逐段提前三秒，跳过已经保存的区间和末尾', async () => {
  const q = fixture({ durations: [800], resume: 799 });
  q.lessons[0].done = true;
  await q.run({ backupAudio: true, lessonIds: ['a'.repeat(32)], durations: [800],
    ranges: [[{ from: 90, to: 100 }, { from: 600, to: 630 }]] });
  assert.equal(q.notes.length, 2);
  assert.ok(q.events.includes('at 87'));
  assert.match(q.notes[0].content, /视频 01:27 – 01:4[01]/);
  assert.match(q.notes[1].content, /视频 09:57 – 10:3[01]/);
  assert.equal(q.done.length, 1);
  assert.deepEqual(q.events.filter(e => ['route','start','finish','seek','restore'].includes(e)),
    ['route','start','finish','seek','start','finish','restore']);
  const changed = fixture({ durations: [830] });
  await assert.rejects(changed.run({ backupAudio: true, durations: [800], ranges: [[{ from: 90, to: 800 }]] }), /时长/);
  assert.equal(changed.events.includes('route'), false);
});

test('录音笔最小化且停录未确认，保留麦克风保护提示，不写摘要或开启下一课', async () => {
  const f = fixture();
  const calls = [];
  await assert.rejects(f.run({ call: async action => {
    calls.push(action);
    if (action === 'sample') return true;
    if (action === 'finish') throw new Error('微信输入法 AI 录音笔已最小化。请手动确认微信 AI 录音笔是否仍在录音。');
    if (action === 'restore') throw new Error('已暂缓恢复默认麦克风。请先确认微信录音笔已停止，再点「恢复设备」。');
  }, control: async (action, { seconds }) => ({
    paused: action !== 'play', seconds: action === 'prepare' ? seconds : 6,
    duration: 6, ended: action === 'play', rate: 1
  }) }), error => {
    assert.match(recordingReason(error.message), /已暂缓恢复默认麦克风/);
    return true;
  });
  assert.equal(calls.filter(x => x === 'start').length, 1);
  assert.equal(calls.includes('save'), false);
  assert.deepEqual(f.events, ['open']);
  assert.match(recordingReason('请手动确认微信 AI 录音笔是否仍在录音。'), /立即检查/);
});

test('微信刚确认或转送刚就绪时收到安全停止，不再启动视频或下一讲', async () => {
  for (const event of ['start','transfer']) {
    const f = fixture();
    await assert.rejects(f.run({ stopRequested: () => f.events.includes(event) }), { name: 'AbortError' });
    assert.equal(f.events.filter(name => name === 'finish').length, 1);
    assert.equal(f.events.includes('play'), false);
    assert.equal(f.events.filter(name => name === 'open').length, 1);
    assert.deepEqual(f.events.slice(-3), ['finish','restore','release']);
    assert.equal(f.notes.length, 0);
  }
});

test('仅在主动开启并保存笔记时备份 WAV，按课次与分段写入可点击的相对路径', async () => {
  for (const options of [{}, { save: false, backupAudio: true }]) {
    const f = fixture({ durations: [6] });
    await f.run(options);
    assert.deepEqual(f.backups, [undefined]);
    assert.ok(!f.notes[0]?.content?.includes('.wav'));
  }
  const f = fixture({ durations: [1820, 40] });
  const results = [];
  await f.run({ backupAudio: true, audioResult: audio => results.push(audio) });
  assert.equal(results.length, 3);
  assert.deepEqual(f.backups.map(b => b.stem.slice(-4)), ['第01段','第02段','第01段']);
  assert.ok(f.backups.every(b => b.folder === '机械制造技术基础'));
  assert.match(f.notes[1].content, /微信摘要/);
  assert.match(f.notes[1].content, /\.\.\/音频\/.+%282%29\.wav\)/);
  assert.match(f.notes[1].recovery, /本段 WAV/);
  assert.notEqual(f.backups[0].stem, f.backups[2].stem);
});

test('音频备份异常保留微信摘要，不把写入缺失误报为成功', async () => {
  for (const options of [{ missingBackup: true }, { backupProblem: '音频时长异常' }]) {
    const f = fixture({ durations: [8] });
    let result;
    await f.run({ backupAudio: true, audioResult: data => { result = data; }, ...options });
    assert.match(result.warning, /异常|未收到/);
    assert.match(f.notes[0].content, /微信摘要/);
    assert.match(f.notes[0].content, /异常|未收到/);
    assert.equal(f.events.at(-1), 'restore');
  }
});

test('3:39:55 的第一节分两段写同一篇，确认保存后再换课', async () => {
  const f = fixture({ durations: [13195, 15] });
  await f.run({ splitMinutes: 120 });
  assert.deepEqual(f.notes.map(n => n.append), [false, true, false]);
  assert.equal(f.notes[0].stem, f.notes[1].stem);
  assert.notEqual(f.notes[0].stem, f.notes[2].stem);
  assert.match(f.notes[0].content, /00:00 – 2:00:00/);
  assert.match(f.notes[1].content, /2:00:00 – 3:39:55（最后一段）/);
  assert.deepEqual(f.events.filter(e => !e.startsWith('at')), [
    'open', 'prepare', 'route', 'start', 'transfer', 'play', 'pause', 'finish', 'save',
    'seek', 'start', 'transfer', 'play', 'finish', 'save', 'complete', 'release',
    'open', 'prepare', 'start', 'transfer', 'play', 'finish', 'save', 'complete', 'release', 'restore'
  ]);
});
test('按录音时间分段，倍速播放 3 小时视频时不提前分段', async () => {
  const f = fixture({ durations: [10800], rate: 2 });
  await f.run({ splitMinutes: 120 });
  assert.equal(f.notes.length, 1);
});
test('单次默认只留微信，续播回退三秒', async () => {
  const f = fixture({ durations: [100], resume: 80 });
  await f.run({ save: false });
  assert.ok(f.events.includes('at 77'));
  assert.equal(f.notes.length, 0);
  assert.equal(f.events.filter(e => e === 'finish').length, 1);
});
test('只播放不会请求录音、写盘或切换设备', async () => {
  const f = fixture();
  await f.run({ record: false, save: false });
  assert.equal(f.done.length, 2);
  assert.equal(f.events.some(e => ['route', 'restore', 'start', 'finish', 'save'].includes(e)), false);
});
for (const fail of ['route', 'start', 'transfer', 'play', 'finish', 'save']) {
  test(fail + ' 失败时退出队列并释放设备', async () => {
    const f = fixture({ fail });
    await assert.rejects(f.run(), /模拟失败/);
    assert.equal(f.done.length, 0);
    assert.equal(f.events.filter(e => e === 'open').length, 1);
    assert.equal(f.events.filter(e => e === 'restore').length, 1);
  });
}
test('微信确认期间取消，不开始播放，不写下一节', async () => {
  const f = fixture({ cancel: 'start' });
  await assert.rejects(f.run(), /手动取消/);
  assert.equal(f.events.includes('play'), false);
  assert.ok(f.events.includes('restore'));
});
test('卡住与无音频各自有超时保护', async () => {
  await assert.rejects(fixture({ skip: true }).run(), /90 秒/);
  await assert.rejects(fixture({ durations: [130], noAudio: true }).run(), /未检测到网页声音/);
});

test('同济课堂休息跨过 30 分钟分段点时继续录制，首次无声和持续无声仍有保护', async () => {
  const f = fixture({ durations: [3604], noAudio: position => position > 1750 && position < 2500 });
  await f.run();
  assert.equal(f.notes.length, 3);
  assert.equal(f.done.length, 1);
  const stalled = fixture({ durations: [3800], noAudio: position => position > 1700 });
  await assert.rejects(stalled.run(), /二十分钟未检测到网页声音.*摘要已保存/);
  assert.equal(stalled.done.length, 0);
  assert.equal(stalled.notes.length, 2);
});

const delayed = backup => ({
  recordingStopped: true, summaryPending: true,
  audio: { path: backup.folder + '/音频/' + backup.stem + ' (2).wav', seconds: 1801, warning: '' }
});

test('微信整理超过等待上限，确认录音已结束和 WAV 完整后，写入待补标记再续播', async () => {
  const f = fixture({ durations: [1840, 12] });
  const trail = [];
  const journal = recordingHistory(f.lessons, true, state => trail.push(state));
  await f.run({
    backupAudio: true, checkpoint: journal.checkpoint,
    finishReply: (backup, i) => i === 1 ? { ...delayed(backup), summary: '不能当作已确认的文字' }
      : { summary: '正式摘要', audio: delayed(backup).audio }
  });
  journal.finish('complete');
  assert.equal(f.done.length, 2);
  assert.equal(f.notes.length, 3);
  assert.ok(f.events.indexOf('save') < f.events.indexOf('seek'));
  assert.match(f.notes[0].content, /微信摘要待补/);
  assert.match(f.notes[0].content, /本段 WAV/);
  assert.doesNotMatch(f.notes[0].content, /不能当作/);
  assert.match(f.notes[1].content, /正式摘要/);
  const receipt = trail.find(e => e.stage === 'deferred');
  assert.ok(receipt && receipt.audioTo >= 1800);
  assert.equal(receipt.savedCount, 0);
  assert.equal(receipt.savedTo, 0);
  const recordedAt = trail.at(-1).deferred[0].recordedAt;
  assert.ok(recordedAt > 0 && recordedAt <= Date.now());
  assert.deepEqual(trail.at(-1).deferred, [{index: 1, part: 1, from: 0, to: receipt.audioTo, recordedAt}]);
  assert.equal(trail.at(-1).savedCount, 2);
  assert.doesNotMatch(JSON.stringify(trail), /正式摘要|\.wav|不能当作/);
  const last = lastRecording(JSON.stringify(trail.at(-1)), new Map(f.lessons.map(item => [item.url, item])), String);
  assert.match(last.text, /1 段微信摘要待补/);
  assert.equal(last.missingFrom, null);
});

test('待补记录写入失败或微信未确认结束时禁止打开下一节', async () => {
  for (const problem of ['no-wav','audio-error','foreign','zero','invalid-time','no-stop','partial','save','other-part']) {
    const f = fixture({ fail: problem === 'save' ? 'save' : undefined });
    await assert.rejects(f.run({ backupAudio: problem !== 'no-wav', finishReply: backup => {
      if (!backup) return { summaryPending: true, recordingStopped: true };
      const result = delayed(backup);
      if (problem === 'audio-error') result.audio.warning = '写入失败';
      if (problem === 'foreign') result.audio.path = '其他课程/音频/1.wav';
      if (problem === 'zero') result.audio.seconds = 0;
      if (problem === 'invalid-time') result.audio.seconds = NaN;
      if (problem === 'no-stop') delete result.recordingStopped;
      if (problem === 'partial') result.audio.path = result.audio.path.replace(' (2)', '（未完成）');
      if (problem === 'other-part') result.audio.path = result.audio.path.replace('第01段', '第02段');
      return result;
    } }), problem === 'save' ? /模拟失败 save/ : /微信摘要待核对/);
    assert.equal(f.done.length, 0);
    assert.equal(f.events.filter(x => x === 'open').length, 1);
    assert.equal(f.events.filter(x => x === 'restore').length, 1);
  }
});

test('等待微信生成摘要时保持状态更新，不提前确认写入或重置等待起点', () => {
  const events = [];
  const j = recordingHistory(fixture({ durations: [2700] }).lessons, true, state => events.push(state));
  j.checkpoint('playing', { part: 1, from: 0 });
  j.heartbeat();
  assert.equal(events.length, 1);
  j.checkpoint('finishing', { part: 1, to: 1800 });
  j.heartbeat();
  assert.equal(events.length, 3);
  assert.equal(events[2].stageSince, events[1].stageSince);
  assert.equal(events[2].seconds, 1800);
  assert.equal(events[2].savedCount, 0);
  assert.equal(events[2].savedTo, 0);
  j.finish('failed', '微信未能导出摘要');
  j.heartbeat();
  assert.equal(events.length, 4);
  assert.equal(events.at(-1).outcome, 'failed');
});

test('任务记录如实返回写入失败，清理空间后保存最新回执',()=>{
  let writable=false,latest=null;
  const task=recordingHistory([{url:'https://example.invalid/lecture'}],true,value=>{
    if (!writable) return false;
    latest=value;
    return true;
  });
  assert.equal(task.checkpoint('opening',{index:0}),false);
  assert.equal(latest,null);
  assert.equal(task.progress(3),false);
  writable=true;
  assert.equal(task.checkpoint('saved',{part:1,from:0,to:3}),true);
  assert.equal(task.finish('paused'),true);
  assert.equal(latest.savedCount,1);
  assert.equal(latest.outcome,'paused');
});
test('任务记录区分播放位置、磁盘写入、下节课和导出失败，不保存报错中的网址或正文', () => {
  const f = fixture({ durations: [4800,2400,1200] });
  const map = new Map(f.lessons.map(item => [item.url, item]));
  let raw;
  const journal = recordingHistory(f.lessons, true, state => { raw = JSON.stringify(state); });
  journal.checkpoint('opening',{index:0});
  journal.checkpoint('saved',{part:1,to:1800,file:'私人笔记/第一讲.md'});
  journal.checkpoint('playing',{part:2,from:1800});
  journal.progress(3273);
  const load = () => lastRecording(raw, map, String);
  assert.match(load().text, /录音中.*\n.*3273.*1800/);
  assert.equal(load().missingFrom, 1800);
  journal.finish('failed','课程网页未响应。https://example.org/?token=private 中断前的摘要已保存到 私人笔记');
  assert.doesNotMatch(raw, /私人笔记|token|example\.org/);
  assert.match(load().text, /课程页面未能响应/);
  assert.equal(load().remaining.length, 3);
  journal.checkpoint('complete',{index:0});
  assert.deepEqual(load().remaining, f.lessons.slice(1).map(item => item.url));
  journal.checkpoint('opening',{index:1});
  journal.checkpoint('starting',{part:1,from:96});
  journal.checkpoint('finishing',{part:1,to:123});
  journal.finish('failed','微信未能导出摘要');
  assert.match(load().text, /微信.*\n.*123.*尚无写入确认/);
  assert.equal(load().missingFrom, 96);
  map.delete(f.lessons[2].url);
  assert.deepEqual(load().remaining,[f.lessons[1].url]);
  journal.finish('complete');
  assert.deepEqual(load().remaining,[]);
  assert.equal(load().missingFrom, null);
  assert.equal(lastRecording('{', map, String), undefined);
});
test('补录未写入的段落从上次保存点提前三秒开始，不从失败时的播放进度开始', async () => {
  const f = fixture({durations:[3300], resume:3273});
  await f.run({resumeFrom:1800});
  assert.ok(f.events.includes('at 1797'));
  assert.equal(f.notes[0].append, false);
  assert.match(f.notes[0].content, /29:57 – 55:00/);
});

test('同济 99 分 55 秒回放默认按 30 分钟存入同一篇，首段在第 55 分钟前已写入', async () => {
  const f = fixture({ durations: [5994.539] });
  await f.run();
  assert.deepEqual(f.notes.map(n => n.append), [false, true, true, true]);
  assert.equal(new Set(f.notes.map(n => n.stem)).size, 1);
  assert.match(f.notes[0].content, /00:00 – 30:00/);
  assert.match(f.notes[3].content, /1:30:00 – 1:39:54（最后一段）/);
  assert.match(f.notes[2].recovery, /^# 机械制造技术基础/);
  assert.match(f.notes[2].recovery, /## 第 3 段 · 视频 1:00:00 – 1:30:00/);
});

function interrupted({ at = 3273, manual = false, fail = '', media = 'pause', save = true, stop = false } = {}) {
  let now = 0, pos = 0, blocked = false, fixed = false, paused = true;
  const events = [], notes = [], stages = [], completed = [];
  const item = { title: '同济回放 2026-12-16第1-2节', group:'同济回放',
    url:'https://look.tongji.edu.cn/livingroom?course_id=42&sub_id=1&tenant_code=2' };
  const run = () => playQueue({
    lessons: [item], record: true, save, resume: true, signal: new AbortController().signal,
    clock: () => now, update() {}, progress() {}, open() {},
    stopRequested: () => stop && pos >= at, complete: x => completed.push(x),
    checkpoint: (type, detail) => stages.push({ type, ...detail }),
    delay(ms) {
      now += ms;
      if (!blocked && !paused) pos = Math.min(5994.539, (Math.round(pos * 1000) + ms) / 1000);
      if (pos >= at && !fixed && !stop) blocked = true;
    },
    control(action, { seconds }) {
      if (action === 'prepare' || action === 'seek') pos = seconds;
      if (['prepare','pause','seek','release'].includes(action)) paused = true;
      if (action === 'play' || action === 'recover') paused = false;
      if (action === 'recover') { events.push(action); blocked = false; fixed = true; }
      if (blocked && media === 'error') throw new Error('播放器异常');
      if (blocked && media === 'loading') {
        if (now / 1000 > at + 4) { blocked = false; fixed = true; }
        throw Object.assign(new Error('缓冲'), { code: 'loading' });
      }
      return { seconds: pos, duration: 5994.539, ended: pos >= 5994.539, manualPause: blocked && manual,
        paused: blocked || paused };
    },
    call(action, data) {
      if (action === 'sample') return true;
      events.push(action);
      if (fail && action === fail) throw new Error('模拟失败 ' + action);
      if (action === 'finish') return '已核验的微信摘要';
      if (action === 'save') { notes.push(data); return '同济回放/第一讲.md'; }
    }
  });
  return { run, events, notes, stages, completed };
}

test('54:33 意外暂停只恢复原播放器，短暂缓冲无需重启录音', async () => {
  for (const media of ['pause','loading']) {
    const f = interrupted({ media });
    await f.run();
    assert.equal(f.events.filter(e => e === 'recover').length, media === 'pause' ? 1 : 0);
    assert.equal(f.completed.length, 1);
    assert.equal(f.notes.length, 4);
  }
});
test('手动暂停不自动重播，超时会结存片段，进度不误报完课', async () => {
  const f = interrupted({ manual: true });
  await assert.rejects(f.run(), /90 秒.*摘要已保存/);
  assert.ok(!f.events.includes('recover'));
  assert.equal(f.completed.length, 0);
  assert.equal(f.notes.length, 2);
  assert.equal(f.notes[1].append, true);
  assert.match(f.notes[1].content, /54:33（中断前，非整节）/);
});
test('人为暂停跨过分段边界时不会重开录音或跳过人工暂停', async () => {
  const f = interrupted({ at: 1796, manual: true });
  await assert.rejects(f.run(), /90 秒.*摘要已保存/);
  assert.equal(f.events.filter(event => event === 'start').length, 1);
  assert.equal(f.notes.length, 1);
  assert.ok(!f.events.includes('recover'));
  assert.match(f.notes[0].content, /中断前/);
});
test('媒体失效后先静音，按最后确认的进度保存，识别不了微信笔记也不重复结束会话', async () => {
  const f = interrupted({ media: 'error' });
  await assert.rejects(f.run(), /播放器异常.*摘要已保存/);
  assert.deepEqual(f.events.slice(-4), ['hold','finish','save','restore']);
  assert.equal(f.completed.length, 0);
  for (const fail of ['finish','save']) {
    const x = interrupted({ media: 'error', at: 4, fail });
    await assert.rejects(x.run(), /未能自动保存/);
    assert.equal(x.events.filter(e => e === 'finish').length, 1);
    assert.equal(x.events.at(-1), 'restore');
  }
});
test('提前结束并保存会写入本段，单节未选择本地保存时异常不导出', async () => {
  const f = interrupted({ at: 6, stop: true });
  await assert.rejects(f.run(), /本段已保存/);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].content, /中断前/);
  assert.equal(f.completed.length, 0);
  const g = interrupted({ media: 'error', at: 5, save: false });
  await assert.rejects(g.run(), /播放器异常/);
  assert.equal(g.notes.length, 0);
  assert.ok(!g.events.includes('finish'));
});

function reconnect({ changed = '', repeated = false, diskError = false, media = 'pagefault', manual = false } = {}) {
  const f = fixture({ durations: [25] });
  const events = [];
  let time = 0, seconds = 0, moving = false, broken = false, opens = 0, saves = 0;
  function state() {
    return { seconds: opens && changed === 'seek' ? 0 : seconds, paused: !moving,
      duration: opens && changed === 'duration' ? 40 : 25, ended: seconds >= 25,
      manualPause: manual && !moving && seconds >= 8,
      url: opens && changed === 'url' ? f.lessons[0].url.replace('sub_id=10', 'sub_id=9') : f.lessons[0].url };
  }
  const run = () => f.run({
    clock: () => time,
    call(action, data) {
      if (action === 'sample') return true;
      events.push(action);
      if (action === 'finish') return '核对的摘要';
      if (action === 'save') {
        if (diskError) throw new Error('无法写入磁盘');
        assert.equal(data.append, !!saves);
        saves++;
        return '笔记.md';
      }
    },
    reopen(url) {
      assert.equal(saves, 1);
      assert.equal(url, f.lessons[0].url);
      events.push('reopen');
      broken = false;
      opens++;
    },
    control(action, opts) {
      if (action === 'release') return;
      if (action === 'prepare') {
        if (opens) assert.equal(opts.seconds, 5);
        moving = false; seconds = opts.seconds;
      }
      if (broken && media !== 'freeze') throw Object.assign(new Error('网页失效'), { code: media });
      if (action === 'play') moving = true;
      if (action === 'pause') moving = false;
      return state();
    },
    delay(ms) {
      time += ms;
      if (!moving || broken) return;
      seconds = Math.min(25, Math.round(seconds * 1000 + ms) / 1000);
      if (seconds >= 8.8 && (!opens || repeated)) {
        broken = true;
        if (media === 'freeze') { seconds = 8; if (manual) moving = false; }
      }
    }
  });
  return { run, events, done: f.done };
}

test('播放页失效、长期缓冲或播放停滞时，确认笔记写入后原课回退三秒续录', async () => {
  for (const media of ['pagefault', 'error', 'loading', 'freeze']) {
    const f = reconnect({ media });
    await f.run();
    assert.deepEqual(f.events, ['route','start','transfer','hold','finish','save','reopen','start','transfer','finish','save','restore']);
    assert.equal(f.done.length, 1);
  }
});

test('重开的课次地址、时长、定位任一变化均不能开始新的录音', async () => {
  for (const changed of ['url','duration','seek']) {
    const f = reconnect({ changed });
    await assert.rejects(f.run(), /不一致/);
    assert.equal(f.events.filter(s => s === 'start').length, 1);
    assert.equal(f.events.at(-1), 'restore');
    assert.equal(f.done.length, 0);
  }
});

test('只允许重开一次，手动暂停、主动换课、导出失败均不重开', async () => {
  const repeat = reconnect({ repeated: true });
  await assert.rejects(repeat.run(), /中断前的摘要已保存/);
  assert.equal(repeat.events.filter(s => s === 'reopen').length, 1);
  for (const options of [{media:'changed'}, {diskError:true}, {media:'freeze',manual:true}]) {
    const fault = reconnect(options);
    await assert.rejects(fault.run());
    assert.equal(fault.events.includes('reopen'), false);
    assert.equal(fault.events.filter(s => s === 'finish').length, 1);
    assert.equal(fault.events.at(-1), 'restore');
  }
});
