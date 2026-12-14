import { DEFAULT_VOLUME, SETTINGS_KEY, SPEAKER_KEY, readAudibleVolume, readSettings, sendCommand, switchSpeakers } from './protocol.js';
import type { Command, RouteSettings, RouteState } from './protocol.js';
import { initLibrary } from './library.js';
import { formatTime } from './progress.js';

const summary = document.querySelector<HTMLElement>('#route-summary')!;
const deviceMode = document.querySelector<HTMLElement>('#device-mode')!;
const status = document.querySelector<HTMLElement>('#route-status')!;
const source = document.querySelector<HTMLElement>('#source-title')!;
const hint = document.querySelector<HTMLElement>('#route-hint')!;
const errorMessage = document.querySelector<HTMLElement>('#error')!;
const start = document.querySelector<HTMLButtonElement>('#start')!;
const pause = document.querySelector<HTMLButtonElement>('#toggle-pause')!;
const stop = document.querySelector<HTMLButtonElement>('#stop')!;
const settingsButton = document.querySelector<HTMLButtonElement>('#open-settings')!;
const recover = document.querySelector<HTMLButtonElement>('#recover-note')!;
const inputMeter = document.querySelector<HTMLMeterElement>('#input-meter')!;
const cableMeter = document.querySelector<HTMLMeterElement>('#cable-meter')!;
const volumeSlider = document.querySelector<HTMLInputElement>('#monitor-volume')!;
const quiet = document.querySelector<HTMLInputElement>('#quiet-mode')!;
const volumeValue = document.querySelector<HTMLOutputElement>('#monitor-value')!;

const stateLabels = {
  stopped: '已停止',
  running: '正在转送',
  paused: '已暂停转送',
  error: '转送出错',
};
const meterInterval = 350;
const idleInterval = 2000;
const volumeInterval = 60;
const silenceLevel = 0.12;
const silenceSamples = 4;

let state: RouteState | undefined;
let settings: RouteSettings | null | undefined;
let pending: Command['type'] | undefined;
let actionError = '';
let statusError = '';
let settingsError = '';
let requestedVolume: number | undefined;
let audibleVolume = 0.5;
let quietSamples = 0;
let commandRevision = 0;
let settingsRevision = 0;
let pollTimer: number | undefined;
let volumeTimer: number | undefined;
let closed = false;
let speakers: boolean | undefined;
const disableCourses = initLibrary((course, saveNote) => void run({ type: 'course', course, saveNote }),
  (courseName, lessons, resumeFirst) => void run({ type: 'batch', courseName, lessons, resumeFirst }));

function setText(element: HTMLElement, content: string, hideIfEmpty = false): void {
  if (element.textContent !== content) element.textContent = content;
  if (hideIfEmpty) element.hidden = content === '';
}

function refreshVolumeLabel(): void {
  quiet.checked = volumeSlider.value === '0';
  if (!quiet.checked) audibleVolume = Number(volumeSlider.value) / 100;
  const value = `${volumeSlider.value}%`;
  setText(volumeValue, value);
  volumeSlider.setAttribute('aria-valuetext', value);
}

function routeHint(): string {
  if (statusError || state?.status === 'error') return '';
  if (state?.waitingSince) return state.continuingSegment
    ? '视频已暂停。存好这段摘要后将从原位置续录，请勿拖动进度或切换笔记。'
    : '微信生成摘要可能需要几分钟。请保持录音笔打开，勿切换笔记。';
  if (state?.preparing || pending === 'course' || pending === 'batch') return '请保持课程标签页和微信录音笔窗口打开。';
  if (state?.batch && state.status === 'running') {
    return quietSamples >= silenceSamples ? '当前课程暂无声音，请检查播放器。' : '长课约每 2 小时暂停存一段，再继续播放。中途停止需在微信手动结束录音。';
  }
  if (state?.courseUrl && state.status === 'running') {
    return quietSamples >= silenceSamples ? '当前课程暂无声音，请检查播放器。'
      : '已确认微信开始录音。本次不自动分段，长课建议使用连播。请在微信手动结束录音。';
  }
  if (state?.status === 'running') {
    return quietSamples >= silenceSamples
      ? '当前标签页暂无声音。'
      : '请在微信输入法 AI 录音笔中开始录音。';
  }
  if (state?.status === 'paused') return state.monitorVolume
    ? '听课继续，虚拟设备暂时静音。' : '视频继续播放，本机和转送都已静音。';
  if (settings === null) return '可以先识别课程。录音前请点右上角「设备设置」，选择虚拟音频线。';
  if (settings) return '';
  return '';
}

