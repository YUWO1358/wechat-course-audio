import { recordAudio } from './audio.js?v=0.4.0.19';
import { lastRecording } from './history.js?v=0.4.0.19';
import { estimate, time } from './study.js?v=0.4.0.19';

export function resumableTask(raw, courses) {
  const last = lastRecording(raw, courses, time);
  if (!last?.remaining.length) return null;
  const data = JSON.parse(raw);
  if (!/^[0-9a-f]{32}$/.test(data.taskId) || !data.save ||
      !['failed', 'paused', 'active', 'stopped'].includes(data.outcome)) return null;
  const first = data.index + (data.stage === 'complete' ? 1 : 0);
  if (first < 0 || last.remaining.length !== data.urls.length - first) return null;
  return { taskId: data.taskId, outcome: data.outcome === 'active' ? 'interrupted' : data.outcome,
    study: !!data.study, local:!!data.local, autoLocal:!!data.autoLocal, remaining: last.remaining.length, backupAudio: !!data.backupAudio, splitMinutes: data.splitMinutes };
}

export function updateEstimate(controller) {
  controller.estimate = estimate(controller.entries, Math.max(0, (controller.index || 1) - 1),
    controller.position || 0, controller.coverage?.ranges);
}

// A prior helper failure cannot authorize another device change. Once the
// original routing has been released and checked, only the isolated replay
// capture can run. Never fall back to a microphone, desktop or different site.
export async function captureMissing({ items, first, controller, call, ensureSchool, study, update, history, complete, checkpoint }) {
  if (!items.slice(first).every(item => item.url.startsWith('https://look.tongji.edu.cn/livingroom?')))
    throw new Error('当前课程不支持独立保存网页音轨，请先检查微信录音笔。');
  const { signal } = controller;
  function check() {
    signal.throwIfAborted();
    if (controller.graceful) throw new DOMException('本次任务已暂停，已保留录制的音频。', 'AbortError');
  }
  check();
  if (!controller.local && !await call('safeForFallback')) throw new Error('请先确认微信已停录并恢复设备。');
  check();
  controller.fallback = !controller.local;
  await ensureSchool();
  for (let i = first; i < items.length; i++) {
    check();
    const item = items[i], prefix = (i + 1) + ' / ' + items.length +
      (controller.local ? ' · 本地录制 · ' : ' · 微信不可用，独立保存 WAV · ');
    const remaining = await study.remap([item]);
    if (!remaining.items.length) {
      await complete(item, { duration: item.duration, seconds: item.duration });
      checkpoint('complete', { index: i });
      continue;
    }
    const windows = remaining.ranges[0];
    checkpoint('opening', { index: i });
    let final,part=0;
    for (const gap of windows) {
      check();
      let logged = 0, started = false;
      const from = Math.max(0, gap.from - 3);
      const [result] = await recordAudio({
        items: [item], signal, call, lessonIds: remaining.ids, windows: [gap], checkpoint: () => controller.graceful,
        segment: !!controller.local, segmentSeconds: controller.local ? (controller.splitMinutes || 30)*60 : 7200,
        onCommit(detail) {
          checkpoint('saved', { ...detail, part:++part, partial:true });
          checkpoint('playing', { part:part+1, from:Math.max(0,detail.to-3) });
        },
        onUpdate([row]) {
          if (!started && row.stage === 'playing') {
            started = true;
            checkpoint('playing', { part:part+1, from });
          }
          if (row.stage === 'playing') {
            controller.part=part+1;
            controller.position = row.seconds;
            controller.duration = row.duration;
            controller.audioConfirmed = !!row.heard;
            item.duration = row.duration;
            updateEstimate(controller);
            if (Date.now() - logged >= 5000) { history.progress(row.seconds); logged = Date.now(); }
          }
          update(item.title, prefix + (row.duration ? time(row.seconds) + ' / ' + time(row.duration) : '正在打开回放'));
        }
      });
      if (result.stage !== 'saved') { check(); throw new Error(result.reason || '独立音轨写入失败，已保留未完成部分。'); }
      final = result;
      checkpoint(controller.local?'saved':'deferred', { part:++part, from:result.from ?? from, to: result.seconds, recordedAt: Date.now(), audioId: result.audioId });
      check();
    }
    await complete(item, final);
    checkpoint('complete', { index: i });
  }
}

export function taskArchive(raw) {
  try {
    const rows = JSON.parse(raw);
    if (Array.isArray(rows)) return rows.filter(r => r && /^[a-f0-9]{32}$/.test(r.taskId) && Number.isFinite(r.stamp)).slice(0, 50);
  } catch { /* An invalid display history never invalidates recording progress. */ }
  return [];
}
