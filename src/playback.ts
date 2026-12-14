import { parseCourse } from './courses.js';
import type { Course } from './courses.js';
import { progressUrl, readProgress } from './progress.js';
import { tongjiCards } from './tongji.js';
import { locatePlayers } from './tracking.js';
import type { PlayerWindow } from './tracking.js';

// Bind a seek to the exact document chosen by this preparation, not a later page in the same tab.
const prepared = new WeakMap<AbortSignal, { tabId: number; url: string; doc: string }>();

export class ReplayUnavailable extends Error {}

// Card buttons do not expose links. Resolve them on the exact document from
// which they were scanned, then validate the resulting public replay address.
export async function resolveCard(course: Course, signal: AbortSignal): Promise<string> {
  const card = course.card!;
  const changed = '课表已变化，请刷新课程后重试。';
  const source = await chrome.tabs.get(card.tabId);
  if (source.pendingUrl || parseCourse(source.url ?? '')?.url !== course.url) throw new Error(changed);
  signal.throwIfAborted();
  const before = progressUrl(course.url);
  const deadline = Date.now() + 7500;
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: card.tabId, documentIds: [card.doc] }, world: 'MAIN',
    func: tongjiCards, args: [card.key, true],
  }).catch(() => []);
  const selected = frame?.result?.[0];
  if (selected && (selected.key !== card.key || selected.title !== course.title
    || selected.name !== card.name || selected.kind !== card.kind
    || (card.kind === 'week' && (!card.day || selected.day !== card.day)))) throw new Error(changed);
  // A navigation can destroy the injected frame before its result arrives.
  // A different hash, tracking flag or parameter order is still the same lesson.
  const opened = progressUrl(selected?.resolved ?? '');
  if (opened?.startsWith('https://look.tongji.edu.cn/livingroom?') && opened !== before) return opened;
  do {
    signal.throwIfAborted();
    const tab = await chrome.tabs.get(card.tabId);
    if (!tab.pendingUrl) {
      const current = progressUrl(tab.url ?? '');
      if (current?.startsWith('https://look.tongji.edu.cn/livingroom?') && current !== before) return current;
      if (tab.url && !parseCourse(tab.url)?.url.startsWith('https://look.tongji.edu.cn/')) throw new Error(changed);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  throw new ReplayUnavailable('已找到目录项，但网页没有返回新的回放地址。请打开这节回放后重试。');
}

export function sameLesson(actual: string | undefined, wanted: string): boolean {
  const parsed = parseCourse(actual ?? '');
  if (!parsed) return false;
  if (parsed.url === wanted) return true;
  const video = new URL(parsed.url);
  if (video.hostname === 'www.bilibili.com') {
    const key = progressUrl(parsed.url);
    return !!key && key === progressUrl(wanted);
  }
  const course = new URL(wanted);
  if (video.origin === 'https://look.tongji.edu.cn' && video.pathname === '/livingroom') {
    const key = progressUrl(video.href);
    if (key) return key === progressUrl(course.href);
    video.searchParams.sort();
    course.searchParams.sort();
    return video.href === course.href;
  }
  return video.hostname === 'www.youtube.com' && course.hostname === video.hostname
    && video.searchParams.get('v') === course.searchParams.get('v');
}

export function matchesHeading(course: Course, heading: string): boolean {
  const normalize = (s: string) => s.normalize('NFKC').replace(/\s/g, '').replace(/[–—至]/g, '-');
  const label = normalize(heading);
  if (course.card?.kind !== 'week') return label === normalize(course.title);
  const match = /^(.+?)\d{4}-(\d{2}-\d{2})第\d{1,2}(?:-\d{1,2})?节$/.exec(label);
  return !!match && match[1] === normalize(course.card.name) && match[2] === course.card.day;
}

export const RECORDING_SEGMENT_MS = 7200000;
type PlayerAction = 'prepare' | 'verify' | 'play' | 'pause';
type PlaybackWindow = PlayerWindow & {
  coursePlayback?: { pause(): void; detach(): void };
  courseLessonValid?: () => boolean;
};
type PlayerPosition = { seconds: number; duration: number };

// This script always runs in the top document chosen by locatePlayers. Keep
// the actual element in the isolated world, including when it lives inside a
// same-origin frame or an open shadow tree. Never select a replacement by ID.
async function player(action: PlayerAction, segmentId: string, segmentMs: number): Promise<string> {
  const scope = window as PlaybackWindow;
  if (action === 'pause') {
    scope.coursePlayback?.pause();
    return 'paused';
  }
  const players = scope.courseAudioPlayers;
  const selected = players?.selected;
  if (!players || !selected) return 'changed';
  const media = selected.media;
  if (media.muted || !media.volume) return 'muted';
  if (media.error) return 'error';
  if (!selected.valid()) return 'changed';
  if (!media.paused && media.readyState < 2) return 'loading';
  if (action !== 'prepare') {
    if (!media.paused || !scope.courseLessonValid?.()) return 'changed';
    const visible = players.scan(media);
    if (visible.status !== 'ready') return visible.status;
    if (visible.media !== media) return 'changed';
    if (action === 'verify') return 'ready';
  }
  if (action === 'prepare' && media.ended) media.currentTime = 0;
  const owner = media.ownerDocument;
  // Same-document navigation can retain both the element and its blob URL.
  // On known replay pages only the lesson identifiers need to stay fixed.
  const page = new URL(location.href);
  const biliPart = players.biliKey?.(page.href);
  const samePage = () => {
    if (location.href === page.href) return true;
    if (biliPart) return players.biliKey?.(location.href) === biliPart;
    const now = new URL(location.href);
    if (now.origin !== page.origin || now.pathname !== page.pathname || now.username || now.password) return false;
    const keys = page.origin === 'https://look.tongji.edu.cn' && page.pathname === '/livingroom'
      ? ['course_id', 'sub_id', 'tenant_code']
      : /(^|\.)youtube\.com$/.test(page.hostname) && /^\/watch\/?$/.test(page.pathname) ? ['v'] : [];
    return keys.length > 0 && keys.every((key) => page.searchParams.getAll(key).length === 1
      && now.searchParams.getAll(key).length === 1 && page.searchParams.get(key) === now.searchParams.get(key));
  };
  const unchanged = () => players.selected === selected && samePage()
    && media.ownerDocument === owner && selected.valid();
  // WeChat records elapsed time even while the page buffers, pauses or
  // changes speed. Allow a short final stretch, never a rolling extension.
  const deadline = Date.now() + segmentMs;
  const grace = Math.min(180000, segmentMs / 40);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const notify = (type: string, extra = {}) => {
    void chrome.runtime.sendMessage({ target: 'background', type, ...(segmentId ? { segmentId } : {}), ...extra })
      .catch(() => undefined);
  };
  const detach = () => {
    if (scope.coursePlayback?.pause === pause) delete scope.coursePlayback;
    clearTimeout(watchdog);
    media.removeEventListener('ended', ended);
    media.removeEventListener('emptied', invalid);
    media.removeEventListener('error', invalid);
    media.removeEventListener('timeupdate', update);
    media.removeEventListener('pause', update);
  };
  const pause = () => {
    detach();
    if (!media.paused && !media.ended && unchanged()) media.pause();
  };
  const ended = () => {
    // A queued event can arrive after this element has already resumed.
    if (scope.coursePlayback?.pause !== pause || !media.ended) return;
    if (players.selected !== selected || !selected.sameSource() || !samePage()
      || (segmentId && !unchanged())) return invalid();
    detach();
    notify('lessonEnded');
  };
  const invalid = () => {
    if (scope.coursePlayback?.pause !== pause) return;
    detach();
    if (players.selected === selected) delete scope.courseLessonValid;
    if (segmentId) notify('segmentFailed', { message: '原课程播放器或音源已失效，无法继续分段录音。' });
  };
  const checkSegment = () => {
    if (scope.coursePlayback?.pause !== pause) return;
    if (!unchanged()) return invalid();
    if (media.ended) return ended();
    const left = deadline - Date.now();
    const tail = (media.duration - media.currentTime) * 1000 / media.playbackRate;
    if (left > 0 || (left + grace > 0 && !media.paused && tail >= 0 && tail <= grace)) {
      clearTimeout(watchdog);
      // Detect a removed element even when it no longer sends media events.
      watchdog = setTimeout(checkSegment, Math.min(30000, left > 0 ? left : left + grace));
      return;
    }
    const wasPaused = media.paused;
    try { pause(); } catch {
      notify('segmentFailed', { message: '原课程播放器拒绝暂停，无法继续分段录音。' });
      return;
    }
    const seconds = media.currentTime;
    if (!unchanged() || !media.paused || media.seeking || !Number.isFinite(seconds)
      || seconds < 0 || !Number.isFinite(media.duration) || seconds >= media.duration) {
      notify('segmentFailed', { message: '未能在原播放器暂停并确认分段位置，请核对课程进度。' });
      return;
    }
    notify('segmentDue', { seconds, ...(wasPaused ? { wasPaused: true } : {}) });
  };
  const update = () => {
    if (Date.now() >= deadline || !selected.sameSource()) checkSegment();
  };
  if (action === 'play') {
    // Claim only playback we initiate. A stop can arrive while play() is
    // pending, and a later manual replay must not inherit this claim.
    scope.coursePlayback?.detach();
    scope.coursePlayback = { pause, detach };
    media.addEventListener('emptied', invalid, { once: true });
  }
  if (media.paused) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      media.play().then(() => 'ready', (e) => e?.name === 'NotAllowedError' ? 'blocked' : 'waiting'),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('waiting'), action === 'prepare' ? 1400 : 3500); }),
    ]).finally(() => clearTimeout(timer));
    if (action === 'play' && scope.coursePlayback?.pause !== pause) return 'changed';
    if (result !== 'ready') {
      pause();
      return result;
    }
  }
  if (!unchanged()) {
    detach();
    return 'changed';
  }
  if (action === 'prepare') {
    selected.preparing = true;
    media.pause();
    scope.courseLessonValid = unchanged;
    return media.paused ? 'ready' : 'waiting';
  }
  if (media.paused) {
    detach();
    return 'blocked';
  }
  media.addEventListener('ended', ended);
  if (segmentId) {
    media.addEventListener('error', invalid, { once: true });
    media.addEventListener('timeupdate', update);
    media.addEventListener('pause', update);
    checkSegment();
  }
  return 'playing';
}