function render(): void {
  const current = state?.status;
  const active = current === 'running' || current === 'paused';
  const busy = pending !== undefined && pending !== 'volume';
  summary.dataset.state = statusError ? 'error' : current ?? 'loading';
  const launching = pending === 'course' || pending === 'batch' || Boolean(state?.preparing);
  document.querySelector('main')!.classList.toggle('routing', !!active || launching);
  deviceMode.hidden = speakers === undefined || active || launching || !settings;
  setText(deviceMode, speakers ? '任务期间切换麦克风和扬声器，其他应用的声音也可能录入。'
    : '任务期间只切换麦克风，结束后自动恢复。');
  summary.hidden = !active && !launching && !statusError && current !== 'error' && settings !== null && !state?.batch;
  start.hidden = !!active || launching;
  pause.hidden = !active && !launching;
  stop.hidden = !active && !launching && current !== 'error' && !statusError;
  const waiting = state?.waitingSince ? '等待微信摘要 · ' + formatTime((Date.now() - state.waitingSince) / 1000) : '';
  const previous = state?.lookupFailedAt && new Date(state.lookupFailedAt).toLocaleTimeString('zh-CN',
    { hour: '2-digit', minute: '2-digit', hour12: false });
  setText(status, statusError ? '暂时无法读取状态' : waiting ? waiting : launching ? state?.preparing || '正在准备课程…'
    : current === 'stopped' && settings === null ? '首次使用'
    : current === 'error' && previous ? `上次查找回放失败 · ${previous}`
    : current === 'running' && state?.courseUrl && state.batch ? '微信已开始录音'
    : current ? stateLabels[current] : '正在读取状态…');
  const title = state?.title ?? (active ? '课程标签页' : '');
  setText(source, title ? `来源 · ${title}` : '', true);
  source.title = title;
  setText(hint, routeHint(), true);
  setText(document.querySelector<HTMLElement>('#batch-state')!, state?.batch || '', true);
  setText(errorMessage, actionError || statusError || (!launching && (state?.error || state?.monitorError)) || settingsError, true);
  recover.hidden = !state?.canRecover || active || launching;

  start.disabled = busy || !current || Boolean(statusError) || active || !settings;
  disableCourses(start.disabled);
  pause.disabled = busy || !active || launching;
  // A failed status read does not prove that capture has ended.
  stop.disabled = pending !== 'course' && pending !== 'batch' && (busy || (!active && !statusError && current !== 'error'));
  setText(stop, waiting ? '取消等待' : launching ? '取消' : current === 'error' && !statusError ? '清除' : '停止');
  setText(start, pending === 'start' ? '正在启动…' : '手动转送');
  setText(pause, current === 'paused' ? '恢复转送' : '暂停转送');

  inputMeter.value = active && !statusError ? state?.inputLevel ?? 0 : 0;
  cableMeter.value = current === 'running' && !statusError ? state?.cableLevel ?? 0 : 0;
  volumeSlider.disabled = busy || launching || Boolean(statusError) || (!settings?.monitorDeviceId && !state?.monitorVolume);
  quiet.disabled = volumeSlider.disabled;
  quiet.parentElement!.title = settings?.monitorDeviceId
    ? '录音和转送时关闭本机课程声音，微信仍可录音' : '想边录边听，请先在设备设置里选择听课设备。';
  if (pending !== 'volume' && requestedVolume === undefined) {
    volumeSlider.value = String(Math.round(100 * (state?.monitorVolume ?? settings?.monitorVolume ?? DEFAULT_VOLUME)));
  }
  refreshVolumeLabel();
}

async function refreshSettings(): Promise<void> {
  const revision = ++settingsRevision;
  try {
    const [stored, mode, previous] = await Promise.all([readSettings(), switchSpeakers(), readAudibleVolume()]);
    if (revision !== settingsRevision) return;
    settings = stored;
    speakers = mode;
    audibleVolume = previous;
    settingsError = '';
  } catch (error) {
    if (revision !== settingsRevision) return;
    settingsError = error instanceof Error ? error.message : '无法读取设备设置。';
  }
  render();
}

