import type { Course } from './courses.js';

export const SETTINGS_KEY = 'routeSettings';
export const DEFAULT_VOLUME = 1;
const MONITOR_VOLUME_KEY = 'monitorVolume';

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
  error?: string;
  courseUrl?: string;
  preparing?: string;
}

export type Command =
  | { type: 'course'; course: Course }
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

export async function readSettings(): Promise<RouteSettings | null> {
  const values = await chrome.storage.local.get([SETTINGS_KEY, MONITOR_VOLUME_KEY]);
  const stored = values[SETTINGS_KEY];
  if (!stored || typeof stored !== 'object' || !('monitorDeviceId' in stored)
    || !('cableDeviceId' in stored) || !validDeviceId(stored.monitorDeviceId)
    || !validDeviceId(stored.cableDeviceId)
    || stored.monitorDeviceId === stored.cableDeviceId) {
    return null;
  }
  return {
    monitorDeviceId: stored.monitorDeviceId,
    cableDeviceId: stored.cableDeviceId,
    monitorVolume: normalizeVolume(
      values[MONITOR_VOLUME_KEY] ?? ('monitorVolume' in stored ? stored.monitorVolume : undefined),
    ),
  };
}

export async function writeMonitorVolume(value: number): Promise<void> {
  await chrome.storage.local.set({ [MONITOR_VOLUME_KEY]: normalizeVolume(value) });
}

export async function saveSettings(settings: RouteSettings): Promise<void> {
  if (!validDeviceId(settings.monitorDeviceId) || !validDeviceId(settings.cableDeviceId)
    || settings.monitorDeviceId === settings.cableDeviceId) {
    throw new Error('请选择两个不同的音频输出设备。');
  }
  await chrome.storage.local.set({
    [SETTINGS_KEY]: { ...settings, monitorVolume: normalizeVolume(settings.monitorVolume) },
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
const disconnected = '未连接录音助手，请到「设备设置」查看安装方法。';

export async function recorder(action: 'check' | 'inspect'): Promise<'ready' | 'found' | 'recording'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('本机助手响应超时，请检查微信录音笔。')), 16000);
    });
    const reply = await Promise.race([
      chrome.runtime.sendNativeMessage(nativeHost, { action }).catch(() => {
        throw new Error(disconnected);
      }),
      timeout,
    ]);
    if (reply?.state === 'ready' || reply?.state === 'recording' || reply?.state === 'found') return reply.state;
    throw new Error(reply?.message || '本机助手返回了未知状态。');
  } finally {
    clearTimeout(timer);
  }
}

// A native process can take several seconds to find the button. Only authorize
// the click after a fresh check of the actual player in the original tab.
export async function startRecorder(signal: AbortSignal, verify: () => Promise<void>): Promise<void> {
  signal.throwIfAborted();
  const port = chrome.runtime.connectNative(nativeHost);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let completed = false;
  let approved = false;
  let cancel: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('本机助手响应超时。')), 16000);
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        reject(new Error(disconnected));
      });
      port.onMessage.addListener((message) => {
        if (message?.state === 'confirm' && !approved) {
          void verify().then(() => {
            if (completed || approved || signal.aborted) return;
            approved = true;
            port.postMessage({ action: 'confirm' });
          }).catch(reject);
        } else if (message?.state === 'recording' && approved) {
          resolve();
        } else reject(new Error(message?.message || '未确认微信录音，请检查录音助手版本。'));
      });
      port.postMessage({ action: 'start' });
    });
  } finally {
    completed = true;
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
    port.disconnect();
  }
}