const playerIssues: Record<string, string> = {
  missing: '课程页中未发现音视频播放器，请打开具体回放页并等待播放器出现。',
  biliMissing: '未找到 B 站正片播放器，请打开普通视频页并等待正片加载。',
  biliSwitch: 'B 站仍在切换分 P，请等目标分 P 加载完成后重试。',
  frame: '主页面没有可用音源，嵌入的跨站播放器无法读取。请在受支持的回放页打开课程。',
  hidden: '只找到隐藏的播放器或预览，请打开课程正片。',
  multiple: '有多个可播放的音源，无法确定课程播放器。请只播放所选课程再重试。',
  loading: '已找到播放器，但音源还未加载。请先在课程页点播放，确认有声后重试。',
  error: '播放器报告音视频加载失败，请刷新回放页并检查网络。',
  silent: '播放器的媒体流中没有可用音轨，请检查课程音频。',
  muted: '播放器处于静音状态，请打开课程声音后重试。',
  advert: '播放器正在显示广告，请等课程正片开始后重试。',
  blocked: '浏览器阻止了自动播放。请在网页点一次播放，再点「播放并录音」。',
  waiting: '播放器未能开始播放，请先在课程页点播放后重试。',
  changed: '课程播放器或音源已变化，请重新选择课程。',
};

