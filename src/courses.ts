export interface Course {
  title: string;
  url: string;
  // Short-lived reference to a currently rendered Tongji card. Never persisted.
  card?: { tabId: number; doc: string; key: string; kind: 'recent' | 'week' | 'catalogue'; name: string; day?: string; resolved?: string };
}

const tongji = 'https://look.tongji.edu.cn';
const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const bilibiliHosts = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const accountRoute = /login|logout|oauth|[\/#!?&;=](?:sign[-_]?(?:in|out)|register|cas|sso|auth|token|ticket)(?:$|[.\/?&#;=_-])/i;
const actionRoute = /(?:^|[\/#!?&;=])(?:redirect|admin|api\b|delete|remove|download|export)/i;
const secretField = /[?&#;](?:[\w-]*(?:token|ticket|session(?:[_-]?id)?|password|secret|signature)|auth(?:orization|code)?|pwd|jwt|code|cookie|(?:api[_-]?)?key|sign)=/i;
const redirectField = /[?&#;](?:redirect[\w-]*|return[_-]?url|callback|service|next|url)=/i;

function cleanTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().slice(0, 160);
}

function youtubeCourse(page: URL, title: string): Course | null {
  let id: string | null | undefined;
  if (page.hostname === 'youtu.be') {
    id = /^\/([^/]+)\/?$/.exec(page.pathname)?.[1];
  } else if (youtubeHosts.has(page.hostname)) {
    id = /^\/watch\/?$/.test(page.pathname)
      ? page.searchParams.get('v')
      : /^\/shorts\/([^/]+)\/?$/.exec(page.pathname)?.[1];
  }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;

  const video = new URL(`https://www.youtube.com/watch?v=${id}`);
  const time = page.searchParams.get('t') ?? page.searchParams.get('start')
    ?? new URLSearchParams(page.hash.slice(1)).get('t');
  if (time && /^(?:\d{1,8}|(?:\d{1,4}h)?(?:\d{1,6}m)?(?:\d{1,8}s)?)$/.test(time)) {
    video.searchParams.set('t', time);
  }
  return { url: video.href, title: title || `YouTube · ${id}` };
}

function bilibiliCourse(page: URL, title: string): Course | null {
  // Bilibili may prepend a language segment even when opened from its home page.
  // Strip only a known locale. BV identifiers and the video route are case-sensitive.
  const path = page.pathname.replace(/^\/(?:zh-(?:Hans|Hant|CN|TW|HK)|en(?:-US)?)\//i, '/');
  const id = /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d*)\/?$/.exec(path)?.[1];
  if (!id || (id.startsWith('av') && !Number.isSafeInteger(Number(id.slice(2))))) return null;
  const params = page.searchParams;
  // The path and p must unambiguously identify a part without following a
  // redirect or resolving an alternate video/stream identifier online.
  for (const key of ['p', 't', 'bvid', 'aid']) {
    if (params.getAll(key).length > 1) return null;
  }
  if ((params.has('bvid') && (!id.startsWith('BV') || params.get('bvid') !== id))
    || (params.has('aid') && 'av' + params.get('aid') !== id)
    || params.has('cid') || params.has('ep_id')
    || /[?#&](?:p|t|bvid|aid|cid|ep_id)=/i.test(decodeURIComponent(page.hash))) return null;
  const part = params.get('p') ?? '1';
  if (!/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(Number(part))) return null;

  const video = new URL(`https://www.bilibili.com/video/${id}/`);
  if (part !== '1') video.searchParams.set('p', part);
  const time = params.get('t');
  if (time && /^\d{1,8}$/.test(time)) video.searchParams.set('t', String(Number(time)));
  const label = `B 站 · ${id}` + (part === '1' ? '' : ` · P${part}`);
  return { url: video.href, title: title || label };
}

// Keep the site's own routing parameters, including query strings inside a hash route.
function stripTracking(route: string): string {
  const mark = route.indexOf('?');
  if (mark < 0) return route;
  const parts = route.slice(mark + 1).split('&').filter((part) =>
    part && !/^(?:utm_\w+|gclid|fbclid|spm)=/i.test(part));
  return route.slice(0, mark) + (parts.length ? `?${parts.join('&')}` : '');
}

export function parseCourse(url: string, title = ''): Course | null {
  if (typeof url !== 'string' || url.length > 4096 || !/^https:\/\//i.test(url.trim())
    || /[\\\x00-\x1f\x7f]/.test(url)) return null;
  try {
    const page = new URL(url);
    if (page.username || page.password || page.port) return null;
    const label = typeof title === 'string' ? cleanTitle(title) : '';
    if (bilibiliHosts.has(page.hostname)) return bilibiliCourse(page, label);
    if (page.origin !== tongji) return youtubeCourse(page, label);

    const route = decodeURIComponent(page.pathname + page.search + page.hash);
    // Don't persist sign-in callbacks, nested URLs, session data or action links.
    if (/[\\\x00-\x1f\x7f]|%[\da-f]{2}|\/\/|(?:javascript|data|file|https?):/i.test(route)
      || accountRoute.test(route) || actionRoute.test(route) || secretField.test(route) || redirectField.test(route)
      || /\.(?:mp4|m3u8|flv|mp3|pdf|zip|exe)(?:$|[?#])/i.test(route)) return null;
    page.search = stripTracking(page.search);
    page.hash = stripTracking(page.hash);
    return { title: label || '同济课程', url: page.href };
  } catch {
    return null;
  }
}

// Injected by chrome.scripting.executeScript. Keep this function self-contained.
export function scanTongji(): Course[] {
  const origin = 'https://look.tongji.edu.cn';
  const blocked = /login|logout|\bsign[-_]?(?:in|out)|oauth|\/cas\b|\/sso\b|token|ticket|password|session|redirect|download|delete|remove|[?&#](?:code|auth|pwd|url|sign|key|secret)=/i;
  if (location.origin !== origin || blocked.test(location.href)) return [];

  const courses = new Map<string, Course>();
  // SPAs may render lesson tiles without href. An open player can still be
  // offered directly, even when its parent catalogue is not link-based.
  const headings = [...document.querySelectorAll<HTMLElement>('.header-info .course_name')].filter((node) =>
    !node.closest('[hidden], [aria-hidden="true"], [inert]')
      && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const heading = headings.length === 1 && (headings[0].getAttribute('title') || headings[0].textContent);
  if (document.querySelector('video, audio') || (heading && location.pathname === '/livingroom')) {
    const title = heading
      || document.querySelector('main h1, [class*="course-title"], [class*="lesson-title"], h1:not(#seoHeader)')?.textContent
      || document.title || '当前回放';
    courses.set(location.href, { url: location.href, title: title.trim().slice(0, 160) });
  }
  const nodes = document.querySelectorAll<HTMLElement>('a[href], [data-href], [data-url], [data-link], [routerlink]');
  for (const node of nodes) {
    if (node.closest('nav, header, footer, [role="navigation"], [hidden], [aria-hidden="true"], [inert], [download]')
      || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const title = (node.getAttribute('data-title') || node.getAttribute('title')
      || node.getAttribute('aria-label') || node.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!title || /登录|退出|注销|个人中心|密码|删除|下载|^(?:首页|主页|我的课程|课程列表|全部课程|课程中心|更多|返回|上一页|下一页)$/.test(title)) continue;

    for (const key of ['data-href', 'data-url', 'data-link', 'routerlink', 'href']) {
      const raw = node.getAttribute(key)?.trim();
      if (!raw || raw.length > 4096 || /^#(?![!/]\S)/.test(raw)) continue;
      try {
        const page = new URL(raw, document.baseURI);
        if (page.origin !== origin || page.username || page.password || page.href === location.href) continue;
        const route = decodeURIComponent(page.pathname + page.search + page.hash);
        if (blocked.test(route) || /\/\/|\.m3u8\b|\.mp4\b/i.test(route)) continue;
        if (!/course|lesson|lecture|class|replay|play|record|video|watch|vod|live|livingroom/i.test(route)
          && !/课程|课堂|回放|回看|录播|播放|第.{1,8}[讲节课]/.test(title)) continue;
        if (!courses.has(page.href)) courses.set(page.href, { title, url: page.href });
        break;
      } catch {
        // A malformed link should not hide the rest of the course list.
      }
    }
    if (courses.size >= 200) break;
  }
  return [...courses.values()];
}

// Injected into the active video page. Do not click anything or extract
// media URLs. A Bilibili collection may contain unrelated videos.
export function scanBiliParts(expected: string): Course[] {
  if (location.href !== expected) return [];
  // This function is serialized into a separate JS world. The page and the
  // links in the part list need not use the same locale prefix.
  const videoId = (path: string) => /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d*)\/?$/.exec(
    path.replace(/^\/(?:zh-(?:Hans|Hant|CN|TW|HK)|en(?:-US)?)\//i, '/'))?.[1];
  const id = videoId(location.pathname);
  if (!id) return [];
  const parts: Course[] = [];
  // Modern multi-part videos use divs, not anchors. Their data-key is
  // a content ID, not a part number. Require a full, consistent list.
  const lists = document.querySelectorAll<HTMLElement>('.video-pod .video-pod__list.multip');
  if (lists.length === 1) {
    const list = lists[0];
    const counter = list.closest('.video-pod')?.querySelector('.video-pod__header .amt')?.textContent ?? '';
    const match = /(\d+)\s*\/\s*(\d+)/.exec(counter);
    const current = Number(new URL(expected).searchParams.get('p') ?? 1);
    const rows = [...list.querySelectorAll<HTMLElement>('.video-pod__item')];
    if (!match || Number(match[1]) !== current || Number(match[2]) !== rows.length
      || rows.length < 2 || rows.length > 300 || !list.checkVisibility({ checkVisibilityCSS: true })
      || new Set(rows.map(row => row.dataset.key)).size !== rows.length) return [];
    for (const [i, row] of rows.entries()) {
      const title = (row.querySelector('.title-txt')?.textContent || row.querySelector('.title')?.getAttribute('title') || '')
        .replace(/\s+/g, ' ').trim().slice(0, 160);
      if (!title || !/^\d+$/.test(row.dataset.key ?? '') || row.classList.contains('active') !== (i + 1 === current)
        || row.closest('[hidden],[inert],[aria-hidden="true"]')) return [];
      const url = new URL('/video/' + id + '/', location.origin);
      if (i) url.searchParams.set('p', String(i + 1));
      parts.push({ title, url: url.href });
    }
    return parts;
  }
  if (lists.length) return [];
  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    '#multi_page a[href], .video-pod a[href], .video-pod__list a[href], .multi-page a[href]')) {
    if (parts.length >= 300) break;
    if (!link.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      || link.closest('[hidden],[inert],[aria-hidden="true"],[download]')) continue;
    let page: URL;
    try { page = new URL(link.href); } catch { continue; }
    if (page.origin !== location.origin || page.username || page.password
      || videoId(page.pathname) !== id
      || page.searchParams.has('t') || page.searchParams.getAll('p').length > 1) continue;
    const title = (link.querySelector('.part, .title, .title-txt')?.textContent || link.title || link.innerText || '')
      .replace(/\s+/g, ' ').trim().slice(0, 160);
    if (title) parts.push({ url: page.href, title });
  }
  return parts;
}
