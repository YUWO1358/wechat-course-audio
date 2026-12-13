import { DEFAULT_VOLUME, normalizeVolume, readSettings, recorder, startRecorder, writeMonitorVolume } from './protocol.js';
import { parseCourse } from './courses.js';
import type { Course } from './courses.js';
import { prepareLesson, playLesson, resolveCard, sameLesson, verifyPlayer } from './playback.js';
import type { Command, RouteState } from './protocol.js';
import type { AudioCommand } from './offscreen.js';

const OFFSCREEN_PAGE = 'offscreen.html';
const ERROR_KEY = 'routeStartError';
let preparing: { state: RouteState; abort: AbortController } | undefined;
const badge = {
  running: { text: 'ON', color: '#22636c', label: '正在转送' },
  paused: { text: 'Ⅱ', color: '#875316', label: '已暂停转送' },
  error: { text: '!', color: '#8e2f32', label: '转送出错' },
  stopped: { text: '', color: '#22636c', label: '' },
};
let displayed: RouteState['status'] | undefined;
let pending: Promise<unknown> = Promise.resolve();

async function showStatus(state: RouteState): Promise<RouteState> {
  if (displayed === state.status) return state;
  const { text, color, label } = badge[state.status];
  const name = chrome.runtime.getManifest().name;
  try {
    await Promise.all([
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color }),
      chrome.action.setTitle({ title: label ? `${name} · ${label}` : name }),
    ]);
    displayed = state.status;
  } catch {
    // A toolbar update must not prevent the popup from receiving the audio state.
    displayed = undefined;
  }
  return state;
}

function enqueue(task: () => Promise<RouteState>): Promise<RouteState> {
  const result = pending.then(task).then(showStatus);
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
  const error = remembered[ERROR_KEY];
  const monitorVolume = settings?.monitorVolume ?? DEFAULT_VOLUME;
  return typeof error === 'string'
    ? { status: 'error', error, monitorVolume }
    : { status: 'stopped', monitorVolume };
}

async function retire(state: RouteState): Promise<RouteState> {
  // Preserve the diagnosis after closing the document, without keeping a page title.
  try {
    await chrome.storage.session.remove('lesson').catch(() => undefined);
    if (state.error) await chrome.storage.session.set({ [ERROR_KEY]: state.error });
  } catch {
    // An unavailable session store must not hide the actual failure.
    state = { ...state, error: `${state.error}（本次错误未能保存）` };
  } finally {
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
    await retire(current);
  }
  await chrome.storage.session.remove(ERROR_KEY);
  let created = false;
  let recorderRequested = false;
  let state: RouteState;
  try {
    const settings = await readSettings();
    if (!settings) throw new Error('请先在设置中选择虚拟音频线和监听设备。');

    const tab = await target;
    if (tab?.id === undefined || /^(chrome|edge|chrome-extension|devtools):/i.test(tab.url ?? '')) {
      throw new Error('请切换到课程网页，再从工具栏打开本扩展。');
    }

    if (course) {
      if (!/^https?:\/\//.test(tab.url ?? '')) throw new Error('请先打开同济或 YouTube 网页，再从工具栏选择课程。');
      if (!preparing) throw new Error('课程启动请求已失效。');
      preparing.abort.signal.throwIfAborted();
      preparing.state.tabId = tab.id;
      if (await recorder('check') !== 'ready') throw new Error('微信已有录音，请先结束原录音。');
      preparing.abort.signal.throwIfAborted();
    }

    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: 'Capture the selected course tab and route its audio to two chosen output devices.',
    });
    created = true;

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
      const signal = preparing.abort.signal;
      signal.throwIfAborted();
      if (course.card) {
        preparing.state.preparing = '正在打开同济课次…';
        course.url = await resolveCard(course, signal);
      }
      preparing.state.preparing = '正在等待课程播放器…';
      const doc = await prepareLesson(tab.id, tab.url, course, signal);
      const ensureLesson = async () => {
        signal.throwIfAborted();
        await verifyPlayer(tab.id!, doc);
        if ((await callAudio({ type: 'status' })).status !== 'paused') throw new Error('音频连接已中断。');
        const current = await chrome.tabs.get(tab.id!);
        if (current.pendingUrl || !current.active || current.mutedInfo?.muted || !sameLesson(current.url, course.url)) {
          throw new Error('播放页已改变，请重新选择课程。');
        }
        signal.throwIfAborted();
      };
      await ensureLesson();
      preparing.state.preparing = '正在启动微信录音笔…';
      recorderRequested = true;
      await startRecorder(signal, ensureLesson);
      signal.throwIfAborted();
      await chrome.storage.session.set({ lesson: { tabId: tab.id, url: course.url, doc } });
      await ensureLesson();
      state = await callAudio({ type: 'resume', courseUrl: course.url });
      if (state.status !== 'running') throw new Error('转送未能恢复。');
      signal.throwIfAborted();
      await playLesson(tab.id, doc);
      const playing = await chrome.tabs.get(tab.id);
      if (playing.pendingUrl || !sameLesson(playing.url, course.url)) throw new Error('已离开课程页面。');
      signal.throwIfAborted();
    }
  } catch (error) {
    const detail = course && preparing?.abort.signal.aborted ? '已取消课程启动。' : reason(error);
    state = { status: 'error', error: detail + (recorderRequested ? '请检查微信录音笔，如已开始录音请手动结束。' : '') };
    if (!created) {
      await chrome.storage.session.set({ [ERROR_KEY]: state.error });
      return idleState();
    }
  }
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
    await chrome.offscreen.closeDocument();
  }
}