function scriptFailure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (/permission|cannot access|not allowed|权限|无权/i.test(detail)) {
    return '浏览器不允许扩展读取课程页面，请检查扩展的网站访问权限并刷新回放页。';
  }
  if (/frame|document|navigation|removed/i.test(detail)) return '课程页面加载时已切换，请等页面稳定后重试。';
  return '未能在课程页面运行播放器检查，请刷新页面并重新加载扩展。';
}

async function runPlayer(tabId: number, doc: string, action: PlayerAction, segmentId = ''): Promise<string> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [doc] }, func: player, args: [action, segmentId, RECORDING_SEGMENT_MS], injectImmediately: true,
  }).catch((error) => { throw new Error(scriptFailure(error)); });
  if (result?.documentId !== doc || !result.result) throw new Error(scriptFailure(''));
  return result.result;
}

// Chrome may silence local playback as a side effect of this very capture.
// An explicit user/extension mute must still be fixed before recording.
export function checkTabAudio(tab: Pick<chrome.tabs.Tab, 'mutedInfo'>, capturing = false): void {
  const info = tab.mutedInfo;
  if (!info?.muted || (capturing && info.reason === 'capture')) return;
  throw new Error(info.reason === 'capture' ? '标签页正在被其他任务采集，请先停止原任务。'
    : '标签页已静音，请取消静音后重试。');
}

