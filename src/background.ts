import { DEFAULT_VOLUME, RECOVERY_KEY, normalizeVolume, readSettings, recorder, routeDevices, startRecorder,
  switchSpeakers, writeMonitorVolume } from './protocol.js';
import { parseCourse } from './courses.js';
import type { Course } from './courses.js';
import { checkTabAudio, pausePrepared, playerPosition, prepareLesson, playLesson, ReplayUnavailable, sameLesson, seekPrepared, verifyPlayer } from './playback.js';
import type { Command, RouteState, LessonRecorder, DeviceRoute, ResumePoint } from './protocol.js';
import type { AudioCommand } from './offscreen.js';

import { formatTime, progressUrl, forgetProgress, saveProgress, readProgress } from './progress.js';
import { pausePage, watchProgress } from './tracking.js';
import { folderStatus, writeNote, writeNotePart } from './notes.js';
import type { NoteReceipt } from './notes.js';
import { biliPart, biliTitle, courseName, lessonKey } from './series.js';
import { confirmCatalogReplay, identifyCourses, previewDirectory, readCatalog, rememberOpenedReplay, teachingGroup } from './catalog.js';
import { isLookupTab, resolveSaved } from './restore.js';

interface Batch {
  single: boolean;
  name: string;
  lessons: Course[];
  index: number;
  started: number;
  group?: string;
  urls: Set<string>;
  handle?: LessonRecorder;
  resumeFirst?: ResumePoint;
  part: number;
  from: number;
  duration: number;
  receipt?: NoteReceipt;
  segmentId?: string;
  segmentStarted?: number;
}
let batch: Batch | undefined;
const reportKey = 'lessonReport';
const checkpointKey = 'lastRecordingStep';

// Retain only one short local status line across a browser restart. Never
// persist a native session, page URL, note text or a command to auto-record.
async function checkpoint(task: Batch, stage: string): Promise<void> {
  const timestamp = new Date().toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const detail = `${timestamp} · 第 ${task.index + 1}/${task.lessons.length} 节 · 第 ${task.part} 段 · ${stage}`;
  await chrome.storage.local.set({ [checkpointKey]: detail }).catch(() => undefined);
}

function batchLabel(task: Batch): string {
  const part = task.part > 1 || task.duration - task.from > 7200 ? ` · 第 ${task.part} 段` : '';
  if (task.single) return '本次录音结束后保存到笔记库' + part;
  return `${task.name} · 第 ${task.index + 1} / ${task.lessons.length} 节${part} · 已存 ${task.index} 份`;
}

function endBatch(): void {
  batch?.handle?.detach();
  batch = undefined;
}

// The popup's read-only check must finish before a real start. The native
// assistant owns one recorder mutex for the whole recording and export.
let checking: Promise<string> | undefined;
let deviceRoute: DeviceRoute | undefined;
let routeSpeakers: boolean | undefined;
async function checkInput(signal?: AbortSignal): Promise<void> {
  checking ??= (async () => recorder('probe', signal, routeSpeakers ?? await switchSpeakers()))()
    .finally(() => { checking = undefined; });
  const state = await checking;
  signal?.throwIfAborted();
  if (state !== 'ready') throw new Error('微信已有录音，请先结束原录音。');
}

async function connectDevices(manual = false): Promise<void> {
  if (deviceRoute || (manual && !chrome.runtime.connectNative)) return;
  const speakers = await switchSpeakers();
  preparing?.abort.signal.throwIfAborted();
  try {
    const lease = await routeDevices(speakers, (detail) => {
      if (deviceRoute !== lease) return;
      preparing?.abort.abort(new Error(detail));
      void enqueue(async () => {
        if (deviceRoute !== lease) return control({ type: 'status' });
        if (batch) return batchError(detail);
        await stop();
        await chrome.storage.session.set({ [ERROR_KEY]: detail });
        return { status: 'error', error: detail };
      });
    });
    deviceRoute = lease;
    routeSpeakers = speakers;
  } catch (error) {
    // Manual tab routing remains available without a native host. A failed
    // Windows switch, on the other hand, must not be presented as successful.
    if (manual && /未连接录音助手|浏览器未获准|请更新 v0\.3\.5/.test(reason(error))) return;
    throw error;
  }
}

async function restoreDevices(state: RouteState): Promise<RouteState> {
  if (!deviceRoute || state.status === 'running' || state.status === 'paused') return state;
  const lease = deviceRoute;
  deviceRoute = undefined;
  routeSpeakers = undefined;
  try {
    await lease.restore();
  } catch {
    try {
      await recorder('recover');
    } catch (error) {
      const detail = (state.error ?? '') + '未确认系统设备恢复。' + reason(error) + '请到设备设置点「恢复上次设备」。';
      await chrome.storage.session.set({ [ERROR_KEY]: detail }).catch(() => undefined);
      return { ...state, status: 'error', error: detail };
    }
  }
  return state;
}

// A force-terminated browser can kill native hosts before their EOF cleanup.
// Only the host can restore a pending, authenticated snapshot. It refuses to
// do so while another browser still owns the device mutex.
function recoverAfterExit() {
  if (!deviceRoute && typeof chrome.runtime.sendNativeMessage === 'function') void recorder('recover').catch(() => undefined);
}
chrome.runtime.onStartup?.addListener(recoverAfterExit);
chrome.runtime.onInstalled?.addListener(recoverAfterExit);

async function requireFolder(): Promise<void> {
  const folder = await folderStatus();
  if (!folder.writable) throw new Error('请先在设备设置中选择或重新授权笔记文件夹。');
}

