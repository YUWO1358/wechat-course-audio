import { DEFAULT_VOLUME, readSettings, recorder, saveSettings, validDeviceId } from './protocol.js';

const form = document.querySelector<HTMLFormElement>('#settings-form')!;
const authorize = document.querySelector<HTMLButtonElement>('#authorize')!;
const monitor = document.querySelector<HTMLSelectElement>('#monitor-device')!;
const cable = document.querySelector<HTMLSelectElement>('#cable-device')!;
const save = document.querySelector<HTMLButtonElement>('#save-settings')!;
const deviceStatus = document.querySelector<HTMLParagraphElement>('#device-status')!;
const saveStatus = document.querySelector<HTMLParagraphElement>('#save-status')!;

const media = navigator.mediaDevices;
const supported = typeof media?.enumerateDevices === 'function'
  && typeof media?.getUserMedia === 'function'
  && typeof AudioContext !== 'undefined'
  && typeof HTMLMediaElement.prototype.setSinkId === 'function';
const standardCable = /^CABLE Input(?:\s|$)/i;
const multichannelCable = /^CABLE In 16ch(?:\s|$)/i;
const cablePlayback = /^CABLE (?:Input|In 16ch)(?:\s|$)/i;

let monitorChoice = '';
let cableChoice: string | undefined;
let busy = false;
let refreshPending = false;
let permissionObtained = false;

function showMessage(element: HTMLElement, message: string, error = false): void {
  if (element.textContent !== message) element.textContent = message;
  element.dataset.tone = error ? 'error' : '';
}

function permissionError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return '麦克风访问未获授权。请检查浏览器与 Windows 的麦克风权限后重试。';
    }
    if (error.name === 'NotFoundError') {
      return '没有可用于授权的麦克风。请连接一个录音设备后重试。';
    }
    if (error.name === 'NotReadableError') {
      return '暂时无法打开麦克风。请关闭独占该设备的应用后重试。';
    }
  }
  return error instanceof Error ? error.message : '无法读取音频设备。';
}

function syncControls(): void {
  authorize.textContent = permissionObtained ? '刷新设备列表' : '授权并查找设备';
  authorize.disabled = busy || !supported;
  monitor.disabled = busy || monitor.options.length <= 1;
  cable.disabled = busy || cable.options.length <= 1;
  save.disabled = busy || !monitor.value || !cable.value || monitor.value === cable.value;
}

function populate(select: HTMLSelectElement, devices: MediaDeviceInfo[], preferred: string): void {
  select.replaceChildren(new Option('请选择', ''));
  for (const output of devices) {
    select.add(new Option(output.label, output.deviceId));
  }
  if (devices.some((output) => output.deviceId === preferred)) select.value = preferred;
}

function updateDeviceStatus(): void {
  const missing = [];
  if (monitorChoice && !monitor.value) missing.push('听课设备');
  if (cableChoice && !cable.value) missing.push('转送设备');
  if (cable.options.length <= 1 && !permissionObtained) {
    showMessage(deviceStatus, '请授权以显示可选择的播放设备。');
  } else if (missing.length) {
    showMessage(deviceStatus, `${missing.join('和')}暂不可用，请重新连接或选择设备。`, true);
  } else if (monitor.options.length <= 1) {
    showMessage(deviceStatus, '没有可用的听课设备，请连接耳机或扬声器。', true);
  } else if (cable.value && !cablePlayback.test(cable.selectedOptions[0].label)) {
    showMessage(deviceStatus, '未识别为 VB-CABLE，请确认所选转送设备能将声音送入录音软件。');
  } else if (![...cable.options].some((option) => cablePlayback.test(option.label))) {
    showMessage(deviceStatus, '列表中没有 VB-CABLE 播放设备，请确认驱动已安装并重启 Windows。');
  } else {
    showMessage(deviceStatus, `已找到 ${cable.options.length - 1} 个音频输出设备。`);
  }
}