// The video can appear before its heading. Check the exact lesson before
// pausing or seeking, so a mismatched course is left untouched.
async function waitForHeading(tabId: number, doc: string, course: Course, signal: AbortSignal): Promise<void> {
  const until = Date.now() + 4000;
  do {
    signal.throwIfAborted();
    const tab = await chrome.tabs.get(tabId);
    if (tab.pendingUrl || !sameLesson(tab.url, course.url)) throw new Error('已离开课程页面。');
    const [heading] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [doc] }, injectImmediately: true,
      func: () => document.querySelector('.header-info .course_name')?.getAttribute('title') || document.title,
    }).catch((error) => { throw new Error(scriptFailure(error)); });
    if (matchesHeading(course, heading?.result ?? '')) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < until);
  throw new Error(`回放标题与「${course.title}」不符，未开始录音。`);
}

export async function prepareLesson(tabId: number, original: string | undefined, course: Course, signal: AbortSignal,
  capturing = false): Promise<string> {
  const tab = await chrome.tabs.get(tabId);
  signal.throwIfAborted();
  const alreadyOpening = course.card?.tabId === tabId && sameLesson(tab.pendingUrl ?? tab.url, course.url);
  if (!tab.active || (!alreadyOpening && (tab.url !== original || tab.pendingUrl))) throw new Error('当前页面已改变，请重新选择课程。');
  const bili = parseCourse(course.url)?.url.startsWith('https://www.bilibili.com/video/');
  if (!alreadyOpening && !sameLesson(tab.url, course.url)) await chrome.tabs.update(tabId, { url: course.url });
  const until = Date.now() + 22000;
  let matched = false;
  let issue = playerIssues.missing;
  while (Date.now() < until) {
    signal.throwIfAborted();
    const current = await chrome.tabs.get(tabId);
    if (sameLesson(current.url, course.url) && !current.pendingUrl) {
      matched = true;
      checkTabAudio(current, capturing);
      let frame: chrome.scripting.InjectionResult<string> | undefined;
      try {
        [frame] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] }, func: locatePlayers, args: [true, '', bili ? course.url : ''], injectImmediately: true,
        });
        issue = playerIssues[frame?.result ?? ''] ?? scriptFailure('');
      } catch (error) {
        issue = scriptFailure(error);
        if (current.status === 'complete' && /访问权限/.test(issue)) throw new Error(issue);
      }
      signal.throwIfAborted();
      if (bili && frame?.result === 'changed') throw new Error('B 站视频或分 P 已变化，请重新选择目标分 P。');
      if (frame?.result === 'ready' && frame.documentId) {
        const doc = frame.documentId;
        if (course.card) await waitForHeading(tabId, doc, course, signal);
        signal.throwIfAborted();
        const status = await runPlayer(tabId, doc, 'prepare');
        signal.throwIfAborted();
        if (status === 'ready') {
          prepared.set(signal, { tabId, url: course.url, doc });
          return doc;
        }
        issue = playerIssues[status] ?? playerIssues.changed;
        if (status === 'blocked') throw new Error(issue);
      }
    } else if (matched || (current.status === 'complete' && !current.pendingUrl)) {
      if (bili) throw new Error('B 站视频地址或分 P 已变化。请打开目标分 P，用跳转后的最终地址重试。');
      throw new Error('页面已跳转。请完成学校登录，打开具体回放页后重试。');
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  throw new Error(matched ? issue : '课程页面加载超时，请检查网络及登录状态。');
}

function videoTime(url: string): number | undefined {
  const link = new URL(parseCourse(url)?.url ?? url);
  const time = link.searchParams.get('t');
  if (!time) return;
  if (link.hostname === 'www.bilibili.com') return /^\d{1,8}$/.test(time) ? Number(time) : undefined;
  if (link.hostname !== 'www.youtube.com') return;
  if (/^\d+$/.test(time)) return Number(time);
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(time);
  if (parts) return Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
}