function validateCourse(input: Course): Course {
  const course = parseCourse(input.url, input.title);
  if (!course) throw new Error('请使用同济回放、B 站普通视频或 YouTube 视频链接。');
  const card = input.card;
  if (card) {
    if (!course.url.startsWith('https://look.tongji.edu.cn/') || !Number.isInteger(card.tabId)
      || typeof card.doc !== 'string' || typeof card.key !== 'string' || !card.key || card.key.length > 1024
      || typeof card.name !== 'string' || !card.name || !['week', 'recent', 'catalogue'].includes(card.kind)) {
      throw new Error('课次信息不完整，请刷新。');
    }
    course.card = card;
  }
  return course;
}

const sourcePages = new WeakMap<Course, string>();
class LookupFailure extends Error {
  readonly when = Date.now();
  constructor(readonly lesson: Course, readonly cause: unknown, single: boolean) {
    super(`「${lesson.title}」${reason(cause)}${single ? '' : '也可取消勾选这节课后重试。'}`);
  }

  report(message: string) {
    return { message, when: this.when, key: this.cause instanceof ReplayUnavailable ? lookupKey(this.lesson) : undefined };
  }
}

// A date alone is not unique. Never use a timetable entry, a parent URL
// or a recording with a different class to dismiss a failed lookup.
function lookupKey(lesson: Course): string | undefined {
  const url = progressUrl(lesson.url);
  const slot = lessonKey(lesson);
  if (!url?.startsWith('https://look.tongji.edu.cn/') || !/^\d{4}:/.test(slot)) return;
  return JSON.stringify([teachingGroup(url), courseName(lesson).normalize('NFKC').replace(/\s/g, ''), slot]);
}

async function resolveReference(course: Course, signal: AbortSignal, tabId: number): Promise<void> {
  if (!course.card) return;
  sourcePages.set(course, course.url);
  course.url = await resolveSaved(course, signal, tabId);
}

// A directory card's parent establishes the class, never the lesson. Reserve
// all known links up front and check each newly resolved link against them.
function bindReplay(task: Batch, lesson: Course, parent = false): void {
  const url = progressUrl(lesson.url);
  if (!url?.startsWith('https://look.tongji.edu.cn/livingroom?')) throw new Error('请在同济课程目录选择具体回放。');
  const group = teachingGroup(url);
  if (task.group && task.group !== group) throw new Error('所选课次来自不同教学班，请分别选择。');
  task.group = group;
  if (parent) return;
  if (task.urls.has(url)) throw new Error('所选课次有重复，请刷新课程列表。');
  task.urls.add(url);
  lesson.url = url;
}

function validateQueue(task: Batch): void {
  if (task.single) return;
  const first = biliPart(task.lessons[0].url);
  if (first) {
    let previous = 0;
    for (const lesson of task.lessons) {
      const info = biliPart(lesson.url);
      if (!info || info.id !== first.id || info.time !== null || info.part <= previous
        || progressUrl(lesson.url) !== lesson.url) {
        throw new Error('请按顺序选择同一个 B 站视频的不同分 P。');
      }
      previous = info.part;
    }
    return;
  }
  for (const lesson of task.lessons) {
    if (!lesson.card) bindReplay(task, lesson);
    else if (lesson.card.kind === 'catalogue') bindReplay(task, lesson, true);
  }
}

// A later lookup may require a fresh page and a valid login hours from now.
// Do not open a lookup tab until that lesson is actually due.
async function resolveCurrent(task: Batch, signal: AbortSignal, tabId: number): Promise<void> {
  signal.throwIfAborted();
  const lesson = task.lessons[task.index];
  if (preparing) {
    preparing.state.title = lesson.title;
    preparing.state.batch = batchLabel(task);
    if (lesson.card) preparing.state.preparing = `正在查找回放 · ${task.index + 1} / ${task.lessons.length}`;
  }
  if (lesson.card) {
    try {
      await resolveReference(lesson, signal, tabId);
      signal.throwIfAborted();
      if (!task.single) bindReplay(task, lesson);
    } catch (error) {
      signal.throwIfAborted();
      throw new LookupFailure(lesson, error, task.single);
    }
  }
  if (task.single && !progressUrl(lesson.url)) throw new Error('请先打开具体课次或视频，再勾选保存笔记。');
}

