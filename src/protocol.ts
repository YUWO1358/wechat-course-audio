import type { Course } from './courses.js';

export const SETTINGS_KEY = 'routeSettings';
export const RECOVERY_KEY = 'unfinishedNote';
export const SPEAKER_KEY = 'switchSpeakersDuringTask';
export async function switchSpeakers(): Promise<boolean> {
  return (await chrome.storage.local.get(SPEAKER_KEY))[SPEAKER_KEY] !== false;
}
export const DEFAULT_VOLUME = 0;
const MONITOR_VOLUME_KEY = 'monitorVolume';
const QUIET_KEY = 'quietMonitor';
const AUDIBLE_VOLUME_KEY = 'audibleMonitorVolume';

export interface RouteSettings {
  monitorDeviceId: string;
  cableDeviceId: string;
  monitorVolume: number;
}

export interface RouteState {
  status: 'stopped' | 'running' | 'paused' | 'error';
  title?: string;
  tabId?: number;
  inputLevel?: number;
  cableLevel?: number;
  monitorVolume?: number;
  monitorError?: string;
  error?: string;
  lookupFailedAt?: number;
  courseUrl?: string;
  preparing?: string;
  waitingSince?: number;
  continuingSegment?: boolean;
  canRecover?: boolean;
  batch?: string;
}

export interface ResumePoint {
  url: string;
  seconds: number;
  duration: number;
}

export type Command =
  | { type: 'course'; course: Course; saveNote?: boolean }
  | { type: 'batch'; courseName: string; lessons: Course[]; resumeFirst?: ResumePoint }
  | { type: 'status' | 'start' | 'pause' | 'resume' | 'stop' | 'clearError' }
  | { type: 'volume'; volume: number };

export function normalizeVolume(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : DEFAULT_VOLUME;
}

export function validDeviceId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && value !== 'default' && value !== 'communications';
}

// A pre-upgrade volume is only a preference for an explicit unmute.
// It must never cause the first recording after upgrade to play aloud.
export async function readAudibleVolume(): Promise<number> {
  const values = await chrome.storage.local.get([AUDIBLE_VOLUME_KEY, MONITOR_VOLUME_KEY, SETTINGS_KEY]);
  const old = values[SETTINGS_KEY];
  return normalizeVolume(values[AUDIBLE_VOLUME_KEY]) || normalizeVolume(values[MONITOR_VOLUME_KEY])
    || normalizeVolume(old && typeof old === 'object' && 'monitorVolume' in old ? old.monitorVolume : undefined) || 0.5;
}

export async function readSettings(): Promise<RouteSettings | null> {
  const values = await chrome.storage.local.get([SETTINGS_KEY, MONITOR_VOLUME_KEY, QUIET_KEY]);
  const stored = values[SETTINGS_KEY];
  if (!stored || typeof stored !== 'object' || !('monitorDeviceId' in stored)
    || !('cableDeviceId' in stored) || (stored.monitorDeviceId !== '' && !validDeviceId(stored.monitorDeviceId))
    || !validDeviceId(stored.cableDeviceId)
    || stored.monitorDeviceId === stored.cableDeviceId) {
    return null;
  }
  return {
    monitorDeviceId: stored.monitorDeviceId,
    cableDeviceId: stored.cableDeviceId,
    monitorVolume: stored.monitorDeviceId && values[QUIET_KEY] === false
      ? normalizeVolume(values[MONITOR_VOLUME_KEY]) : DEFAULT_VOLUME,
  };
}

export async function writeMonitorVolume(value: number): Promise<void> {
  const volume = normalizeVolume(value);
  await chrome.storage.local.set({
    [MONITOR_VOLUME_KEY]: volume, [QUIET_KEY]: volume === 0,
    ...(volume > 0 ? { [AUDIBLE_VOLUME_KEY]: volume } : {}),
  });
}

export async function saveSettings(settings: RouteSettings): Promise<void> {
  if ((settings.monitorDeviceId !== '' && !validDeviceId(settings.monitorDeviceId)) || !validDeviceId(settings.cableDeviceId)
    || settings.monitorDeviceId === settings.cableDeviceId) {
    throw new Error('请选择转送设备，听课设备不能与它相同。');
  }
  await chrome.storage.local.set({
    [SETTINGS_KEY]: { ...settings, monitorVolume: settings.monitorDeviceId ? normalizeVolume(settings.monitorVolume) : 0 },
    ...(!settings.monitorDeviceId ? { [QUIET_KEY]: true } : {}),
  });
}

export async function sendCommand(command: Command): Promise<RouteState> {
  const response: RouteState | { failure: string } | undefined = await chrome.runtime.sendMessage({
    target: 'background',
    ...command,
  });
  if (response && 'failure' in response) throw new Error(response.failure);
  if (!response || !['stopped', 'running', 'paused', 'error'].includes(response.status)) {
    throw new Error('扩展后台没有返回转送状态。请重新加载扩展。');
  }
  return response;
}

