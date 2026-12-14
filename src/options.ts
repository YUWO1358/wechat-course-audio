import { DEFAULT_VOLUME, RECOVERY_KEY, SPEAKER_KEY, readSettings, recorder, saveSettings, switchSpeakers, validDeviceId } from './protocol.js';
import { authorizeFolder, chooseFolder, folderStatus, writeNote } from './notes.js';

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
  save.disabled = busy || !cable.value || monitor.value === cable.value
    || (!monitor.value && !cablePlayback.test(cable.selectedOptions[0].label));
}

function populate(select: HTMLSelectElement, devices: MediaDeviceInfo[], preferred: string): void {
  select.replaceChildren(new Option(select === monitor ? '仅静音录课' : '请选择', ''));
  for (const output of devices) {
    select.add(new Option(output.label, output.deviceId));
  }
  if (devices.some((output) => output.deviceId === preferred)) select.value = preferred;
}

function updateDeviceStatus(): void {
  const missing = [];
  if (cableChoice && !cable.value) missing.push('转送设备');
  if (cable.options.length <= 1 && !permissionObtained) {
    showMessage(deviceStatus, '请授权以显示可选择的播放设备。');
  } else if (missing.length) {
    showMessage(deviceStatus, `${missing.join('和')}暂不可用，请重新连接或选择设备。`, true);
  } else if (!monitor.value && cable.value && !cablePlayback.test(cable.selectedOptions[0].label)) {
    showMessage(deviceStatus, '静音录课需要选择 CABLE In 16ch 或 CABLE Input。', true);
  } else if (!monitor.value && cable.value) {
    showMessage(deviceStatus, '可以静音录课，无需连接耳机或扬声器。');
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
  if (!cable.value && !saveStatus.dataset.tone) showMessage(saveStatus, '');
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
const speakers = document.querySelector<HTMLInputElement>('#switch-speakers')!;
const recoverDevices = document.querySelector<HTMLButtonElement>('#recover-devices')!;
void switchSpeakers().then(value => {
  speakers.checked = value;
  speakers.disabled = false;
}, () => showMessage(diagnostic, '无法读取默认扬声器切换选项。', true));
speakers.onchange = async () => {
  speakers.disabled = true;
  try {
    await chrome.storage.local.set({ [SPEAKER_KEY]: speakers.checked });
    showMessage(diagnostic, speakers.checked ? '下次任务切换麦克风和扬声器。' : '下次任务只切换麦克风。');
  } catch {
    speakers.checked = !speakers.checked;
    showMessage(diagnostic, '无法保存切换选项，请重试。', true);
  } finally { speakers.disabled = false; }
};
recoverDevices.onclick = async () => {
  recoverDevices.disabled = true;
  try {
    await recorder('recover');
    showMessage(diagnostic, '恢复检查完成，没有待恢复的设备。');
  } catch (error) {
    showMessage(diagnostic, error instanceof Error ? error.message : '恢复失败，请检查系统设备。', true);
  } finally { recoverDevices.disabled = false; }
};
document.querySelector<HTMLElement>('#extension-id')!.textContent = chrome.runtime.id;
check.addEventListener('click', async () => {
  check.disabled = true;
  showMessage(diagnostic, '正在检查录音设备…');
  try {
    const state = await recorder('probe', undefined, await switchSpeakers());
    if (state === 'recording') {
      showMessage(diagnostic, '微信正在使用 CABLE Output 录音。');
      return;
    }
    showMessage(diagnostic, '录音输入就绪，正在查找「开始录音」…');
    try {
      await recorder('inspect');
      showMessage(diagnostic, '录音输入就绪，已找到「开始录音」。未启动录音。');
    } catch (error) {
      const detail = error instanceof Error ? error.message : '无法检查录音笔窗口。';
      showMessage(diagnostic, '录音输入就绪。' + detail, true);
    }
  } catch (error) {
    showMessage(diagnostic, error instanceof Error ? error.message : '录音助手不可用。', true);
  } finally {
    check.disabled = false;
  }
});

const notes = document.querySelector<HTMLDetailsElement>('#notes')!;
const choose = document.querySelector<HTMLButtonElement>('#choose-folder')!;
const renew = document.querySelector<HTMLButtonElement>('#authorize-folder')!;
const folderMessage = document.querySelector<HTMLElement>('#folder-status')!;
const manual = document.querySelector<HTMLDetailsElement>('#manual-note')!;
const noteForm = document.querySelector<HTMLFormElement>('#note-form')!;
const noteFields = document.querySelector<HTMLFieldSetElement>('#note-fields')!;
const saveNote = document.querySelector<HTMLButtonElement>('#save-note')!;
const noteStatus = document.querySelector<HTMLElement>('#note-status')!;
const started = document.querySelector<HTMLInputElement>('#note-started')!;
let writable = false;
let notesBusy = false;

function lockNotes(locked: boolean): void {
  choose.disabled = renew.disabled = notesBusy = locked;
  saveNote.disabled = locked || !writable;
}

async function updateFolder(action?: 'choose' | 'authorize'): Promise<void> {
  if (!notes.open || notesBusy) return;
  lockNotes(true);
  let warning = '';
  try {
    if (action === 'choose') await chooseFolder();
    if (action === 'authorize') await authorizeFolder();
  } catch (error) {
    // Cancelling the picker retains the previous folder and its permissions.
    if (!(error instanceof DOMException && error.name === 'AbortError')) {
      warning = error instanceof Error && !(error instanceof DOMException)
        ? error.message : '未获得写入权限，请重新选择文件夹。';
    }
  }
  try {
    const status = await folderStatus();
    writable = status.writable;
    choose.textContent = status.name ? '更换文件夹' : '选择文件夹';
    renew.hidden = !status.name || writable;
    const text = writable ? `可写入「${status.name}」` : status.name
      ? `「${status.name}」需要重新授权。` : '尚未选择笔记文件夹。';
    showMessage(folderMessage, warning + text, Boolean(warning || (status.name && !writable)));
  } catch {
    writable = false;
    renew.hidden = true;
    showMessage(folderMessage, '无法读取笔记文件夹，请重新选择。', true);
  } finally {
    lockNotes(false);
  }
}

choose.addEventListener('click', () => void updateFolder('choose'));
renew.addEventListener('click', () => void updateFolder('authorize'));
notes.addEventListener('toggle', () => {
  if (notes.open) void updateFolder();
});
document.addEventListener('visibilitychange', () => {
  if (notes.open && !document.hidden) void updateFolder();
});

let recovered = '';
async function followNotesLink(): Promise<void> {
  if (location.hash !== '#notes' && location.hash !== '#recover') return;
  notes.open = true;
  notes.scrollIntoView({ block: 'start' });
  document.getElementById('notes-heading')!.focus({ preventScroll: true });
  if (location.hash !== '#recover') return;
  const draft = (await chrome.storage.session.get(RECOVERY_KEY))[RECOVERY_KEY];
  if (!draft || typeof draft !== 'object' || !('course' in draft) || typeof draft.course !== 'string'
    || !('title' in draft) || typeof draft.title !== 'string' || !('url' in draft) || typeof draft.url !== 'string'
    || !('started' in draft) || typeof draft.started !== 'number') return;
  if (noteForm.querySelector<HTMLInputElement>('#note-title')!.value) return;
  recovered = JSON.stringify(draft);
  manual.open = true;
  noteForm.querySelector<HTMLInputElement>('#note-course')!.value = draft.course;
  noteForm.querySelector<HTMLInputElement>('#note-title')!.value = draft.title;
  noteForm.querySelector<HTMLInputElement>('#note-url')!.value = draft.url;
  started.value = new Date(draft.started + 8 * 3_600_000).toISOString().slice(0, 16);
  noteForm.querySelector<HTMLTextAreaElement>('#note-summary')!.focus();
  showMessage(noteStatus, '已填入本节课信息。请核对课次，粘贴微信摘要或原文。');
}
window.addEventListener('hashchange', followNotesLink);
void followNotesLink().catch(() => showMessage(noteStatus, '请手动确认课次信息。', true));

function suggestTime(): void {
  if (manual.open && !started.value) started.value = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 16);
}
manual.addEventListener('toggle', suggestTime);
noteForm.addEventListener('input', () => showMessage(noteStatus, ''));
noteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!notes.open || saveNote.disabled) return;
  lockNotes(true);
  noteFields.disabled = true;
  showMessage(noteStatus, '正在保存笔记…');
  const value = (id: string) => noteForm.querySelector<HTMLInputElement | HTMLTextAreaElement>(id)!.value.trim();
  try {
    const path = await writeNote({
      course: value('#note-course'), title: value('#note-title'), url: value('#note-url'),
      started: Date.parse(started.value + '+08:00'),
      summary: value('#note-summary'), transcript: value('#note-transcript'),
    });
    noteForm.reset();
    suggestTime();
    showMessage(noteStatus, `已保存到 ${path}`);
    if (location.hash === '#recover') {
      void chrome.storage.session.get(RECOVERY_KEY).then((data) => {
        if (JSON.stringify(data[RECOVERY_KEY]) === recovered) return chrome.storage.session.remove(RECOVERY_KEY);
      }).catch(() => undefined);
    }
  } catch (error) {
    showMessage(noteStatus, error instanceof Error ? error.message : '无法保存笔记，请稍后重试。', true);
  } finally {
    noteFields.disabled = false;
    lockNotes(false);
    void updateFolder();
  }
});

const clearCourses = document.querySelector<HTMLButtonElement>('#clear-catalog')!;
const catalogStatus = document.querySelector<HTMLElement>('#catalog-status')!;
clearCourses.addEventListener('click', async () => {
  if (clearCourses.disabled || !window.confirm('清除本机已识别的课程列表？收藏、续听进度和笔记文件都会保留。')) return;
  clearCourses.disabled = true;
  showMessage(catalogStatus, '正在清除…');
  try {
    const { clearCatalog } = await import('./catalog.js');
    await clearCatalog();
    showMessage(catalogStatus, '已清除。下次打开课程页面时可重新识别。');
  } catch {
    showMessage(catalogStatus, '未能清除课程列表，请稍后重试。', true);
  } finally {
    clearCourses.disabled = false;
  }
});