async function listen(url: string): Promise<void> {
  const entry = (await readProgress()).find((item) => item.url === url);
  if (!entry) throw new Error('这条续听进度已失效。');
  await chrome.storage.session.remove(ERROR_KEY);
  const existing = (await chrome.tabs.query({ currentWindow: true })).find((tab) =>
    !tab.incognito && !tab.pendingUrl && progressUrl(tab.url ?? '') === url);
  const tab = existing?.id !== undefined ? await chrome.tabs.update(existing.id, { active: true })
    : await chrome.tabs.create({ url: 'about:blank', active: true });
  if (!tab?.id || tab.incognito) throw new Error('请在普通窗口打开课程。');
  if (!existing) await chrome.tabs.update(tab.id, { url });
  const signal = new AbortController().signal;
  for (let i = 0; i < 100; i++) {
    const current = await chrome.tabs.get(tab.id);
    if (!current.pendingUrl && sameLesson(current.url, url)) break;
    if (!current.active || (current.pendingUrl && !sameLesson(current.pendingUrl, url))) throw new Error('已离开课程页面。');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const current = await chrome.tabs.get(tab.id);
  if (!sameLesson(current.url, url)) throw new Error('请完成网站登录，再继续听课。');
  const doc = await prepareLesson(tab.id, current.url, { url, title: entry.title }, signal);
  await seekPrepared(tab.id, url, signal);
  await verifyPlayer(tab.id, doc);
  if (!sameLesson((await chrome.tabs.get(tab.id)).url, url)) throw new Error('已离开课程页面。');
  await watchProgress(tab.id, url, entry.title);
  await playLesson(tab.id, doc);
}

async function startCurrent(tabId: number, original: string | undefined, course: Course,
  continuedDoc?: string): Promise<RouteState> {
  if (!preparing) throw new Error('课程启动请求已失效。');
  const { abort, state } = preparing;
  const signal = abort.signal;
  const task = batch;
  signal.throwIfAborted();
  if (course.card && !task) {
    state.preparing = '正在打开同济课次…';
    await resolveReference(course, signal, tabId);
  }
  state.preparing = '正在等待课程播放器…';
  const doc = continuedDoc ?? await prepareLesson(tabId, original, course, signal, true);
  if (!continuedDoc) {
    await seekPrepared(tabId, course.url, signal, !!task && !task.single, task?.index === 0 ? task.resumeFirst : undefined);
    const source = sourcePages.get(course);
    if (source) await confirmCatalogReplay(course.title, source, course.url).catch(() => undefined);
    if (task) {
      const position = await playerPosition(tabId, doc);
      task.from = position.seconds;
      task.duration = position.duration;
    }
  }
  const segmentId = task ? crypto.randomUUID() : undefined;
  const ensureLesson = async () => {
    signal.throwIfAborted();
    await verifyPlayer(tabId, doc);
    if (task && continuedDoc) await verifyBoundary(tabId, doc, task.from, task.duration);
    const audio = await callAudio({ type: 'status' });
    if (audio.status !== 'paused' || audio.tabId !== tabId) throw new Error('音频连接已中断。');
    const current = await chrome.tabs.get(tabId);
    checkTabAudio(current, true);
    if (current.pendingUrl || (!continuedDoc && !current.active) || !sameLesson(current.url, course.url)) {
      throw new Error('播放页已改变，请重新选择课程。');
    }
    signal.throwIfAborted();
  };
  await ensureLesson();
  if (!deviceRoute) {
    state.preparing = '正在切换 Windows 音频设备…';
    await connectDevices();
    await ensureLesson();
  }
  state.preparing = '正在定位微信「开始录音」…';
  const attempt = preparing;
  if (task) task.segmentId = segmentId;
  const handle = await startRecorder(signal, ensureLesson, task ? (message) => {
    if (batch !== task || task.segmentId !== segmentId) return;
    abort.abort(new Error(message));
    void enqueue(() => batch === task && task.segmentId === segmentId
      ? batchError(message, true) : control({ type: 'status' }));
  } : undefined, () => {
    attempt.requested = true;
    state.preparing = '正在确认微信已开始录音…';
  });
  if (task) {
    task.handle = handle;
    task.segmentStarted = Date.now();
    if (!continuedDoc) task.started = task.segmentStarted;
  }
  signal.throwIfAborted();
  await chrome.storage.session.set({ lesson: { tabId, url: course.url, doc, queued: !!task, segmentId } });
  await ensureLesson();
  const route = await callAudio({ type: 'resume', courseUrl: course.url, title: course.title });
  if (route.status !== 'running') throw new Error('转送未能恢复。');
  signal.throwIfAborted();
  await watchProgress(tabId, course.url, course.title);
  await playLesson(tabId, doc, segmentId);
  const playing = await chrome.tabs.get(tabId);
  if (playing.pendingUrl || !sameLesson(playing.url, course.url)) throw new Error('已离开课程页面。');
  signal.throwIfAborted();
  if (task) await checkpoint(task, `已从 ${formatTime(task.from)} 开始录音，未确认本段保存。`);
  return task ? { ...route, batch: batchLabel(task) } : route;
}

async function verifyBoundary(tabId: number, doc: string, at: number, duration: number): Promise<void> {
  const position = await playerPosition(tabId, doc);
  if (Math.abs(position.seconds - at) > 0.25 || Math.abs(position.duration - duration) > 1) {
    throw new Error('播放器位置或时长已变化，未继续录制。');
  }
}

function interrupted(signal: AbortSignal, fallback: string): string {
  return signal.reason instanceof Error && signal.reason.name !== 'AbortError' ? signal.reason.message : fallback;
}

async function batchError(message: string, recover = false, lookup?: LookupFailure): Promise<RouteState> {
  const task = batch;
  const label = task?.single ? '单次笔记任务已停止。' : task
    ? `第 ${Math.min(task.index + 1, task.lessons.length)} 节${lookup ? '未开始' : '已停'}，已保存 ${task.index} / ${task.lessons.length} 份。` : '连播已中断。';
  const mayBeRecording = !!task?.handle || preparing?.requested;
  endBatch();
  await stop().catch(() => undefined);
  const lesson = task?.lessons[task.index];
  const url = lesson && progressUrl(lesson.url);
  const progress = url && (await readProgress().catch(() => [])).find(entry => entry.url === url);
  const position = progress && task?.segmentStarted && progress.updated >= task.segmentStarted
    ? `视频进度 ${formatTime(progress.seconds)} / ${formatTime(progress.duration)}。` : '';
  const parts = task?.receipt ? `本节前 ${task.part - 1} 段已保存。` : '';
  const error = label + parts + message + position + (mayBeRecording ? ' 请检查微信，如仍在录音请手动结束。' : '');
  if (task && lesson) await checkpoint(task, parts + position + (lookup ? '查找回放失败。'
    : message.includes('取消') ? '用户已取消。' : message.includes('微信录音已中断') ? '微信录音中断或切换。'
    : recover ? '本段笔记未确认保存。' : '播放或录音未能继续。'));
  const draft = recover && task?.segmentStarted && lesson && url
    ? { course: task.name, title: lesson.title, started: task.segmentStarted, url } : undefined;
  await chrome.storage.session.set({ [ERROR_KEY]: lookup?.report(error) ?? error, [RECOVERY_KEY]: draft ?? null });
  return { status: 'error', error, canRecover: !!draft, lookupFailedAt: lookup?.when };
}

type Boundary = { seconds: number; wasPaused: boolean };

async function advance(tabId: number, url: string, task: Batch, doc: string, boundary?: Boundary): Promise<RouteState> {
  const course = task.lessons[task.index];
  if (!task.handle || course.url !== url) return batchError('未能确认当前课次。');
  const abort = new AbortController();
  const state: RouteState = { status: 'paused', tabId, title: course.title,
    preparing: '正在结束录音并等待微信生成笔记…', batch: batchLabel(task) };
  preparing = { state, abort };
  const index = task.index;
  try {
    if (boundary) {
      await verifyPlayer(tabId, doc);
      await verifyBoundary(tabId, doc, boundary.seconds, task.duration);
    }
    await chrome.storage.session.remove('lesson');
    if ((await callAudio({ type: 'pause', preparing: true })).status !== 'paused') throw new Error('转送已断开。');
    state.waitingSince = Date.now();
    if (boundary) {
      state.continuingSegment = !boundary.wasPaused;
      state.preparing = `长课已暂停，正在保存第 ${task.part} 段…`;
      state.batch = `${batchLabel(task)} · 已录到 ${formatTime(boundary.seconds)}`;
    }
    await checkpoint(task, boundary ? `视频已暂停在 ${formatTime(boundary.seconds)}，等待微信摘要。` : '课次已播完，等待微信摘要。');
    await showStatus(state);
    const notes = await task.handle.finish(abort.signal);
    delete state.waitingSince;
    task.handle = undefined;
    task.segmentId = undefined;
    preparing.requested = false;
    abort.signal.throwIfAborted();
    state.preparing = '正在保存并核对笔记…';
    const note = { ...notes, course: task.name, title: course.title, url, started: task.started };
    // A partial lesson only increments the part counter. Keep the document,
    // original player, cable, and file receipt until the whole lesson ends.
    let path: string;
    if (boundary || task.receipt || (task.index === 0 && task.resumeFirst)) {
      task.receipt = await writeNotePart(note, {
        index: task.part, from: task.from, to: boundary?.seconds ?? task.duration, final: !boundary,
      }, task.receipt);
      path = task.receipt.path;
    } else path = await writeNote(note);
    task.segmentStarted = undefined;
    if (boundary) {
      task.from = boundary.seconds;
      task.part++;
      await checkpoint(task, `上一段已保存至 ${formatTime(task.from)}，尚未续录。`);
      abort.signal.throwIfAborted();
      if (boundary.wasPaused) return batchError('分段时视频已暂停，未自动恢复。请检查播放进度后续录。');
      state.batch = batchLabel(task);
      state.preparing = `已保存第 ${task.part - 1} 段，正在从 ${formatTime(task.from)} 续录…`;
      await showStatus(state);
      await requireFolder();
      await checkInput(abort.signal);
      return await startCurrent(tabId, url, course, doc);
    }
    task.receipt = undefined;
    task.part = 1;
    task.from = task.duration = 0;
    task.index++;
    abort.signal.throwIfAborted();
    if (task.index === task.lessons.length) {
      endBatch();
      const done = await stop();
      const report = task.single ? `本次笔记已保存 · ${path}` : `已保存 ${task.index} 份笔记，最后一份为 ${path}`;
      await chrome.storage.session.set({ [reportKey]: report });
      await chrome.storage.local.remove(checkpointKey).catch(() => undefined);
      return { ...done, batch: report };
    }
    const next = task.lessons[task.index];
    state.preparing = '正在准备下一节…';
    state.title = next.title;
    state.batch = batchLabel(task);
    await checkpoint(task, '上一节已保存，正在准备本节。');
    await showStatus(state);
    await requireFolder();
    const audio = await callAudio({ type: 'status' });
    if (audio.status !== 'paused' || audio.tabId !== tabId || audio.courseUrl !== url) throw new Error('音频连接已中断。');
    const tab = await chrome.tabs.get(tabId);
    if (tab.pendingUrl || !sameLesson(tab.url, url)) throw new Error('已离开本节课程页面。');
    if (!tab.active) throw new Error('课程标签页没有选中，请切回原页，从下一节继续连播。');
    checkTabAudio(tab, true);
    await resolveCurrent(task, abort.signal, tabId);
    state.preparing = '正在检查下一节的录音输入…';
    await checkInput(abort.signal);
    return await startCurrent(tabId, tab.url, next);
  } catch (error) {
    if (!abort.signal.aborted && error instanceof LookupFailure) return batchError(error.message, false, error);
    return batchError(abort.signal.aborted ? interrupted(abort.signal, task.single ? '已取消保存。' : '已取消连播。') : reason(error),
      !!task.segmentStarted && (task.index === index || !!task.handle)
        && (!abort.signal.aborted || abort.signal.reason?.name !== 'AbortError'));
  } finally {
    preparing = undefined;
  }
}

const OFFSCREEN_PAGE = 'offscreen.html';
const ERROR_KEY = 'routeStartError';
let preparing: { state: RouteState; abort: AbortController; requested?: boolean } | undefined;
const badge = {
  preparing: { text: '…', color: '#875316', label: '正在准备课程' },
  saving: { text: '存', color: '#875316', label: '正在结束录音并保存本节笔记' },
  running: { text: 'ON', color: '#22636c', label: '正在转送' },
  paused: { text: 'Ⅱ', color: '#875316', label: '已暂停转送' },
  error: { text: '!', color: '#8e2f32', label: '转送出错' },
  stopped: { text: '', color: '#22636c', label: '' },
};
let displayed: keyof typeof badge | undefined;
let pending: Promise<unknown> = Promise.resolve();

async function showStatus(state: RouteState): Promise<RouteState> {
  const stage = state.waitingSince ? 'saving' : state.preparing ? 'preparing' : state.status;
  if (displayed === stage) return state;
  const { text, color, label } = badge[stage];
  const name = chrome.runtime.getManifest().name;
  try {
    await Promise.all([
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color }),
      chrome.action.setTitle({ title: label ? `${name} · ${label}` : name }),
    ]);
    displayed = stage;
  } catch {
    // A toolbar update must not prevent the popup from receiving the audio state.
    displayed = undefined;
  }
  return state;
}