const nativeHost = 'cn.tongji.course_audio';
const unconfirmed = '已发送启动确认，尚未确认微信是否开始录音。';
const incompatible = '录音助手返回了未知状态，请检查扩展和助手版本。';
const buttonMissing = /^(?:找不到唯一的|已找到微信录音笔窗口，未能稳定识别唯一的)「开始录音」按钮/;

// The only retryable host reply is a missing button before authorization.
// In particular, a busy recorder or a wrong input device is conclusive.
class RetryBeforeConfirm extends Error {}

function connectionError(reason: unknown): Error {
  const detail = reason instanceof Error ? reason.message : String(reason ?? '');
  if (/forbidden|not allowed|permission denied|无权|禁止|拒绝/i.test(detail)) {
    return new Error('浏览器未获准连接录音助手，请按「设备设置」中的扩展 ID 重新安装助手。');
  }
  if (/host not found|not installed|找不到.*主机|未找到.*主机/i.test(detail)) {
    return new Error('未连接录音助手，请到「设备设置」查看安装方法。');
  }
  return new RetryBeforeConfirm('未连接录音助手，通信中断。请到「设备设置」检查录音助手。');
}

async function retryConnection<T>(signal: AbortSignal | undefined, attempt: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof RetryBeforeConfirm)) throw error;
  }
  signal?.throwIfAborted();
  // Give the previous native process time to release its recording mutex.
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, 300);
    signal?.addEventListener('abort', abort, { once: true });
  });
  signal?.throwIfAborted();
  return attempt();
}

const upgradeHelper = '请更新 v0.3.5 录音助手，在完整包的 native 文件夹中运行「安装录音助手」。';

export async function recorder(action: 'check' | 'probe' | 'inspect' | 'recover', signal?: AbortSignal, speakers = true):
  Promise<'ready' | 'found' | 'recording'> {
  return retryConnection(signal, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new RetryBeforeConfirm('录音助手检查超时，请确认微信录音笔是否有响应。')), 20_000);
    });
    let reply;
    try {
      const request = action === 'probe' ? { action, speakers } : { action };
      reply = await Promise.race([chrome.runtime.sendNativeMessage(nativeHost, request), deadline]);
    } catch (error) {
      signal?.throwIfAborted();
      throw error instanceof RetryBeforeConfirm ? error : connectionError(error);
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener('abort', abort);
    }
    if ((action === 'check' || action === 'probe') && (reply?.state === 'ready' || reply?.state === 'recording')) return reply.state;
    if (action === 'recover' && reply?.state === 'restored') return 'ready';
    if (action === 'inspect' && reply?.state === 'found') return reply.state;
    if (reply?.message === '未知操作。') throw new Error(upgradeHelper);
    throw new Error(reply?.message || incompatible);
  });
}

export interface DeviceRoute {
  restore(): Promise<void>;
}

// A port belongs to one task, independent of its popup and of individual
// recorder ports. The native host rolls back on EOF as well as on restore.
export function routeDevices(speakers: boolean, lost: (reason: string) => void): Promise<DeviceRoute> {
  return new Promise((resolve, reject) => {
    let port: chrome.runtime.Port;
    try { port = chrome.runtime.connectNative(nativeHost); }
    catch (error) { reject(connectionError(error)); return; }
    let phase: 'starting' | 'active' | 'restoring' | 'closed' = 'starting';
    let restoring: Promise<void> | undefined;
    let finish: ((error?: Error) => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function close(error?: Error) {
      if (phase === 'closed') return;
      const previous = phase;
      phase = 'closed';
      clearTimeout(timer);
      try { port.disconnect(); } catch { /* Pipe already closed. */ }
      if (previous === 'restoring') finish?.(error);
      else if (previous === 'starting') reject(error);
      else lost(error?.message || '设备助手已断开。');
    }
    function send(action: 'route' | 'restore') {
      timer = setTimeout(() => close(new Error('切换或恢复系统设备超时，请到设备设置重试恢复。')), 15000);
      try { port.postMessage(action === 'route' ? { action, speakers } : { action }); }
      catch (error) { close(connectionError(error)); }
    }
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message;
      close(phase === 'starting' ? connectionError(detail) : new Error('设备助手已断开，请检查系统默认设备。'));
    });
    port.onMessage.addListener((reply) => {
      if (phase === 'starting' && reply?.state === 'routed') {
        clearTimeout(timer);
        phase = 'active';
        resolve({
          restore() {
            if (restoring) return restoring;
            if (phase !== 'active') return Promise.reject(new Error('设备助手已断开。'));
            phase = 'restoring';
            restoring = new Promise<void>((done, fail) => {
              finish = (error) => error ? fail(error) : done();
              send('restore');
            });
            return restoring;
          },
        });
      } else if (phase === 'restoring' && reply?.state === 'restored') close();
      else close(new Error(reply?.message === '未知操作。' ? upgradeHelper : reply?.message || incompatible));
    });
    send('route');
  });
}

