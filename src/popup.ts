import { DEFAULT_VOLUME, SETTINGS_KEY, readSettings, sendCommand } from './protocol.js';
import type { Command, RouteSettings, RouteState } from './protocol.js';
import { initLibrary } from './library.js';

const summary = document.querySelector<HTMLElement>('#route-summary')!;
const status = document.querySelector<HTMLElement>('#route-status')!;
const source = document.querySelector<HTMLElement>('#source-title')!;
const hint = document.querySelector<HTMLElement>('#route-hint')!;
const errorMessage = document.querySelector<HTMLElement>('#error')!;
const start = document.querySelector<HTMLButtonElement>('#start')!;
const pause = document.querySelector<HTMLButtonElement>('#toggle-pause')!;
const stop = document.querySelector<HTMLButtonElement>('#stop')!;
const settingsButton = document.querySelector<HTMLButtonElement>('#open-settings')!;
const inputMeter = document.querySelector<HTMLMeterElement>('#input-meter')!;
const cableMeter = document.querySelector<HTMLMeterElement>('#cable-meter')!;
const volumeSlider = document.querySelector<HTMLInputElement>('#monitor-volume')!;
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
let quietSamples = 0;
let commandRevision = 0;
let settingsRevision = 0;
let pollTimer: number | undefined;
let volumeTimer: number | undefined;
let closed = false;
const disableCourses = initLibrary((course) => void run({ type: 'course', course }));

function setText(element: HTMLElement, content: string, hideIfEmpty = false): void {
  if (element.textContent !== content) element.textContent = content;
  if (hideIfEmpty) element.hidden = content === '';
}

function refreshVolumeLabel(): void {
  const value = `${volumeSlider.value}%`;
  setText(volumeValue, value);
  volumeSlider.setAttribute('aria-valuetext', value);
}

function routeHint(): string {
  if (statusError || state?.status === 'error') return '';
  if (state?.preparing || pending === 'course') return '请保持此标签页打开。';
  if (state?.courseUrl && state.status === 'running') {
    return quietSamples >= silenceSamples ? '当前课程暂无声音，请检查播放器。'
      : '已确认微信开始录音。下课后请在录音笔中结束录音。';
  }
  if (state?.status === 'running') {
    return quietSamples >= silenceSamples
      ? '当前标签页暂无声音。'
      : '请在微信输入法 AI 录音笔中开始录音。';
  }
  if (state?.status === 'paused') return '听课继续，虚拟设备暂时静音。';
  if (settings === null) return '请先在设备设置中选择听课和转送设备。';
  if (settings) return '从需要转送的课程标签页打开此弹窗。';
  return '';
}

function render(): void {
  const current = state?.status;
  const active = current === 'running' || current === 'paused';
  const busy = pending !== undefined && pending !== 'volume';
  summary.dataset.state = statusError ? 'error' : current ?? 'loading';
  const launching = pending === 'course' || Boolean(state?.preparing);
  setText(status, statusError ? '暂时无法读取状态' : launching ? state?.preparing || '正在准备课程…'
    : current ? stateLabels[current] : '正在读取状态…');
  const title = state?.title ?? (active ? '课程标签页' : '');
  setText(source, title ? `来源 · ${title}` : '', true);
  source.title = title;
  setText(hint, routeHint(), true);
  setText(errorMessage, actionError || statusError || state?.error || settingsError, true);

  start.disabled = busy || !current || Boolean(statusError) || active || !settings;
  disableCourses(start.disabled);
  pause.disabled = busy || !active || launching;
  // A failed status read does not prove that capture has ended.
  stop.disabled = pending !== 'course' && (busy || (!active && !statusError && current !== 'error'));
  setText(stop, launching ? '取消' : current === 'error' && !statusError ? '清除' : '停止');
  setText(start, pending === 'start' ? '正在启动…' : '开始转送');
  setText(pause, current === 'paused' ? '恢复转送' : '暂停转送');

  inputMeter.value = active && !statusError ? state?.inputLevel ?? 0 : 0;
  cableMeter.value = current === 'running' && !statusError ? state?.cableLevel ?? 0 : 0;
  volumeSlider.disabled = busy || launching || Boolean(statusError) || (!active && !settings);
  if (pending !== 'volume' && requestedVolume === undefined) {
    volumeSlider.value = String(Math.round(100 * (state?.monitorVolume ?? settings?.monitorVolume ?? DEFAULT_VOLUME)));
  }
  refreshVolumeLabel();
}

async function refreshSettings(): Promise<void> {
  const revision = ++settingsRevision;
  try {
    const stored = await readSettings();
    if (revision !== settingsRevision) return;
    settings = stored;
    settingsError = '';
  } catch (error) {
    if (revision !== settingsRevision) return;
    settingsError = error instanceof Error ? error.message : '无法读取设备设置。';
  }
  render();
}

function schedulePoll(immediate = false): void {
  window.clearTimeout(pollTimer);
  if (closed || document.hidden || pending) return;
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
  if (pending && pending !== 'volume' && !(pending === 'course' && command.type === 'stop')) return;
  if (command.type !== 'volume') sendRequestedVolume();
  // The worker serializes commands. A slow volume write must not block stop
  // or overwrite a newer slider position when its response arrives.
  const revision = ++commandRevision;
  window.clearTimeout(pollTimer);
  pending = command.type;
  actionError = '';
  render();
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
  void run({ type: pending !== 'course' && state?.status === 'error' && !statusError ? 'clearError' : 'stop' });
});
settingsButton.addEventListener('click', async () => {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (error) {
    actionError = error instanceof Error ? error.message : '无法打开设备设置。';
    render();
  }
});
volumeSlider.addEventListener('input', () => {
  requestedVolume = Number(volumeSlider.value) / 100;
  refreshVolumeLabel();
  volumeTimer ??= window.setTimeout(sendRequestedVolume, volumeInterval);
});
volumeSlider.addEventListener('change', sendRequestedVolume);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && SETTINGS_KEY in changes) void refreshSettings();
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