function enqueue(task: () => Promise<RouteState>): Promise<RouteState> {
  const result = pending.then(task).then(restoreDevices, async (error) => {
    // Even if the final offscreen page has already disappeared, do not
    // strand the system on the cable. A volume/save error is not a stop.
    if (deviceRoute && !await offscreenExists().catch(() => false)) {
      endBatch();
      return restoreDevices({ status: 'error', error: reason(error) });
    }
    throw error;
  }).then(showStatus);
  pending = result.catch(() => undefined);
  return result;
}

async function offscreenExists(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PAGE)],
  });
  return contexts.length > 0;
}

async function callAudio(command: AudioCommand): Promise<RouteState> {
  const state = await chrome.runtime.sendMessage({ target: 'offscreen', ...command });
  if (!state) throw new Error('音频处理页面无响应，请重新加载扩展。');
  return state;
}

async function idleState(): Promise<RouteState> {
  const [remembered, settings] = await Promise.all([
    chrome.storage.session.get(ERROR_KEY),
    readSettings(),
  ]);
  const saved = remembered[ERROR_KEY];
  const lookup = saved && typeof saved === 'object' && 'message' in saved && 'when' in saved
    && typeof saved.message === 'string' && typeof saved.when === 'number'
    ? { message: saved.message, when: saved.when, key: 'key' in saved ? saved.key : undefined } : undefined;
  const error = lookup?.message ?? saved;
  const report = (await chrome.storage.session.get(reportKey))[reportKey];
  const previous = !report && !error && !batch && (await chrome.storage.local.get(checkpointKey))[checkpointKey];
  const interruptedTask = typeof previous === 'string' ? '上次任务记录 · ' + previous : undefined;
  const monitorVolume = settings?.monitorVolume ?? DEFAULT_VOLUME;
  const recovery = typeof error === 'string' && !!(await chrome.storage.session.get(RECOVERY_KEY))[RECOVERY_KEY];
  if (!recovery && lookup && typeof lookup.key === 'string') {
    const [history, catalog] = await Promise.all([readProgress(), readCatalog()]);
    const known = [...history, ...catalog].filter((entry) => entry.url && lookupKey(entry) === lookup.key);
    if (new Set(known.map((row) => row.url)).size === 1) {
      await chrome.storage.session.remove(ERROR_KEY);
      return { status: 'stopped', monitorVolume, batch: '已找到上次缺少的回放，可以重试。' };
    }
  }
  return typeof error === 'string'
    ? { status: 'error', error, monitorVolume, ...(lookup ? { lookupFailedAt: lookup.when } : {}),
      ...(recovery ? { canRecover: true } : {}) }
    : { status: 'stopped', monitorVolume, ...(typeof report === 'string' ? { batch: report }
      : interruptedTask ? { batch: interruptedTask } : {}) };
}