export interface LessonRecorder {
  finish(signal: AbortSignal): Promise<{summary: string; transcript: string}>;
  detach(): void;
}

export async function startRecorder(signal: AbortSignal, verify: () => Promise<void>,
  interrupted?: (reason: string) => void, onConfirmSent?: () => void): Promise<LessonRecorder | undefined> {
  return retryConnection(signal, () => openRecorder(signal, verify, interrupted, onConfirmSent));
}

async function openRecorder(signal: AbortSignal, verify: () => Promise<void>,
  interrupted?: (reason: string) => void, onConfirmSent?: () => void): Promise<LessonRecorder | undefined> {
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connectNative(nativeHost);
  } catch (error) {
    throw connectionError(error);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let closed = false;
  let verifying = false;
  let approved = false;
  let finishSignal: AbortSignal | undefined;
  let finishing: ((notes: {summary: string; transcript: string}) => void) | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', cancel);
    finishSignal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    try { port.disconnect(); } catch { /* Already disconnected. */ }
  };
  const fail = (error: Error) => {
    if (closed) return;
    close();
    if (rejectPending) rejectPending(error);
    else interrupted?.(error.message);
  };
  const cancel = () => fail(new Error(finishing ? '已取消等待微信笔记。' : '已取消自动录音。'));
  const lost = (detail?: unknown) => {
    if (!approved) return fail(connectionError(detail));
    if (finishing) return fail(new Error('保存笔记时录音助手连接中断，请在微信检查并手动补存。'));
    fail(new Error(active ? '本节录音助手连接中断。' : '录音助手连接中断。' + unconfirmed));
  };
  // Button detection, player verification, and the native audio-session check
  // have independent deadlines. A slow launch must not consume the last one.
  async function confirm() {
    if (verifying || approved || closed) return;
    verifying = true;
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error('核对课程播放页超时，未发送启动确认。')), 4_000);
    try {
      await verify();
    } catch (error) {
      fail(new Error(error instanceof Error ? error.message : String(error)));
      return;
    }
    if (closed || signal.aborted) return;
    // Treat even a synchronous disconnect during postMessage as indeterminate.
    // Never reconnect or authorize a second click once this attempt begins.
    approved = true;
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error('等待微信录音状态超时。' + unconfirmed)), 12_000);
    try {
      port.postMessage({ action: 'confirm' });
      onConfirmSent?.();
    } catch {
      fail(new Error('无法确认启动指令是否送达，请检查微信录音笔。'));
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      rejectPending = reject;
      timer = setTimeout(() => {
        if (!verifying && !approved) fail(new RetryBeforeConfirm('等待录音助手准备超时，未发送启动确认。'));
      }, 20_000);
      signal.addEventListener('abort', cancel, { once: true });
      port.onDisconnect.addListener(() => lost(chrome.runtime.lastError?.message));
      port.onMessage.addListener((message) => {
        if (closed) return;
        if (message?.state === 'confirm') {
          void confirm();
        } else if (!approved && !verifying && message?.state === 'error'
          && typeof message.message === 'string' && buttonMissing.test(message.message)) {
          fail(new RetryBeforeConfirm(message.message));
        } else if (message?.state === 'recording' && approved && !active) {
          active = true;
          rejectPending = undefined;
          clearTimeout(timer);
          resolve();
        } else if (message?.state === 'recording' && !approved) {
          fail(new Error('微信已有录音，请先结束原录音。'));
        } else if (message?.state === 'notes' && finishing &&
          (typeof message.summary === 'string' || typeof message.transcript === 'string')) {
          close();
          finishing({ summary: message.summary || '', transcript: message.transcript || '' });
        } else fail(new Error(message?.message || (approved && !active ? unconfirmed : incompatible)));
      });
      try { port.postMessage({ action: interrupted ? 'lesson' : 'start' }); } catch (error) { lost(error); }
    });
    if (!interrupted) return;
    return {
      detach() {
        if (finishing) cancel();
        else close();
      },
      finish(nextSignal) {
        return new Promise((resolve, reject) => {
          if (closed || finishing) return reject(new Error('本节录音助手已断开或正在保存笔记。'));
          nextSignal.throwIfAborted();
          finishSignal = nextSignal;
          finishSignal.addEventListener('abort', cancel, { once: true });
          finishing = resolve;
          rejectPending = reject;
          // The helper can spend 9 s verifying the stop and 12 min waiting for notes.
          timer = setTimeout(() => fail(new Error('微信笔记生成超时，请手动补存。')), 750_000);
          try { port.postMessage({ action: 'finish' }); } catch { lost(); }
        });
      },
    };
  } finally {
    if (!active || !interrupted) close();
  }
}
