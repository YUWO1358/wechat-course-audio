import { parseCourse } from './courses.js';
import type { Course } from './courses.js';
import { tongjiCards } from './tongji.js';

// Card buttons do not expose links. Resolve them on the exact document from
// which they were scanned, then validate the resulting public replay address.
export async function resolveCard(course: Course, signal: AbortSignal): Promise<string> {
  const card = course.card!;
  const changed = '课表已变化，请刷新课程后重试。';
  const source = await chrome.tabs.get(card.tabId);
  if (source.pendingUrl || parseCourse(source.url ?? '')?.url !== course.url) throw new Error(changed);
  signal.throwIfAborted();
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: card.tabId, documentIds: [card.doc] }, world: 'MAIN',
    func: tongjiCards, args: [card.key, true],
  }).catch(() => []);
  const selected = frame?.result?.[0];
  if (frame && (!selected || selected.key !== card.key || selected.title !== course.title)) throw new Error(changed);
  for (let i = 0; i < 25; i++) {
    signal.throwIfAborted();
    const tab = await chrome.tabs.get(card.tabId);
    const next = parseCourse(selected?.resolved ?? tab.pendingUrl ?? tab.url ?? '');
    if (next && next.url !== course.url) {
      const page = new URL(next.url);
      if (page.origin === 'https://look.tongji.edu.cn' && page.pathname === '/livingroom'
        && ['course_id', 'sub_id', 'tenant_code'].every((k) =>
          page.searchParams.getAll(k).length === 1 && /^\d+$/.test(page.searchParams.get(k)!))) return next.url;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('学校未返回课次地址。如已弹出回放页，请在该页点「播放并录音」。');
}

export function sameLesson(actual: string | undefined, wanted: string): boolean {
  const parsed = parseCourse(actual ?? '');
  if (!parsed) return false;
  if (parsed.url === wanted) return true;
  const video = new URL(parsed.url);
  const course = new URL(wanted);
  if (video.origin === 'https://look.tongji.edu.cn' && video.pathname === '/livingroom') {
    video.searchParams.sort();
    course.searchParams.sort();
    return video.href === course.href;
  }
  return video.hostname === 'www.youtube.com' && course.hostname === video.hostname
    && video.searchParams.get('v') === course.searchParams.get('v');
}

// This runs in the extension's isolated world in the chosen page. Do not use
// page globals, player-specific private APIs or simulated clicks on arbitrary links.
async function player(action: 'prepare' | 'play'): Promise<string> {
  const selected = 'data-wechat-course-selected';
  const main = document.querySelector<HTMLMediaElement>('video#cmc_player_video');
  const players = main ? [main] : [...document.querySelectorAll<HTMLMediaElement>('video, audio')];
  const media = action === 'play' ? players.find((m) => m.hasAttribute(selected)) :
    players.filter((m) => !m.error && !m.ended && m.readyState >= 1 && (m.currentSrc || m.srcObject))
      .sort((a, b) => {
        const rank = (m: HTMLMediaElement) => Number(!m.paused) * 8 + Number(!m.muted) * 4
          + Number(m.getBoundingClientRect().width >= 200) * 2 + Number(m.tagName === 'VIDEO');
        return rank(b) - rank(a);
      })[0];
  if (!media || document.querySelector('.html5-video-player.ad-showing')) return 'waiting';
  if (action === 'prepare') {
    if (media.muted || media.volume === 0) return 'muted';
    if (media.paused) {
      const canPlay = await Promise.race([
        media.play().then(() => 'ready', (e) => e?.name === 'NotAllowedError' ? 'blocked' : 'waiting'),
        new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 1400)),
      ]);
      if (canPlay !== 'ready') return canPlay;
    }
    media.pause();
    for (const other of players) other.removeAttribute(selected);
    media.setAttribute(selected, '');
    return 'ready';
  }
  media.removeAttribute(selected);
  const started = await Promise.race([
    media.play().then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3500)),
  ]);
  if (!started || media.paused || media.muted || !media.volume) return 'blocked';
  media.addEventListener('ended', () => {
    void chrome.runtime.sendMessage({ target: 'background', type: 'lessonEnded' }).catch(() => undefined);
  }, { once: true });
  return 'playing';
}

export async function prepareLesson(tabId: number, original: string | undefined, course: Course, signal: AbortSignal): Promise<string> {
  const tab = await chrome.tabs.get(tabId);
  signal.throwIfAborted();
  const alreadyOpening = course.card?.tabId === tabId && sameLesson(tab.pendingUrl ?? tab.url, course.url);
  if (!tab.active || (!alreadyOpening && (tab.url !== original || tab.pendingUrl))) throw new Error('当前页面已改变，请重新选择课程。');
  if (!alreadyOpening && parseCourse(tab.url ?? '')?.url !== course.url) await chrome.tabs.update(tabId, { url: course.url });
  const until = Date.now() + 22000;
  let matched = false;
  let issue = '未找到可播放的音视频。若这是课程目录，请打开具体课次后收藏该页。';
  while (Date.now() < until) {
    signal.throwIfAborted();
    const current = await chrome.tabs.get(tabId);
    if (sameLesson(current.url, course.url) && !current.pendingUrl) {
      matched = true;
      if (current.mutedInfo?.muted) throw new Error('标签页已静音，请取消静音后重试。');
      // A frame can vanish during a redirect or a delayed SPA render.
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true }, func: player, args: ['prepare'],
      }).catch(() => []);
      const ready = results.find((frame) => frame.result === 'ready');
      if (ready?.documentId) {
        if (course.card) {
          const [heading] = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => document.querySelector('.header-info .course_name')?.getAttribute('title') || document.title,
          });
          const normalize = (s: string) => s.replace(/\s/g, '');
          const label = normalize(heading?.result ?? '');
          if (course.card.kind === 'week' ? !label.startsWith(normalize(course.card.name)) : label !== normalize(course.title)) {
            throw new Error('回放标题与所选课次不符，未开始录音。');
          }
        }
        return ready.documentId;
      }
      if (results.some((f) => f.result === 'blocked')) {
        throw new Error('浏览器阻止了自动播放。请在网页点一次播放，再点「播放并录音」。');
      }
      if (results.some((f) => f.result === 'muted')) {
        issue = '播放器处于静音状态，请打开课程声音后重试。';
      }
    } else if (matched || (current.status === 'complete' && !current.pendingUrl)) {
      throw new Error('页面已跳转。请完成学校登录，打开具体回放页后重试。');
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  throw new Error(matched ? issue : '课程页面加载超时，请检查网络及登录状态。');
}

export async function verifyPlayer(tabId: number, documentId: string): Promise<void> {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func: () => {
      const media = document.querySelector<HTMLMediaElement>('video[data-wechat-course-selected],audio[data-wechat-course-selected]');
      return media && media.paused && !media.error && !media.muted && media.volume > 0
        && !document.querySelector('.html5-video-player.ad-showing');
    },
  }).catch(() => []);
  if (!frames[0]?.result) throw new Error('课程播放器已变化，请重新选择课程。');
}

export async function playLesson(tabId: number, documentId: string): Promise<void> {
  const result = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, func: player, args: ['play'],
  });
  if (result[0]?.result !== 'playing') throw new Error('播放器未能恢复，请检查网页。');
}