async function retire(state: RouteState): Promise<RouteState> {
  // A preparation error can occur after capture or playback has begun.
  // Keep the lesson binding available until the offscreen page has released it.
  await callAudio({ type: 'stop' }).catch(() => undefined);
  // Preserve the diagnosis after closing the document, without keeping a page title.
  try {
    await chrome.storage.session.remove('lesson').catch(() => undefined);
    if (state.error) await chrome.storage.session.set({ [ERROR_KEY]: state.error });
  } catch {
    // An unavailable session store must not hide the actual failure.
    state = { ...state, error: `${state.error}（本次错误未能保存）` };
  } finally {
    manualSource = undefined;
    await chrome.offscreen.closeDocument();
  }
  return state;
}

async function control(command: Exclude<AudioCommand, { type: 'start' }>): Promise<RouteState> {
  if (!await offscreenExists()) return idleState();
  const state = await callAudio(command);
  return state.status === 'running' || state.status === 'paused' ? state : retire(state);
}

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function begin(target: Promise<chrome.tabs.Tab | undefined>, course?: Course): Promise<RouteState> {
  if (await offscreenExists()) {
    const current = await callAudio({ type: 'status' });
    if (current.status === 'running' || current.status === 'paused') return current;
    await restoreDevices(await retire(current));
  }
  await chrome.storage.session.remove(ERROR_KEY);
  await chrome.storage.session.remove(reportKey);
  await chrome.storage.session.remove(RECOVERY_KEY);
  await chrome.storage.local.remove(checkpointKey).catch(() => undefined);
  let created = false;
  let state: RouteState;
  try {
    const settings = await readSettings();
    if (!settings) throw new Error('请先在设备设置中选择虚拟音频线。');

    const tab = await target;
    if (tab?.id === undefined || /^(chrome|edge|chrome-extension|devtools):/i.test(tab.url ?? '')) {
      throw new Error('请切换到课程网页，再从工具栏打开本扩展。');
    }

    if (course) {
      if (!/^https?:\/\//.test(tab.url ?? '')) throw new Error('请先打开同济、B 站或 YouTube 网页，再从工具栏选择课程。');
      if (!preparing) throw new Error('课程启动请求已失效。');
      await showStatus(preparing.state);
      preparing.abort.signal.throwIfAborted();
      preparing.state.tabId = tab.id;
      checkTabAudio(tab);
      if (!settings.monitorVolume && tab.url && !tab.pendingUrl && !course.card && sameLesson(tab.url, course.url)) {
        await pausePage(tab.id, tab.url).catch(() => undefined);
        preparing.abort.signal.throwIfAborted();
      }
      if (batch) {
        preparing.state.preparing = '正在核对课次和笔记目录…';
        await requireFolder();
        validateQueue(batch);
        await resolveCurrent(batch, preparing.abort.signal, tab.id);
        preparing.state.preparing = '正在检查微信录音笔…';
      }
      await checkInput(preparing.abort.signal);
      preparing.abort.signal.throwIfAborted();
    }

    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: 'Capture the selected course tab and send its audio to the virtual cable with optional monitoring.',
    });
    created = true;

    manualSource = undefined;
    if (!course && tab.url && chrome.scripting) {
      const [page] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] }, injectImmediately: true,
        func: (expected: string) => location.href === expected, args: [tab.url],
      }).catch(() => []);
      if (page?.result && page.documentId) manualSource = { tabId: tab.id, url: tab.url, doc: page.documentId };
    }
    let streamId: string;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (error) {
      throw new Error(`无法捕获这个标签页。请从课程页的工具栏重新打开扩展。${reason(error)}`);
    }
    state = await callAudio({
      type: 'start', streamId, tabId: tab.id, title: course?.title || tab.title || '课程标签页', settings,
      courseUrl: course?.url,
    });
    if (course && preparing && state.status === 'paused') {
      state = await startCurrent(tab.id, tab.url, course);
    } else if (state.status === 'running') {
      if (!course) await connectDevices(true);
      if (!tab.incognito && tab.url) void watchProgress(tab.id, tab.url, tab.title);
    }
  } catch (error) {
    const recorderRequested = preparing?.requested;
    endBatch();
    const detail = course && preparing?.abort.signal.aborted ? interrupted(preparing.abort.signal, '已取消课程启动。') : reason(error);
    state = { status: 'error', error: detail + (recorderRequested ? '请检查微信录音笔，如已开始录音请手动结束。' : '') };
    if (!created) {
      const previous = error instanceof LookupFailure && !preparing?.abort.signal.aborted
        ? error.report(detail) : state.error;
      await chrome.storage.session.set({ [ERROR_KEY]: previous });
      return idleState();
    }
  }
  if (state.status === 'error') endBatch();
  return state.status === 'running' || state.status === 'paused' ? state : retire(state);
}

