import { readCatalog, teachingGroup } from './catalog.js';
import { parseCourse, scanTongji } from './courses.js';
import type { Course } from './courses.js';
import { showCataloguePage } from './pagination.js';
import { ReplayUnavailable, resolveCard } from './playback.js';
import { progressUrl, readProgress } from './progress.js';
import { courseName, lessonKey } from './series.js';
import { tongjiCards } from './tongji.js';

const home = 'https://look.tongji.edu.cn/';
const missing = '未找到这节课的回放链接。请打开这节回放，播放几秒后从这节重试。';
const loading = '同济页面或课程目录尚未加载，请等待加载完成后重试。';
const ambiguous = '发现多个同名教学班或同一课次有不同回放，请在对应教学班目录重新识别。';
const changed = '同济页面已跳转，请确认登录状态并重新打开课程目录。';
const weekMissing = '仅凭课表月日无法确认教学班和节次，请打开对应回放目录重新识别。';
const compact = (s: string) => s.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]/g, '');
const pause = () => new Promise((resolve) => setTimeout(resolve, 150));
const lookupTabs = new Set<number>();

export function isLookupTab(id: number): boolean {
  return lookupTabs.has(id);
}

function sourcePage(raw: string | undefined): string | undefined {
  const url = parseCourse(raw ?? '')?.url;
  if (!url?.startsWith(home)) return;
  return new URL(url).pathname === '/' ? home : progressUrl(url) ?? undefined;
}

function group(url: string): string {
  return url === home ? '' : teachingGroup(url);
}

interface Target {
  course: Course;
  name: string;
  slot: string;
  week: boolean;
  day?: string;
  source: string;
  known?: string;
  otherLessons: Set<string>;
}

function sameTitle(target: Target, title: string): boolean {
  if (target.week) return compact(title) === compact(target.course.title);
  const lesson = { title, url: '' };
  return compact(courseName(lesson)) === target.name && lessonKey(lesson) === target.slot;
}

function dated(title: string): boolean {
  return /^\d{4}:/.test(lessonKey({ title, url: '' }));
}

async function targetOf(course: Course, boundSource?: string): Promise<Target> {
  const card = course.card;
  const source = sourcePage(course.url);
  if (!card || !source || !Number.isInteger(card.tabId) || card.tabId < -1 || !card.name || !card.key
    || !['recent', 'catalogue', 'week'].includes(card.kind)
    || (card.kind === 'catalogue') !== (source !== home)) {
    throw new Error(missing);
  }
  const target: Target = {
    course, name: compact(card.name), slot: lessonKey({ title: course.title, url: '' }),
    week: card.kind === 'week', day: card.day, source: boundSource ?? source, otherLessons: new Set(),
  };
  // A timetable supplies no year or period. Only its original weekday, name
  // and clock time together can identify that card. Never guess from MM-DD.
  if (target.week) {
    if (source !== home || !card.day || !course.title.startsWith(card.day.replace('-', '/') + ' ')) {
      throw new Error(weekMissing);
    }
  } else if (!/^\d{4}:/.test(target.slot) || !sameTitle(target, course.title)
    || (card.day && card.day !== target.slot.split(':')[1])) throw new Error(missing);

  // Live references are also matched afresh. No supplied document or card key
  // is ever passed to a page. Saved references must still exist in the catalog.
  const saved = card.tabId === -1;
  if (saved ? card.doc !== '' || !card.day || !card.key.startsWith('saved:') || source !== course.url : !card.doc) {
    throw new Error(missing);
  }
  const catalog = await readCatalog();
  const rows = catalog.filter((row) => compact(row.name) === target.name
    && sameTitle(target, row.title) && (!card.day || card.day === row.day)
    && (target.source === home || group(row.url || row.source!) === group(target.source)
      || (source === home && row.source === home)));
  if (saved && !rows.length) throw new Error('已识别的课次已变化，请重新识别课程。');
  if (target.week) return target;

  // A directory URL establishes the class, never the lesson. Only an independent
  // dated direct record can establish a replay URL for the selected slot.
  const groups = new Set(rows.map((row) => group(row.url || row.source!)).filter(Boolean));
  if (groups.size > 1) throw new Error(ambiguous);
  if (target.source === home) {
    const row = rows.find((item) => item.url || item.source !== home);
    if (row) target.source = row.url || row.source!;
  }
  const links = new Set<string>();
  // A live multi-page preview can see a literal link that is no longer
  // mounted. Keep it subject to the same history, class and heading checks.
  if (!saved && card.kind === 'catalogue' && card.resolved) {
    const link = sourcePage(card.resolved);
    if (link && link !== source && group(link) === group(source)) links.add(link);
  }
  for (const { url, title } of [...catalog, ...await readProgress()]) {
    if (!url.startsWith(home) || !dated(title)
      || (target.source !== home && group(url) !== group(target.source))) continue;
    if (sameTitle(target, title)) links.add(url);
    else target.otherLessons.add(url);
  }
  if (links.size > 1) throw new Error(ambiguous);
  target.known = [...links][0];
  return target;
}

