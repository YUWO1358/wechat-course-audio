export interface Course {
  title: string;
  url: string;
  // Short-lived reference to a currently rendered Tongji card. Never persisted.
  card?: { tabId: number; doc: string; key: string; kind: 'recent' | 'week' | 'catalogue'; name: string };
}

const tongji = 'https://look.tongji.edu.cn';
const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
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
  if (document.querySelector('video, audio')) {
    const title = document.querySelector('.header-info .course_name')?.getAttribute('title')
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