async function stop(): Promise<RouteState> {
  if (!await offscreenExists()) return idleState();
  // The error is cleared on start. Stopping a live route needs no storage access.
  try {
    const stopped = await callAudio({ type: 'stop' });
    await chrome.storage.session.remove('lesson').catch(() => undefined);
    return stopped;
  } finally {
    manualSource = undefined;
    await chrome.offscreen.closeDocument();
  }
}

async function execute(command: Command, selected?: Promise<chrome.tabs.Tab | undefined>): Promise<RouteState> {
  switch (command.type) {
    case 'status': {
      const current = await control({ type: 'status' });
      if (batch && !current.courseUrl) return batchError(current.error || '课程采集已断开。', !!batch.handle);
      if (batch) return { ...current, batch: batchLabel(batch) };
      if (current.courseUrl && (await storedLesson())?.queued) return batchError('录音助手连接已丢失。');
      return current;
    }
    case 'start':
      return begin(selected ?? Promise.resolve(undefined));
    case 'course':
    case 'batch': {
      try {
        if (batch) throw new Error('请先结束当前连播。');
        if (command.type === 'batch' || command.saveNote === true) {
          const single = command.type === 'course';
          const lessons = (single ? [command.course] : command.lessons).map(validateCourse);
          const resumeFirst = single ? undefined : command.resumeFirst;
          if (resumeFirst && (lessons[0].card || progressUrl(lessons[0].url) !== resumeFirst.url
            || !Number.isFinite(resumeFirst.seconds) || !Number.isFinite(resumeFirst.duration)
            || resumeFirst.seconds < 0 || resumeFirst.seconds >= resumeFirst.duration)) {
            throw new Error('首节续录位置与所选课次不符，请重新选择。');
          }
          if (await offscreenExists()) {
            const route = await control({ type: 'status' });
            if (route.status === 'running' || route.status === 'paused') return route;
          }
          const name = single ? courseName(lessons[0]) : command.courseName;
          for (const lesson of lessons) {
            if (biliPart(lesson.url)) lesson.title = biliTitle(lesson);
          }
          const task: Batch = { single, name,
            lessons, index: 0, started: 0, urls: new Set(), resumeFirst, part: 1, from: 0, duration: 0 };
          batch = task;
          try {
            return await begin(selected ?? Promise.resolve(undefined), lessons[0]);
          } catch (error) {
            if (batch === task) endBatch();
            throw error;
          }
        }
        return await begin(selected ?? Promise.resolve(undefined), validateCourse(command.course));
      } finally {
        preparing = undefined;
      }
    }
    case 'pause':
    case 'resume':
      return control({ type: command.type });
    case 'stop':
      return batch ? batchError(batch.single ? '已取消保存。' : '已取消连播。') : stop();
    case 'clearError':
      // A second popup may already have started another course.
      await chrome.storage.session.remove(ERROR_KEY);
      await chrome.storage.session.remove(RECOVERY_KEY);
      if (!batch) await chrome.storage.local.remove(checkpointKey).catch(() => undefined);
      return control({ type: 'status' });
    case 'volume': {
      const volume = normalizeVolume(command.volume);
      if (volume > 0 && !(await readSettings())?.monitorDeviceId && !await offscreenExists()) {
        throw new Error('请先在设备设置中选择听课设备。');
      }
      const state = await control({ type: 'volume', volume });
      const applied = state.status === 'running' || state.status === 'paused' ? state.monitorVolume ?? 0 : volume;
      try {
        await writeMonitorVolume(applied);
      } catch {
        throw new Error('无法保存听课音量，请检查扩展存储后重试。');
      }
      return { ...state, monitorVolume: applied };
    }
  }
}