interface Page {
  tabId: number;
  doc: string;
  url: string;
  source: string;
  links: Course[];
  cards: Awaited<ReturnType<typeof tongjiCards>>;
}

// Read-only in every existing tab. The heading and all links must belong to
// the same document and the same URL, including during SPA navigation.
async function inspect(tab: chrome.tabs.Tab, signal: AbortSignal): Promise<Page | undefined> {
  const source = sourcePage(tab.url);
  const tabId = tab.id;
  if (!source || tabId === undefined || tab.discarded || tab.frozen || tab.incognito || tab.pendingUrl) return;
  signal.throwIfAborted();
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: scanTongji, injectImmediately: true });
  const links = frame?.result ?? [];
  const doc = frame?.documentId;
  if (!doc) return;
  // While the controls fade in, the first scan can see a generic document
  // title. Retry once in the same document, preserving any visible links.
  if (source !== home && !isLookupTab(tabId) && !links.some((item) => item.url === tab.url && dated(item.title))) {
    await pause();
    signal.throwIfAborted();
    const [again] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [doc] }, func: scanTongji, injectImmediately: true,
    });
    if (again?.documentId !== doc) return;
    links.unshift(...(again.result ?? []));
  }
  signal.throwIfAborted();
  const [cards] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [doc] }, func: tongjiCards, injectImmediately: true,
    ...(isLookupTab(tabId) && source !== home ? { args: [null] as [null] } : {}),
  });
  const current = await chrome.tabs.get(tabId);
  if (current.pendingUrl || current.url !== tab.url || cards?.documentId !== doc) return;
  return { tabId, doc, url: tab.url!, source, links, cards: cards.result ?? [] };
}