async function refreshDevices(requestPermission: boolean): Promise<void> {
  try {
    if (requestPermission && !permissionObtained) {
      showMessage(deviceStatus, '正在请求麦克风权限…');
      const temporaryStream = await media.getUserMedia({ audio: true });
      for (const track of temporaryStream.getTracks()) track.stop();
      permissionObtained = true;
    }

    // If a device changed mid-scan, discard the stale result before it can be saved.
    let devices: MediaDeviceInfo[];
    do {
      refreshPending = false;
      devices = await media.enumerateDevices();
    } while (refreshPending);
    const outputs = devices.filter((device) => device.kind === 'audiooutput'
      && validDeviceId(device.deviceId) && device.label.length > 0);
    permissionObtained = outputs.length > 0 || devices.some((device) => device.kind === 'audioinput' && device.label);
    cableChoice ??= outputs.find((device) => multichannelCable.test(device.label))?.deviceId
      ?? outputs.find((device) => standardCable.test(device.label))?.deviceId;
    populate(monitor, outputs.filter((device) => !cablePlayback.test(device.label)), monitorChoice);
    populate(cable, outputs, cableChoice ?? '');
    updateDeviceStatus();
  } catch (error) {
    // Do not offer stale outputs for saving. Keep both IDs for the next successful scan.
    if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
      permissionObtained = false;
    }
    populate(monitor, [], '');
    populate(cable, [], '');
    showMessage(deviceStatus, permissionError(error), true);
  }
  if ((!monitor.value || !cable.value) && !saveStatus.dataset.tone) showMessage(saveStatus, '');
}

function onSelectionChange(event: Event): void {
  // The other selector may be blank because its device is temporarily disconnected.
  if (event.target === monitor) monitorChoice = monitor.value;
  if (event.target === cable) cableChoice = cable.value;
  updateDeviceStatus();
  if (monitor.value && monitor.value === cable.value) {
    showMessage(saveStatus, '听课和转送请选择不同的设备。', true);
  } else {
    showMessage(saveStatus, '');
  }
  syncControls();
}

async function updateSettings(action: 'refresh' | 'authorize' | 'save'): Promise<void> {
  if (!supported || (action === 'save' && save.disabled)) return;
  if (busy) {
    if (action === 'refresh') refreshPending = true;
    return;
  }
  busy = true;
  syncControls();
  try {
    // Check the exact selection again before saving, even if devicechange has not fired.
    const monitorDeviceId = monitor.value;
    const cableDeviceId = cable.value;
    const settings = action === 'save' ? await readSettings() : null;
    await refreshDevices(action === 'authorize');
    if (action !== 'save' || monitor.value !== monitorDeviceId || cable.value !== cableDeviceId) return;
    await saveSettings({
      monitorDeviceId,
      cableDeviceId,
      monitorVolume: settings?.monitorVolume ?? DEFAULT_VOLUME,
    });
    showMessage(saveStatus, '设备已保存，下次开始转送时生效。');
  } catch (error) {
    showMessage(saveStatus, error instanceof Error ? error.message : '无法保存设备选择。', true);
  } finally {
    busy = false;
    if (refreshPending) {
      refreshPending = false;
      void updateSettings('refresh');
    } else {
      syncControls();
    }
  }
}

async function initialize(): Promise<void> {
  if (!supported) {
    showMessage(deviceStatus, '此浏览器无法指定音频输出设备。请使用支持此功能的 Chrome 或 Edge。', true);
    return;
  }
  try {
    const settings = await readSettings();
    monitorChoice = settings?.monitorDeviceId ?? '';
    cableChoice = settings?.cableDeviceId;
  } catch (error) {
    showMessage(saveStatus, error instanceof Error ? error.message : '无法读取已保存的设备。', true);
  }
  media.addEventListener('devicechange', () => void updateSettings('refresh'));
  await updateSettings('refresh');
}

authorize.addEventListener('click', () => void updateSettings('authorize'));
monitor.addEventListener('change', onSelectionChange);
cable.addEventListener('change', onSelectionChange);
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void updateSettings('save');
});
void initialize();

const check = document.querySelector<HTMLButtonElement>('#check-recorder')!;
const diagnostic = document.querySelector<HTMLElement>('#recorder-status')!;
document.querySelector<HTMLElement>('#extension-id')!.textContent = chrome.runtime.id;
check.addEventListener('click', async () => {
  check.disabled = true;
  showMessage(diagnostic, '正在检查录音设备…');
  try {
    const state = await recorder('check');
    if (state === 'recording') showMessage(diagnostic, '微信正在使用 CABLE Output 录音。');
    else showMessage(diagnostic, '助手已连接，微信录音输入已就绪。');
  } catch (error) {
    showMessage(diagnostic, error instanceof Error ? error.message : '录音助手不可用。', true);
  } finally {
    check.disabled = false;
  }
});