function isCommand(value: unknown): value is Command & { target: 'background' } {
  if (typeof value !== 'object' || value === null || !('target' in value) || value.target !== 'background'
    || !('type' in value)) return false;
  if (value.type === 'volume') {
    return 'volume' in value && typeof value.volume === 'number' && Number.isFinite(value.volume);
  }
  if (value.type === 'batch') {
    return 'courseName' in value && typeof value.courseName === 'string' && !!value.courseName.trim()
      && 'lessons' in value && Array.isArray(value.lessons) && value.lessons.length > 0 && value.lessons.length <= 300
      && value.lessons.every((item) => item && typeof item.url === 'string' && typeof item.title === 'string');
  }
  if (value.type === 'course') {
    return 'course' in value && typeof value.course === 'object' && value.course !== null
      && 'url' in value.course && typeof value.course.url === 'string'
      && 'title' in value.course && typeof value.course.title === 'string';
  }
  return ['status', 'start', 'pause', 'resume', 'stop', 'clearError'].some((type) => type === value.type);
}

// Stop only the automatic session bound to this exact player. A manual capture
// or a later course in the same browser tab must not inherit an old event.
async function storedLesson() {
  const { lesson } = await chrome.storage.session.get('lesson');
  if (!lesson || typeof lesson !== 'object' || !('tabId' in lesson) || typeof lesson.tabId !== 'number'
    || !('url' in lesson) || typeof lesson.url !== 'string' || !('doc' in lesson) || typeof lesson.doc !== 'string') return;
  return { tabId: lesson.tabId, url: lesson.url, doc: lesson.doc, queued: 'queued' in lesson && lesson.queued === true,
    segmentId: 'segmentId' in lesson && typeof lesson.segmentId === 'string' ? lesson.segmentId : undefined };
}

let manualSource: { tabId: number; url: string; doc: string } | undefined;
async function silenceSource(tabId: number, courseUrl: string | undefined, quiet: boolean): Promise<void> {
  if (courseUrl) {
    const lesson = await storedLesson();
    if (lesson?.tabId === tabId && sameLesson(lesson.url, courseUrl)) await pausePrepared(tabId, lesson.doc);
    return;
  }
  const source = manualSource;
  manualSource = undefined;
  if (quiet && source?.tabId === tabId) await pausePage(tabId, source.url, source.doc);
}

async function checkLesson(tabId: number, doc?: string, reloading = false,
  segmentId?: string, boundary?: Boundary, failed?: string): Promise<void> {
  const lesson = await storedLesson();
  if (!lesson || lesson.tabId !== tabId || (doc && (lesson.doc !== doc || lesson.segmentId !== segmentId))) return;
  await enqueue(async () => {
    const latest = await storedLesson();
    const state = await control({ type: 'status' });
    if (latest?.doc !== lesson.doc || latest.segmentId !== lesson.segmentId
      || state.tabId !== tabId || state.courseUrl !== lesson.url) return state;
    if (!doc && !reloading && sameLesson((await chrome.tabs.get(tabId).catch(() => undefined))?.url, lesson.url)) return state;
    if (lesson.queued) {
      if (!doc || !batch) return batchError('课程页面或录音助手已断开。');
      if (!segmentId || segmentId !== batch.segmentId) return state;
      if (failed) return batchError(failed, true);
      if (boundary && state.status === 'paused') boundary.wasPaused = true;
      return advance(tabId, lesson.url, batch, doc, boundary);
    }
    return stop();
  });
}