function lookup(target: Target, pages: Page[]) {
  const expected = group(target.source);
  const groups = new Set<string>();
  const links = new Set<string>();
  let directory: string | undefined;
  let dynamic: Course | undefined;
  for (const page of pages) {
    const id = group(page.source);
    if (id && (target.week || (expected && expected !== id))) continue;
    const heading = page.links.find((item) => item.url === page.url);
    const sameCourse = heading && compact(courseName(heading)) === target.name;
    if (id && sameCourse) {
      groups.add(id);
      directory ??= page.source; // The selected lesson may be on another carousel page.
    }
    function addLink(raw: string): boolean {
      const link = sourcePage(raw);
      if (!link || link === home || (id && group(link) !== id) || (expected && group(link) !== expected)) return false;
      links.add(link);
      groups.add(group(link));
      return true;
    }
    for (const item of page.links) {
      const current = item.url === page.url;
      const link = sourcePage(item.url);
      if (!link || link === home || (!current && link === page.source)) continue;
      const dateOnly = /^\d{4}[-./年]/.test(item.title);
      const title = !current && sameCourse && dateOnly ? courseName(heading) + ' ' + item.title : item.title;
      if (sameTitle(target, title)) addLink(link);
      else if (dated(title) && (!dateOnly || sameCourse)) target.otherLessons.add(link);
    }
    const matches = page.cards.filter((item) => {
      if (item.unavailable) return false;
      if (!sameTitle(target, item.title)) {
        const link = sourcePage(item.resolved);
        if (link && link !== home && link !== page.source && dated(item.title)) target.otherLessons.add(link);
        return false;
      }
      return compact(item.name) === target.name && (!target.week || (item.kind === 'week' && item.day === target.day));
    });
    for (const item of matches) {
      if (id) groups.add(id);
      if (item.resolved && sourcePage(item.resolved) !== page.source) {
        if (!addLink(item.resolved)) throw new Error(changed);
        continue;
      }
      if (item.resolved && (target.known === page.source || links.has(page.source))) continue;
      if (matches.length > 1) throw new Error(ambiguous);
      if (!dynamic || (id && sourcePage(dynamic.url) === home)) {
        dynamic = {
          title: item.title, url: parseCourse(page.url)!.url,
          card: { tabId: page.tabId, doc: page.doc, key: item.key, name: item.name, kind: item.kind, day: item.day },
        };
      }
    }
  }
  // A home card has no class identity. A historical progress row alone cannot
  // bind it to a class. Require a matching open replay or directory as well.
  if (target.known && (expected || groups.size || pages.some((page) => page.source === target.known))) {
    links.add(target.known);
    groups.add(group(target.known));
  }
  const direct = [...links][0];
  if (groups.size > 1 || links.size > 1 || (direct && target.otherLessons.has(direct))) throw new Error(ambiguous);
  const source = sourcePage(dynamic?.url);
  return { direct, dynamic, source: source && source !== home ? source : directory ?? target.source };
}

// Only the temporary muted tab may change catalogue pages or click a dynamic card.
async function inTemporaryTab(id: number, target: Target, signal: AbortSignal): Promise<string> {
  const source = target.source;
  const deadline = Date.now() + 15000;
  let mountedUntil: number | undefined;
  let candidate: string | undefined;
  let loaded = false;
  // Media requests can keep a usable player in "loading" for a long time.
  // Probe the DOM as soon as navigation commits, allowing up to 15s for it.
  let homeReads = 0;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const tab = await chrome.tabs.get(id);
    if (tab.active || !tab.mutedInfo?.muted || tab.pinned || tab.incognito) throw new Error(changed);
    const address = tab.pendingUrl || tab.url;
    if (address && address !== 'about:blank' && sourcePage(address) !== source) throw new Error(changed);
    if (!tab.pendingUrl && sourcePage(tab.url) === source) {
      const page = await inspect(tab, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (!page || (tab.status === 'loading' && !page.cards.length && !page.links.length)) {
        await pause();
        continue;
      }
      const { direct, dynamic } = lookup(target, [page]);
      if (direct) return direct;
      if (dynamic) {
        // A title can render before its href or click handler. Confirm the
        // same card in the same document before committing to one click.
        const key = JSON.stringify([page.doc, dynamic.card!.key]);
        if (source !== home && key !== candidate) {
          candidate = key;
          await pause();
          continue;
        }
        let raw: string;
        try {
          raw = await resolveCard(dynamic, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof ReplayUnavailable)) throw error;
          const current = await chrome.tabs.get(id);
          if (sourcePage(current.pendingUrl || current.url) !== source) throw new Error(changed);
          // A site-owned new tab can appear after the click returns. Re-read
          // current evidence once without creating another tab or clicking.
          if (source !== home) {
            const retry = await findOpen(target.course, signal, undefined, source);
            if (retry.direct && target.otherLessons.has(retry.direct)) throw new Error(ambiguous);
            if (retry.direct) return retry.direct;
          }
          throw error;
        }
        signal.throwIfAborted();
        const link = sourcePage(raw);
        if (!link || link === home || link === source || (source !== home && group(link) !== group(source))) {
          throw new Error(changed);
        }
        if (target.otherLessons.has(link)) throw new Error(ambiguous);
        return link;
      }
      candidate = undefined;
      loaded = page.cards.length > 0 || page.links.some((item) => item.url !== page.url);
      if (source !== home) {
        // A player heading alone does not mean its directory is ready.
        // Traverse at most once. A matching card can be remounted before
        // we rebind its document, so retry only the read, never its click.
        if (mountedUntil === undefined && page.cards.length) {
          const found = await showCataloguePage(id, target.course.title, signal, deadline);
          mountedUntil = Date.now() + (found ? 1200 : 0);
          continue;
        }
        if (mountedUntil !== undefined && loaded && Date.now() >= mountedUntil) break;
      } else if (loaded && ++homeReads >= 6) break;
    }
    await pause();
  }
  signal.throwIfAborted();
  throw new ReplayUnavailable(!loaded ? loading : target.week ? weekMissing : missing);
}