function schedulePoll(immediate = false): void {
  window.clearTimeout(pollTimer);
  if (closed || document.hidden) return;
  if (pending === 'course' || pending === 'batch') {
    // A long lookup must not hide the failing date or supersede the start
    // command's eventual result. Only show intermediate preparation states.
    const revision = commandRevision;
    pollTimer = window.setTimeout(async () => {
      const next = await sendCommand({ type: 'status' }).catch(() => undefined);
      if (closed || revision !== commandRevision || !pending) return;
      if (next?.preparing) {
        state = next;
        render();
      }
      schedulePoll();
    }, 500);
    return;
  }
  if (pending) return;
  const active = state?.status === 'running' || state?.status === 'paused';
  const interval = active && !statusError ? meterInterval : idleInterval;
  pollTimer = window.setTimeout(() => void poll(), immediate ? 0 : interval);
}

async function poll(): Promise<void> {
  const revision = ++commandRevision;
  try {
    const next = await sendCommand({ type: 'status' });
    // A status reply can arrive after a button command starts.
    if (revision !== commandRevision || closed) return;
    const stillQuiet = next.status === 'running' && (next.inputLevel ?? 0) < silenceLevel;
    quietSamples = stillQuiet ? Math.min(quietSamples + 1, silenceSamples) : 0;
    state = next;
    statusError = '';
  } catch (error) {
    if (revision !== commandRevision || closed) return;
    statusError = error instanceof Error ? error.message : '无法连接扩展后台。';
  }
  render();
  schedulePoll();
}

async function run(command: Command): Promise<void> {
  if (pending && pending !== 'volume' && !((pending === 'course' || pending === 'batch') && command.type === 'stop')) return;
  if (command.type !== 'volume') sendRequestedVolume();
  // The worker serializes commands. A slow volume write must not block stop
  // or overwrite a newer slider position when its response arrives.
  const revision = ++commandRevision;
  window.clearTimeout(pollTimer);
  pending = command.type;
  actionError = '';
  render();
  schedulePoll();
  try {
    const next = await sendCommand(command);
    if (revision !== commandRevision || closed) return;
    state = next;
    statusError = '';
    if (command.type !== 'volume') quietSamples = 0;
  } catch (error) {
    if (revision === commandRevision) {
      actionError = error instanceof Error ? error.message : '执行转送命令失败。';
    }
  } finally {
    if (revision === commandRevision && !closed) {
      pending = undefined;
      render();
      schedulePoll();
    }
  }
}

function sendRequestedVolume(): void {
  window.clearTimeout(volumeTimer);
  volumeTimer = undefined;
  if (requestedVolume === undefined) return;
  const volume = requestedVolume;
  requestedVolume = undefined;
  void run({ type: 'volume', volume });
}

start.addEventListener('click', () => void run({ type: 'start' }));
pause.addEventListener('click', () => void run({ type: state?.status === 'paused' ? 'resume' : 'pause' }));
stop.addEventListener('click', () => {
  void run({ type: pending !== 'course' && pending !== 'batch' && state?.status === 'error' && !statusError ? 'clearError' : 'stop' });
});
recover.addEventListener('click', async () => {
  try { await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#recover') }); }
  catch { actionError = '请在设置中打开「手动补存一节课的笔记」。'; render(); }
});
settingsButton.addEventListener('click', async () => {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (error) {
    actionError = error instanceof Error ? error.message : '无法打开设备设置。';
    render();
  }
});
quiet.addEventListener('change', () => {
  volumeSlider.value = quiet.checked ? '0' : String(Math.max(1, Math.round(100 * audibleVolume)));
  requestedVolume = Number(volumeSlider.value) / 100;
  refreshVolumeLabel();
  sendRequestedVolume();
});
volumeSlider.addEventListener('input', () => {
  requestedVolume = Number(volumeSlider.value) / 100;
  refreshVolumeLabel();
  volumeTimer ??= window.setTimeout(sendRequestedVolume, volumeInterval);
});
volumeSlider.addEventListener('change', sendRequestedVolume);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (SETTINGS_KEY in changes || SPEAKER_KEY in changes)) void refreshSettings();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) sendRequestedVolume();
  schedulePoll(true);
});
window.addEventListener('pagehide', () => {
  closed = true;
  window.clearTimeout(pollTimer);
  sendRequestedVolume();
}, { once: true });

void refreshSettings();
void poll();