async function execute(command: Command, selected?: Promise<chrome.tabs.Tab | undefined>): Promise<RouteState> {
  switch (command.type) {
    case 'status':
      return control({ type: 'status' });
    case 'start':
      return begin(selected ?? Promise.resolve(undefined));
    case 'course': {
      try {
        const course = parseCourse(command.course.url, command.course.title);
        if (!course) throw new Error('仅支持同济回放页和 YouTube 视频链接。');
        const card = command.course.card;
        if (card) {
          if (!course.url.startsWith('https://look.tongji.edu.cn/') || !Number.isInteger(card.tabId)
            || typeof card.doc !== 'string' || typeof card.key !== 'string' || !card.key || card.key.length > 1024
            || typeof card.name !== 'string' || !card.name || !['week', 'recent', 'catalogue'].includes(card.kind)) {
            throw new Error('课次信息不完整，请刷新。');
          }
          course.card = card;
        }
        return await begin(selected ?? Promise.resolve(undefined), course);
      } finally {
        preparing = undefined;
      }
    }
    case 'pause':
    case 'resume':
      return control({ type: command.type });
    case 'stop':
      return stop();
    case 'clearError':
      // A second popup may already have started another course.
      await chrome.storage.session.remove(ERROR_KEY);
      return control({ type: 'status' });
    case 'volume': {
      const volume = normalizeVolume(command.volume);
      const state = await control({ type: 'volume', volume });
      try {
        await writeMonitorVolume(volume);
      } catch {
        throw new Error('无法保存听课音量，请检查扩展存储后重试。');
      }
      return { ...state, monitorVolume: volume };
    }
  }
}

function isCommand(value: unknown): value is Command & { target: 'background' } {
  if (typeof value !== 'object' || value === null || !('target' in value) || value.target !== 'background'
    || !('type' in value)) return false;
  if (value.type === 'volume') {
    return 'volume' in value && typeof value.volume === 'number' && Number.isFinite(value.volume);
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
  return { tabId: lesson.tabId, url: lesson.url, doc: lesson.doc };
}

async function checkLesson(tabId: number, doc?: string, reloading = false): Promise<void> {
  const lesson = await storedLesson();
  if (!lesson || lesson.tabId !== tabId || (doc && lesson.doc !== doc)) return;
  await enqueue(async () => {
    const latest = await storedLesson();
    const state = await control({ type: 'status' });
    if (latest?.doc !== lesson.doc || state.tabId !== tabId || state.courseUrl !== lesson.url) return state;
    if (!doc && !reloading && sameLesson((await chrome.tabs.get(tabId).catch(() => undefined))?.url, lesson.url)) return state;
    return stop();
  });
}

chrome.tabs.onUpdated?.addListener((tabId, changes) => {
  if (changes.url || changes.status === 'loading') {
    void checkLesson(tabId, undefined, changes.status === 'loading' && !changes.url).catch(() => undefined);
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (sender.tab?.id !== undefined && sender.documentId && message && typeof message === 'object'
    && 'type' in message && message.type === 'lessonEnded') {
    void checkLesson(sender.tab.id, sender.documentId).then(() => respond(true), () => respond(false));
    return true;
  }
  if (sender.url === chrome.runtime.getURL(OFFSCREEN_PAGE)
    && message && typeof message === 'object' && 'type' in message && message.type === 'routeEnded') {
    // A later start may already be queued. Only retire a document that is still idle.
    enqueue(() => control({ type: 'status' })).then(respond, () => respond(undefined));
    return true;
  }
  if (!isCommand(message)) return;
  if (message.type === 'course' && sender.url !== chrome.runtime.getURL('popup.html')) return;
  if (preparing) {
    if (message.type === 'stop') preparing.abort.abort();
    else {
      respond(preparing.state);
      return;
    }
  }
  if (message.type === 'course') {
    // Register before the first asynchronous lookup, so an immediate Stop is effective.
    preparing = {
      state: { status: 'paused', preparing: '正在检查录音设备…', title: message.course.title },
      abort: new AbortController(),
    };
  }
  const selected = message.type === 'start' || message.type === 'course' ? activeTab().catch(() => undefined) : undefined;
  enqueue(() => execute(message, selected)).then(respond, (error: unknown) => {
    respond({ failure: reason(error) });
  });
  return true;
});
