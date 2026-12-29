import { parseCourse, scanBiliParts, scanTongji } from './lib/courses.js';
import { progressUrl } from './lib/progress.js';
import { biliPart, biliTitle, courseName } from './lib/series.js';
import { tongjiCards } from './lib/tongji.js';
import { directory, resolveDirectory, showCard } from './directory.js';
import { locatePlayers } from './lib/tracking.js';

const tongji = 'https://look.tongji.edu.cn/';

// Functions passed to run execute in the course document's isolated world.
// Only return canonical replay identities and titles to the course library.
function pageInfo() {
  const heading = document.querySelector('h1.video-title, ytd-watch-metadata h1, ytd-watch-flexy #title h1');
  const collection = document.querySelectorAll('.video-pod .video-pod__list:not(.multip) .video-pod__item').length > 1;
  return { href: location.href, title: (heading?.textContent || document.title).trim().slice(0, 160), collection };
}

// The site can replace a localized URL or remove tracking fields without
// replacing the video. Only an unchanged, verified video AND part may survive.
export function sameBiliPart(before, after) {
  if (!before || !after) return false;
  const key = progressUrl(before);
  return !!key && !!biliPart(key) && key === progressUrl(after);
}

const privateLabel = /:\/\/|学号|账号|个人中心|手机号|邮箱|密码|@|(?:token|ticket|session|cookie|secret|password)=/i;