async function fromTemporaryPage(target: Target, signal: AbortSignal): Promise<string> {
  const source = target.source;
  const created = await chrome.tabs.create({ active: false, url: 'about:blank' });
  const id = created.id;
  if (id === undefined) throw new Error(loading);
  lookupTabs.add(id);

  // A user may activate the tab and switch away again while the site loads.
  // Remember this permanently, rather than relying on the final active flag.
  const taken = new AbortController();
  const stop = (tabId: number) => {
    if (tabId === id) taken.abort(new Error('查找用的标签页已被接管，已停止查找。'));
  };
  const activated = (info: chrome.tabs.OnActivatedInfo) => stop(info.tabId);
  const onTabChanged = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
    if (info.pinned || info.mutedInfo?.muted === false) stop(tabId);
  };
  chrome.tabs.onActivated.addListener(activated);
  chrome.tabs.onMoved.addListener(stop);
  chrome.tabs.onDetached.addListener(stop);
  chrome.tabs.onUpdated.addListener(onTabChanged);
  const cancel = AbortSignal.any([signal, taken.signal]);
  let link: string | undefined;
  try {
    cancel.throwIfAborted();
    if (created.active || created.incognito) throw new Error(changed);
    await chrome.tabs.update(id, { muted: true });
    const blank = await chrome.tabs.get(id);
    cancel.throwIfAborted();
    if (blank.active || blank.pinned || !blank.mutedInfo?.muted
      || (blank.pendingUrl || blank.url || 'about:blank') !== 'about:blank') throw new Error(changed);
    await chrome.tabs.update(id, { url: source });
    link = await inTemporaryTab(id, target, cancel);
    cancel.throwIfAborted();
    return link;
  } finally {
    const current = await chrome.tabs.get(id).catch(() => undefined);
    const url = current?.pendingUrl || current?.url;
    if (current && !taken.signal.aborted && !current.active && !current.pinned && !current.highlighted
      && current.windowId === created.windowId && current.groupId === created.groupId
      && (!url || url === 'about:blank' || sourcePage(url) === source || progressUrl(url) === link)) {
      await chrome.tabs.remove(id).catch(() => undefined);
    }
    chrome.tabs.onActivated.removeListener(activated);
    chrome.tabs.onMoved.removeListener(stop);
    chrome.tabs.onDetached.removeListener(stop);
    chrome.tabs.onUpdated.removeListener(onTabChanged);
    lookupTabs.delete(id);
  }
}

async function findOpen(course: Course, signal: AbortSignal, preferredTabId?: number, boundSource?: string) {
  signal.throwIfAborted();
  const target = await targetOf(course, boundSource);
  signal.throwIfAborted();
  const preferred = preferredTabId ?? course.card?.tabId;
  const tabs = (await chrome.tabs.query({ url: home + '*' }))
    .filter((tab) => {
      if (tab.id === undefined || isLookupTab(tab.id)) return false;
      const source = sourcePage(tab.url);
      return source && (source === home || (!target.week && (target.source === home || group(source) === group(target.source))));
    })
    .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
  const pages = await Promise.all(tabs.map((tab) => inspect(tab, signal).catch(() => undefined)));
  signal.throwIfAborted();
  const { direct, source } = lookup(target, pages.filter((page): page is Page => !!page));
  return { direct, target: { ...target, source } };
}

export async function resolveSaved(course: Course, signal: AbortSignal, preferredTabId?: number): Promise<string> {
  const { direct, target } = await findOpen(course, signal, preferredTabId);
  if (direct) return direct;
  return fromTemporaryPage(target, signal);
}