chrome.tabs.onUpdated?.addListener((tabId, changes, tab) => {
  if (isLookupTab(tabId)) return;
  if ((changes.status === 'complete' || changes.url) && !tab?.incognito && tab?.url?.startsWith('https://look.tongji.edu.cn/livingroom')) {
    void watchProgress(tabId, tab.url);
  }
  if (changes.url || changes.status === 'loading') {
    void checkLesson(tabId, undefined, changes.status === 'loading' && !changes.url).catch(() => undefined);
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message && typeof message === 'object' && 'type' in message && 'target' in message && message.target === 'background') {
    // Never enqueue this acknowledgement. The current command can itself be
    // waiting for the offscreen document to finish stopping the capture.
    if (message.type === 'silenceSource' && sender.url === chrome.runtime.getURL(OFFSCREEN_PAGE)
      && 'tabId' in message && typeof message.tabId === 'number') {
      const url = 'courseUrl' in message && typeof message.courseUrl === 'string' ? message.courseUrl : undefined;
      void silenceSource(message.tabId, url, 'quiet' in message && message.quiet === true)
        .then(() => respond(true), () => respond(false));
      return true;
    }
    if (message.type === 'checkRecorder' && sender.url === chrome.runtime.getURL('popup.html')) {
      if (preparing || batch) { respond({ failure: '当前录音任务还未结束。' }); return; }
      void checkInput().then(() => respond({ ready: true }), (error) => respond({ failure: reason(error) }));
      return true;
    }
    if (message.type === 'previewDirectory' && sender.url === chrome.runtime.getURL('popup.html')
      && 'tabId' in message && typeof message.tabId === 'number' && 'doc' in message && typeof message.doc === 'string'
      && 'url' in message && typeof message.url === 'string') {
      void previewDirectory(message.tabId, message.doc, message.url).then(respond, (error) => respond({ failure: reason(error) }));
      return true;
    }
    if (message.type === 'identify' && sender.url === chrome.runtime.getURL('popup.html')
      && 'tabId' in message && typeof message.tabId === 'number') {
      void identifyCourses(message.tabId).then(respond, (error) => respond({ failure: reason(error) }));
      return true;
    }
    if (message.type === 'progress' && 'entry' in message && sender.tab && !sender.tab.incognito && sender.frameId === 0) {
      const entry = message.entry as import('./progress.js').Progress;
      const url = progressUrl(sender.url ?? '');
      if (!url || url !== entry?.url || (sender.tab.id !== undefined && isLookupTab(sender.tab.id))) return;
      void saveProgress(entry, 'ended' in message && message.ended === true).then(() => {
        if (url.startsWith('https://look.tongji.edu.cn/') && typeof entry.title === 'string' && entry.seconds >= 2) {
          void rememberOpenedReplay(entry.title, url).catch(() => undefined);
        }
        respond(true);
      }, () => respond(false));
      return true;
    }
    if (sender.url === chrome.runtime.getURL('popup.html') && (message.type === 'listen' || message.type === 'forget')
      && 'url' in message && typeof message.url === 'string' && progressUrl(message.url) === message.url) {
      if (message.type === 'listen') {
        if (preparing || batch) { respond({ failure: '请先结束当前课程。' }); return; }
        void listen(message.url).catch(async error => {
          await chrome.storage.session.set({ [ERROR_KEY]: reason(error) });
          await showStatus(await idleState());
        });
        respond({ ok: true });
        return;
      }
      void forgetProgress(message.url).then(() => respond({ ok: true }), () => respond({ failure: '无法清除进度。' }));
      return true;
    }
  }
  if (sender.tab?.id !== undefined && sender.documentId && sender.frameId === 0 && message && typeof message === 'object'
    && 'target' in message && message.target === 'background' && 'type' in message
    && (message.type === 'lessonEnded' || message.type === 'segmentDue' || message.type === 'segmentFailed')) {
    const id = 'segmentId' in message && typeof message.segmentId === 'string' ? message.segmentId : undefined;
    if (message.type !== 'lessonEnded' && !id) return;
    const boundary = message.type === 'segmentDue' && 'seconds' in message
      && typeof message.seconds === 'number' && Number.isFinite(message.seconds)
      ? { seconds: message.seconds, wasPaused: 'wasPaused' in message && message.wasPaused === true } : undefined;
    if (message.type === 'segmentDue' && !boundary) return;
    const failure = message.type === 'segmentFailed' ? ('message' in message && typeof message.message === 'string'
      ? message.message.slice(0, 128) : '原课程播放器或音源已变化，已停止分段录音。') : undefined;
    // The native port keeps the worker alive as WeType generates notes. Never
    // retain the ending page's response channel across the next navigation.
    void checkLesson(sender.tab.id, sender.documentId, false, id, boundary, failure).catch((error) => {
      if (id && batch?.segmentId === id) void enqueue(() => batch?.segmentId === id
        ? batchError(reason(error), true) : control({ type: 'status' }));
    });
    respond(true);
    return;
  }
  if (sender.url === chrome.runtime.getURL(OFFSCREEN_PAGE)
    && message && typeof message === 'object' && 'type' in message && message.type === 'routeEnded') {
    // A later start may already be queued. Only retire a document that is still idle.
    enqueue(async () => {
      const state = await control({ type: 'status' });
      return batch && !state.courseUrl ? batchError(state.error || '转送中断。') : state;
    }).then(respond, () => respond(undefined));
    return true;
  }
  if (!isCommand(message)) return;
  if ((message.type === 'course' || message.type === 'batch') && sender.url !== chrome.runtime.getURL('popup.html')) return;
  if (preparing) {
    if (message.type === 'stop') preparing.abort.abort();
    else {
      respond(preparing.state);
      return;
    }
  }
  if (message.type === 'course' || message.type === 'batch') {
    // Register before the first asynchronous lookup, so an immediate Stop is effective.
    preparing = {
      state: { status: 'paused', preparing: '正在检查录音设备…', title: message.type === 'batch' ? message.courseName : message.course.title },
      abort: new AbortController(),
    };
  }
  const selected = message.type === 'start' || message.type === 'course' || message.type === 'batch' ? activeTab().catch(() => undefined) : undefined;
  enqueue(() => execute(message, selected)).then(respond, (error: unknown) => {
    respond({ failure: reason(error) });
  });
  return true;
});