// In the currently visible Bilibili collection, data-key is a BV code on
// single-video rows. In a multi-part list it is a numeric content ID instead.
// Do not infer a BV from a title, a position, a content ID or recommendations.
function collectionInfo(expected, currentId) {
  if (location.href !== expected) return null;
  const shown = node => node && !node.closest('[hidden],[inert],[aria-hidden="true"],.recommend-list,.recommend-video')
    && node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
  const lists = [...document.querySelectorAll('.video-pod .video-pod__list.section:not(.multip)')].filter(shown);
  if (lists.length !== 1) return null;
  const list = lists[0];
  const header = list.closest('.video-pod')?.querySelector('.video-pod__header');
  const counter = header?.querySelector('.amt')?.textContent?.normalize('NFKC').replace(/\s/g, '') ?? '';
  const position = /^([1-9]\d*)\/([1-9]\d*)$/.exec(counter.replace(/^\((.*)\)$/, '$1'));
  const rows = [...list.querySelectorAll('.video-pod__item')];
  if (!position || rows.length < 2 || rows.length > 300 || Number(position[2]) !== rows.length
    || rows[Number(position[1]) - 1]?.dataset.key !== currentId) return null;
  const label = header.querySelector('.title')?.cloneNode(true);
  if (!label) return null;
  label.querySelectorAll('.amt,button').forEach(el => el.remove());
  const name = (label.getAttribute('title') || label.textContent || '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 110) return null;
  const seen = new Set();
  const videos = [];
  for (const row of rows) {
    const id = row.dataset.key;
    const titleNode = row.querySelector('.single-p .title-txt');
    const title = titleNode?.textContent.replace(/\s+/g, ' ').trim();
    if (!shown(row) || !shown(titleNode) || !title || title.length > 160 || !/^BV[A-Za-z0-9]{10}$/.test(id || '')
      || seen.has(id) || row.closest('.multip,a[href]') || row.querySelector('a[href]')) return null;
    seen.add(id);
    videos.push({ url: 'https://www.bilibili.com/video/' + id + '/', title });
  }
  return { name, videos };
}

function lesson(url, title) {
  const key = progressUrl(url);
  if (!key) return null;
  let name = title?.replace(/\s*-\s*YouTube$/i, '').trim();
  if (key.startsWith(tongji) && name) {
    // Keep the course name and period; cards can append staff or room details.
    name = name.replace(/(\d{4}-\d{2}-\d{2}\s*第\s*(?:\d+(?:\s*[-–—至]\s*\d+)?\s*节|(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)).*$/u, '$1');
    if (/\d{8,}/.test(name)) name = '';
  }
  return parseCourse(key, privateLabel.test(name) ? '' : name);
}

function cardSource(href) {
  const page = parseCourse(href);
  if (!page?.url.startsWith(tongji)) return null;
  return new URL(page.url).pathname === '/' ? tongji : progressUrl(href);
}

// Resolve only on an explicit click. The source and the visible card must
// still match; never synthesize a sub_id from a date or another course.
export async function resolveCard(run, key) {
  const href = await run(() => location.href);
  const source = cardSource(href);
  const changed = '课程卡片已变化，请重新识别。';
  if (!source || typeof key !== 'string' || key.length > 1024 || !key.startsWith(source + '\n')) {
    throw new Error(changed);
  }
  const pick = key.slice(source.length + 1);
  if (!(await run(tongjiCards)).some(card => card.key === pick) && !await showCard(run, href, pick))
    throw new Error(changed);
  const found = await run(tongjiCards, pick);
  if (found?.length !== 1 || found[0].key !== pick) throw new Error(changed);
}

// From the school homepage expand only verified personal cards. Never visit
// arbitrary anchors or recommendations to discover other people's classes.
async function expandHome(rows, cards, options) {
  const groups = new Map();
  for (const card of cards) {
    if (card.kind !== 'recent' && card.kind !== 'week') continue;
    const items = [...rows.values()].filter(row => row.title === card.title);
    if (items.length !== 1) continue;
    const entry = items[0];
    const params = new URL(entry.url).searchParams;
    const key = params.get('tenant_code') + '/' + params.get('course_id');
    if (!groups.has(key)) groups.set(key, { entry, card });
  }
  let visited = 0, partial = 0;
  const end = Date.now() + 90000;
  for (const { entry, card } of groups.values()) {
    if (Date.now() >= end) break;
    options.signal?.throwIfAborted();
    const count = ++visited + ' / ' + groups.size;
    const status = msg => options.status?.('同济课程 ' + count + ' · ' + msg);
    status('正在读取「' + card.name + '」');
    try {
      await options.lookup(entry.url, async (read, pick) => {
        const result = await scan(read, {
          ...options, expand: false, deadline: Math.min(Date.now() + 24000, end), status,
          lookup: async (source, visit) => {
            if (source !== entry.url) throw new Error('目录已切换。');
            await visit(read, pick);
          }
        });
        if (result.current?.url !== entry.url || courseName(result.current).replace(/\s/g, '') !== card.name.replace(/\s/g, ''))
          throw new Error('首页和回放页的课名不一致。');
        for (const item of result.courses) rows.set(item.url, item);
        if (result.unresolved.length || /未读完|正在变化|无法核对/.test(result.hint)) partial++;
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      partial++;
    }
  }
  return groups.size - visited + partial;
}

export async function scan(run, options) {
  const page = await run(pageInfo);
  let current = lesson(page.href, page.title);
  const rows = new Map();
  const unresolved = [];
  let collection = null;
  let hint = '';
  if (parseCourse(page.href)?.url.startsWith(tongji)) {
    const { links, cards, blocked, warning } = options ? await directory(run, page.href, options)
      : { links: await run(scanTongji), cards: await run(tongjiCards) };
    const compact = text => text.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]/g, '');
    const entry = links.find(item => item.url === page.href);
    if (entry) current = lesson(entry.url, entry.title);
    const group = current && new URL(current.url).searchParams;
    const add = (url, title, dynamic = false) => {
      const item = lesson(url, title);
      if (!item?.url.startsWith(tongji) || /无回放|回放生成中|转码中|直播中/.test(title)) return;
      const params = new URL(item.url).searchParams;
      if (group && ['course_id', 'tenant_code'].some(key => group.get(key) !== params.get(key))) return;
      if (current && /^\d{4}-\d{2}-\d{2}\s*第/.test(item.title)) {
        item.title = courseName(current) + ' ' + item.title;
      }
      if (blocked?.has(compact(item.title))) return;
      if (dynamic && rows.has(item.url) && compact(rows.get(item.url).title) !== compact(item.title)) return;
      rows.set(item.url, item);
      return item;
    };
    for (const item of links) add(item.url, item.title);
    for (const card of cards) if (card.resolved) add(card.resolved, card.title);
    if (current) rows.set(current.url, current);
    const known = new Set([...rows.values()].map(item => compact(item.title)));
    const needed = [];
    const source = cardSource(page.href);
    const keys = new Map();
    for (const card of cards) keys.set(card.key, (keys.get(card.key) ?? 0) + 1);
    for (const card of cards) {
      if (!source || card.resolved || keys.get(card.key) !== 1 || privateLabel.test(card.title) || /\d{8,}/.test(card.title)
        || card.title.length > 160 || known.has(compact(card.title))) continue;
      if (group && options?.library && card.kind === 'catalogue') {
        const cached = options.library.filter(row => {
          if (!row.url.startsWith(tongji) || compact(row.title) !== compact(card.title)) return false;
          const p = new URL(row.url).searchParams;
          return ['course_id', 'tenant_code'].every(field => p.get(field) === group.get(field));
        });
        if (cached.length === 1 && add(cached[0].url, card.title, true)) {
          known.add(compact(card.title));
          continue;
        }
      }
      needed.push(card);
    }
    if (options) await resolveDirectory(source, needed, options, (url, card) => {
      if (add(url, card.title, true)) known.add(compact(card.title));
    });
    for (const card of needed) if (!known.has(compact(card.title)))
      unresolved.push({ title: card.title, key: source + '\n' + card.key });
    if (unresolved.length) hint = '还有 ' + unresolved.length + ' 个回放地址未确认，可在左侧单独打开。';
    else if (!rows.size) hint = '请登录同济，打开有回放的课程目录或具体课次后再识别。';
    if (warning) hint += warning;
    if (blocked?.size) hint += '已跳过 ' + blocked.size + ' 个暂无回放的课次。';
    if (source === tongji && options?.expand && options.lookup) {
      const missing = await expandHome(rows, cards, options);
      if (missing) hint += '有 ' + missing + ' 门课的目录未读完，可在对应回放页继续识别。';
    }
  } else if (current && biliPart(current.url)) {
    const video = biliPart(current.url);
    const parts = await run(scanBiliParts, page.href);
    rows.set(current.url, current);
    for (const part of parts) {
      const item = lesson(part.url, part.title);
      if (item && biliPart(item.url)?.id === video.id) rows.set(item.url, item);
    }
    if (rows.size > 1) {
      for (const item of rows.values()) item.title = biliTitle(item);
      current = rows.get(current.url);
    } else if (page.collection) {
      if (video.part === 1 && video.id.startsWith('BV')) {
        const found = await run(collectionInfo, page.href, video.id);
        if (found && !privateLabel.test(found.name) && found.videos.every(item => !privateLabel.test(item.title))) collection = found;
      }
      if (!collection) hint = '已加入当前视频。未能核对完整合集，请等列表加载后再识别，或分别打开视频。';
    }
  } else if (current) rows.set(current.url, current);
  else if (/^(?:(?:www|m)\.)?bilibili\.com$/.test(new URL(page.href).hostname)) {
    hint = /\/video\//.test(new URL(page.href).pathname)
      ? '无法确认这条 B 站链接的视频编号或分 P，请重新打开该视频，或粘贴完整的 BV 或 av 播放链接。'
      : '请先在 B 站打开具体视频，等标题出现后再点「识别课程」。';
  } else hint = '请打开同济课程、B 站普通视频或 YouTube 视频后再识别。';
  const finalUrl = await run(() => location.href);
  if (finalUrl !== page.href && !sameBiliPart(page.href, finalUrl)) throw new Error('课程页面已切换，请重新识别。');
  const courses = [...rows.values()];
  if (current && biliPart(current.url)) courses.sort((a, b) => biliPart(a.url).part - biliPart(b.url).part);
  return { current, courses, hint, unresolved, collection };
}

const problems = {
  missing: '还没找到课程播放器，请打开具体回放并等待加载。',
  biliMissing: '还没找到 B 站正片，请打开普通视频页并等待加载。',
  biliSwitch: 'B 站正在切换分 P，请等目标分 P 加载完成。',
  frame: '无法读取跨站嵌入的播放器，请直接打开课程回放。',
  hidden: '只找到隐藏的播放器或预览，请打开课程正片。',
  multiple: '页面有多个音源，请只播放所选课程。',
  loading: '课程音视频还在加载，请稍后重试。',
  error: '课程播放器加载失败，请刷新页面。',
  silent: '没有可用音轨，请检查课程音频。',
  muted: '网页播放器已静音，请先在网页中打开视频音量。',
  advert: '正在播放广告，请等正片开始。',
  blocked: '网页阻止了自动播放，请在网页里点一次播放后重试。',
  changed: '课程、分 P 或音源已变更，请重新选择课程。',
  live: '需要有明确时长的录播视频，无法使用直播。',
  seek: '无法定位到指定时间，请核对回放时长或从头播放。',
};

// The binding must survive between calls, but must never follow a replaced
// media element, a different SPA lesson, or another part of the same video.
async function operate(action, href, key, seconds) {
  const players = window.courseAudioPlayers;
  const selected = players?.selected;
  const media = selected?.media;
  let guard = players?.desktop;
  if (action === 'release') {
    if (guard?.key === key) guard.release();
    return true;
  }
  // The site may have replaced its player or advanced its SPA route between
  // the native ended event and the desktop queue's next poll.
  if ((action === 'status' || action === 'pause') && guard?.key === key && guard.final) return guard.final;
  const part = href && players?.biliKey?.(href);
  const samePage = url => location.href === url || (!!part && players.biliKey(url) === part && players.biliKey(location.href) === part);
  const same = () => samePage(href) && players?.selected === selected && selected.sameSource();
  if (!media || !same() || (action !== 'prepare' && (guard?.key !== key || guard.selected !== selected))) return 'changed';
  const position = () => ({
    seconds: media.currentTime, duration: media.duration, rate: media.playbackRate,
    paused: media.paused, ended: media.ended, url: key,
    manualPause: !!guard?.userPaused(),
  });
  const check = () => {
    if (!same()) return 'changed';
    if (media.error) return 'error';
    if (media.muted || !media.volume) return 'muted';
    const found = players.scan(media);
    if (found.status !== 'ready') return found.status;
    if (found.media !== media || !selected.valid()) return 'changed';
    if (!Number.isFinite(media.duration) || media.duration <= 0 || document.querySelector('.html5-video-player.ytp-live')) return 'live';
    if (!Number.isFinite(media.currentTime) || !(media.playbackRate > 0)) return 'loading';
  };
  const problem = check();
  if (problem) return problem;
  if (action === 'prepare') {
    guard?.release();
    // Capture before the site's target listeners, including for players in
    // same-origin frames and shadow trees. Never pause a replacement element.
    const root = media.getRootNode();
    const target = root === media.ownerDocument ? root.defaultView : root;
    const events = ['play', 'playing', 'timeupdate', 'pause', 'ended'];
    const loop = media.loop;
    let lastInput = -Infinity;
    const input = event => {
      if (event.isTrusted && !guard.hold && !media.paused) lastInput = performance.now();
    };
    const handle = event => {
      if (event.target !== media || !event.isTrusted || (event.type === 'timeupdate' && !media.ended)
        || players.desktop !== guard
        || players.selected !== selected || !selected.sameSource() || !media.isConnected) return;
      if (event.type === 'pause') guard.userPaused();
      if (event.type === 'play' || event.type === 'playing') {
        if (!guard.hold) guard.manualPause = false;
        if (guard.hold) {
          event.stopImmediatePropagation();
          if (!media.paused) {
            guard.interrupted = true;
            media.pause();
          }
        }
        return;
      }
      // Avoid a pause → site restarts → pause loop on blocked autoplay.
      if (event.type === 'pause' && guard.interrupted) {
        guard.interrupted = false;
        if (guard.hold) event.stopImmediatePropagation();
      }
      // Chromium can dispatch timeupdate and pause before ended. Only latch
      // an actual end of this recording, never a timeout, synthetic event or seek.
      if (!guard.hold && media.ended && !media.seeking && !media.error && Number.isFinite(media.duration)
        && media.duration > 0 && media.currentTime >= media.duration - 0.1 && samePage(guard.href)) {
        guard.final = position();
        guard.hold = true;
      }
      if (guard.final) event.stopImmediatePropagation();
    };
    guard = players.desktop = {
      selected, key, href, hold: true, final: null,
      userPaused() {
        // The paused flag changes synchronously. A poll or recovery can run
        // before the pause event, and the site's capture handler may eat it.
        if (!media.paused) return false;
        if (!guard.hold && performance.now() - lastInput < 2000) guard.manualPause = true;
        return !!guard.manualPause;
      },
      release() {
        for (const name of events) target.removeEventListener(name, handle, true);
        for (const name of ['pointerdown', 'keydown']) target.removeEventListener(name, input, true);
        if (loop && selected.sameSource()) media.loop = true;
        if (players.desktop === guard) delete players.desktop;
      },
    };
    if (loop) media.loop = false;
    for (const name of events) target.addEventListener(name, handle, true);
    for (const name of ['pointerdown', 'keydown']) target.addEventListener(name, input, true);
  }
  guard.href = href;
  if (action === 'recover') {
    if (!key.startsWith('https://look.tongji.edu.cn/livingroom?')) return 'changed';
    if (guard.final) return guard.final;
    if (media.ended || media.seeking || guard.userPaused() ||
      (seconds !== null && Math.abs(media.currentTime - seconds) > 0.5)) return position();
    guard.hold = true;
    if (!media.paused) media.pause();
    action = 'play';
  }
  if (action === 'prepare' || action === 'pause' || action === 'seek') {
    guard.hold = true;
    if (action === 'seek') guard.final = null;
    if (!media.paused) media.pause();
    if (!media.paused) return 'blocked';
    if (action === 'prepare' && seconds === null && media.ended) seconds = 0;
    if (seconds !== null) {
      if (seconds >= media.duration) return 'seek';
      const reached = () => !media.seeking && (seconds === 0 ? media.currentTime === 0 : Math.abs(media.currentTime - seconds) < 0.15);
      if (!reached()) {
        const ok = await new Promise(resolve => {
          const finish = () => {
            clearTimeout(timer);
            media.removeEventListener('seeked', finish);
            media.removeEventListener('error', finish);
            resolve(media.paused && reached());
          };
          const timer = setTimeout(finish, 5000);
          media.addEventListener('seeked', finish);
          media.addEventListener('error', finish);
          // Re-issuing the same pending seek can discard a long buffer fill.
          try {
            if (!media.seeking || Math.abs(media.currentTime - seconds) >= .15) media.currentTime = seconds;
          } catch { finish(); }
        });
        // A cold Tongji player may still be buffering a distant seek after
        // five seconds. Let the queue retry within its preparation deadline.
        if (!ok) return media.seeking && !media.error && action === 'prepare' ? 'loading' : 'seek';
      }
    }
    if (media.seeking) return 'loading';
  } else if (action === 'play') {
    if (guard.final) return guard.final;
    guard.hold = false;
    let timer;
    try {
      const started = await Promise.race([
        media.play().then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000); }),
      ]);
      if (guard.final) return guard.final;
      if (!started || media.paused) {
        guard.hold = true;
        if (same()) media.pause();
        return 'loading';
      }
    } catch (error) {
      guard.hold = true;
      return error.name === 'NotAllowedError' ? 'blocked' : 'loading';
    } finally { clearTimeout(timer); }
  }
  if (action !== 'status') {
    const invalid = check();
    if (invalid) {
      guard.hold = true;
      if (action === 'play' && same()) media.pause();
      return invalid;
    }
  }
  return position();
}

export async function control(run, action, options = {}) {
  const key = progressUrl(options.url);
  if (!key || !['prepare', 'play', 'pause', 'status', 'seek', 'recover', 'release'].includes(action)) throw new Error(problems.changed);
  if (action === 'release') return run(operate, action, null, key, null);
  const seconds = ['prepare','seek','recover'].includes(action) ? options.seconds ?? null : null;
  if ((action === 'seek' && seconds === null) || (seconds !== null && (!Number.isFinite(seconds) || seconds < 0))) {
    throw new Error(problems.seek);
  }
  const address = await run(() => location.href);
  const href = progressUrl(address) === key ? address : null;
  if (!href && action !== 'status' && action !== 'pause') throw new Error(problems.changed);
  if (action === 'prepare') {
    const status = await run(locatePlayers, true, '', biliPart(key) ? key : '');
    if (status !== 'ready') throw new Error(problems[status] || problems.missing);
  }
  const result = await run(operate, action, href, key, seconds);
  if (!result || typeof result === 'string')
    throw Object.assign(new Error(problems[result] || problems.changed), { code: result || 'changed' });
  return result;
}