export async function seekPrepared(tabId: number, url: string, signal: AbortSignal, restart = false,
  resume?: PlayerPosition): Promise<void> {
  signal.throwIfAborted();
  const key = progressUrl(url);
  const explicit = resume !== undefined;
  const mismatch = '续录位置或回放时长不匹配，未开始录音。请重新核对课程进度。';
  if (explicit && (!key || !Number.isFinite(resume.seconds) || !Number.isFinite(resume.duration)
    || resume.seconds < 0 || resume.seconds >= resume.duration)) throw new Error(mismatch);
  if (!key) return;
  const requested = explicit ? resume.seconds : restart ? 0 : videoTime(url);
  const saved = resume ?? (requested === undefined ? (await readProgress()).find((entry) => entry.url === key) : undefined);
  const seconds = requested ?? saved?.seconds;
  signal.throwIfAborted();
  if (seconds === undefined) return;
  const target = prepared.get(signal);
  const tab = await chrome.tabs.get(tabId);
  if (!target || target.tabId !== tabId || progressUrl(target.url) !== key || !tab.active || tab.pendingUrl
    || progressUrl(tab.url ?? '') !== key) throw new Error('课程页面已变化，未恢复进度。');
  signal.throwIfAborted();
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [target.doc] },
    args: [seconds, saved?.duration ?? null, explicit],
    func: async (position: number, previousDuration: number | null, strict: boolean) => {
      const scope = window as PlaybackWindow;
      const selected = scope.courseAudioPlayers?.selected;
      if (!selected?.valid() || !selected.media.paused || !scope.courseLessonValid?.()) return false;
      const media = selected.media;
      // Never apply a stale timestamp to a replaced video or a live stream.
      const replay = () => Number.isFinite(media.duration) && !document.querySelector('.html5-video-player.ytp-live');
      const matchesResume = () => !!scope.courseLessonValid?.() && replay() && previousDuration !== null
        && Math.abs(media.duration - previousDuration) <= 1 && position < media.duration;
      if (strict && !matchesResume()) return false;
      if (!strict && !replay()) return true;
      if (!strict && previousDuration !== null && (selected.restart
        || Math.abs(media.duration - previousDuration) > Math.max(1, media.duration * 0.01))) return true;
      if (position >= media.duration) return !strict && previousDuration !== null;
      if (!media.seeking && (position === 0 ? media.currentTime === 0 : Math.abs(media.currentTime - position) < 0.25)) return true;
      return new Promise<boolean>((resolve) => {
        const end = (ok: boolean) => {
          clearTimeout(timer);
          media.removeEventListener('seeked', done);
          media.removeEventListener('error', failed);
          resolve(ok);
        };
        const done = () => end(selected.valid() && media.paused && !media.seeking && (!strict || matchesResume())
          && !media.error && Math.abs(media.currentTime - position) < 1);
        const failed = () => end(false);
        const timer = setTimeout(failed, 5000);
        media.addEventListener('seeked', done);
        media.addEventListener('error', failed);
        try { media.currentTime = position; } catch { failed(); }
      });
    },
  }).catch((error) => { throw new Error(scriptFailure(error)); });
  signal.throwIfAborted();
  if (!result?.result) throw new Error(explicit ? mismatch : '未能定位到指定播放位置，请检查播放器后重试。');
}

export async function playerPosition(tabId: number, doc: string): Promise<PlayerPosition> {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [doc] }, injectImmediately: true,
    func: () => {
      const scope = window as PlaybackWindow;
      const media = scope.courseAudioPlayers?.selected?.media;
      if (!media || !scope.courseLessonValid?.() || media.seeking
        || document.querySelector('.html5-video-player.ytp-live')) return null;
      return { seconds: media.currentTime, duration: media.duration };
    },
  }).catch((error) => { throw new Error(scriptFailure(error)); });
  if (frame?.documentId !== doc || !frame.result) throw new Error(playerIssues.changed);
  const { seconds, duration } = frame.result;
  if (!Number.isFinite(seconds) || !Number.isFinite(duration) || seconds < 0 || duration <= 0 || seconds > duration) {
    throw new Error('无法确定课程播放位置或总时长，请确认回放已加载。');
  }
  return { seconds, duration };
}

export async function verifyPlayer(tabId: number, documentId: string): Promise<void> {
  const status = await runPlayer(tabId, documentId, 'verify');
  if (status !== 'ready') throw new Error(playerIssues[status] ?? playerIssues.changed);
}

export async function playLesson(tabId: number, documentId: string, segmentId?: string): Promise<void> {
  const status = await runPlayer(tabId, documentId, 'play', segmentId);
  if (status !== 'playing') throw new Error(playerIssues[status] ?? playerIssues.changed);
}

export async function pausePrepared(tabId: number, documentId: string): Promise<void> {
  if (!Number.isInteger(tabId) || tabId < 0 || !documentId) return;
  // Closing or navigating the tab can invalidate the document. Never fall
  // back to the tab's current page or search for a different player.
  await runPlayer(tabId, documentId, 'pause').catch(() => undefined);
}
