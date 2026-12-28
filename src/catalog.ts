import { parseCourse, scanTongji } from './courses.js';
import { progressUrl, readProgress } from './progress.js';
import { scanCataloguePages } from './pagination.js';
import { tongjiCards } from './tongji.js';
import { tongjiPeriod as period } from './series.js';

export const CATALOG_KEY = 'tongjiCatalog';
const home = 'https://look.tongji.edu.cn/';

export interface CatalogEntry {
  title: string;
  name: string;
  url: string;
  day?: string;
  source?: string;
  kind?: 'week' | 'recent' | 'catalogue';
}

const compact = (s: string) => s.normalize('NFKC').replace(/\s/g, '');
const weekly = /^(\d{2})\/(\d{2}) 周[一二三四五六日天] (.+) (?:[01]?\d|2[0-3]):[0-5]\d$/;

function replay(raw: string): string {
  const url = progressUrl(raw);
  return url?.startsWith(home) ? url : '';
}

export function teachingGroup(url: string): string {
  const params = new URL(url).searchParams;
  return params.get('tenant_code') + '/' + params.get('course_id');
}

function titleKey(row: CatalogEntry): string {
  const slot = period.exec(row.title);
  if (slot?.[6]) return [compact(row.name), slot[1], row.day, 'time', slot[6]].join(':');
  return slot
    ? [compact(row.name), slot[1], row.day, Number(slot[4]), Number(slot[5] ?? slot[4])].join(':')
    : compact(row.title);
}

// Reconstruct the record from permitted fields on both import and read. Never
// retain an arbitrary page URL, DOM reference, tab ID, source key or account data.
function entry(value: unknown): CatalogEntry | undefined {
  if (!value || typeof value !== 'object') return;
  const { title: raw, url, source, kind } = value as Partial<CatalogEntry>;
  if (typeof raw !== 'string' || typeof url !== 'string') return;
  const title = raw.replace(/\s+/g, ' ').trim();
  if (!title || title.length > 160 || /登录|注销|个人中心|账号|学号|手机号|密码|下载|导出|无回放|推荐|@|:\/\/|\d{8,}|[?&#=]|(?:token|ticket|cookie|secret|password)\b/i.test(title)) return;
  const week = weekly.exec(title);
  const slot = period.exec(title);
  const name = (week?.[3] ?? title.slice(0, slot?.index)).replace(/[\s·|—-]+$/, '');
  if (!name || /^(?:同济课程|当前回放|课堂回放|回放|课程目录|课程列表|同济大学|第.+节)$/.test(name)
    || !/[\p{L}]/u.test(name) || /^\d{4}[-年]\d{1,2}[-月]\d{1,2}/.test(name)) return;
  const record: CatalogEntry = { title, name, url: replay(url) };
  if (week || slot) {
    const year = Number(slot?.[1] ?? 2000);
    const month = Number(week?.[1] ?? slot?.[2]);
    const date = Number(week?.[2] ?? slot?.[3]);
    const when = new Date(Date.UTC(year, month - 1, date));
    if (when.getUTCMonth() + 1 !== month || when.getUTCDate() !== date) return;
    if (slot && !slot[6] && (Number(slot[4]) < 1 || Number(slot[5] ?? slot[4]) < Number(slot[4]))) return;
    record.day = when.toISOString().slice(5, 10);
  }
  if (record.url) return record;
  if (url !== '' || !kind || typeof source !== 'string') return;
  if (kind === 'catalogue') {
    if (!slot || !replay(source)) return;
    record.source = replay(source);
  } else if ((kind === 'week' && week) || (kind === 'recent' && slot)) {
    if (source !== home) return;
    record.source = home;
  } else return;
  record.kind = kind;
  return record;
}

function unique(rows: unknown[]): CatalogEntry[] {
  const byKey = new Map<string, CatalogEntry>();
  for (const raw of rows) {
    const row = entry(raw);
    if (!row) continue;
    const group = row.kind === 'catalogue' ? teachingGroup(row.source!) : '';
    const key = row.url || group + ':' + titleKey(row);
    const old = byKey.get(key);
    // A dated heading from the player is more precise than a timetable or a bare link.
    if (old?.day && (!row.day || (weekly.test(row.title) && !weekly.test(old.title)))) continue;
    byKey.set(key, row);
  }
  const items = [...byKey.values()];
  function index(key: (row: CatalogEntry) => string) {
    const groups = new Map<string, CatalogEntry[]>();
    for (const row of items) {
      const id = key(row);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(row);
    }
    return (row: CatalogEntry) => groups.get(key(row))!;
  }
  const sameTitle = index(titleKey);
  const sameDay = index((row) => compact(row.name) + ':' + row.day);
  return items.filter((row) => {
    if (row.url) return true;
    const matches = sameTitle(row).filter((x) => x.url && (row.kind !== 'catalogue'
      || teachingGroup(x.url) === teachingGroup(row.source!)));
    if (matches.length) return matches.length > 1;
    if (row.kind === 'week') {
      // Never merge two different timetable times, or infer a period if either
      // the timetable or the player has several lessons of this subject today.
      const day = sameDay(row);
      const links = day.filter((x) => x.url);
      return links.length !== 1 || weekly.test(links[0].title) || day.filter((x) => x.kind === 'week').length !== 1;
    }
    return row.kind !== 'recent' || sameTitle(row).filter((x) => x.kind === 'catalogue').length !== 1;
  });
}

async function load(): Promise<CatalogEntry[]> {
  const data = (await chrome.storage.local.get(CATALOG_KEY))[CATALOG_KEY];
  return Array.isArray(data) ? unique(data) : [];
}

// Options, popup and worker run in different JS contexts. Keep a scan and its
// write under the same extension-origin lock so a late scan cannot undo a clear.
let pending = Promise.resolve();
async function serialize<T>(operation: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return await navigator.locks.request(CATALOG_KEY, operation);
  const result = pending.then(operation);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

export async function readCatalog(): Promise<CatalogEntry[]> {
  return serialize(load);
}

export async function clearCatalog(): Promise<void> {
  return serialize(() => chrome.storage.local.remove(CATALOG_KEY));
}

// Only a dated directory entry carries both the teaching group and lesson
// identity. Home timetable dates and recent-learning cards lack that binding.
function replayKey(row: CatalogEntry): string {
  const page = row.url || (row.kind === 'catalogue' && row.source);
  return page && period.exec(row.title)?.[1] ? teachingGroup(page) + ':' + titleKey(row) : '';
}

async function completeReplays(rows: CatalogEntry[], requested: CatalogEntry[], opened?: CatalogEntry) {
  const wanted = new Set(requested.map(replayKey).filter(Boolean));
  if (!wanted.size) return rows;
  const targets = new Map<string, CatalogEntry>();
  const knownUrls = new Set<string>();
  const knownSlots = new Set<string>();
  for (const row of rows) {
    const key = replayKey(row);
    if (row.url) {
      knownUrls.add(row.url);
      knownSlots.add(key);
    } else if (row.kind === 'catalogue' && wanted.has(key)) {
      // unique() already groups repeated cards for the same class and slot.
      targets.set(key, row);
    }
  }
  if (!targets.size) return rows;

  const records = (await readProgress()).map(entry);
  if (opened) records.push(opened);
  const candidates = records.flatMap(row => row?.url ? [{ key: replayKey(row), url: row.url }] : []);
  const replacements = new Map<CatalogEntry, { title: string; url: string }>();
  for (const { key, url } of candidates) {
    const target = targets.get(key);
    if (!target || knownSlots.has(key) || knownUrls.has(url) || target.source === url) continue;
    // Both directions must be unambiguous, including a progress update that
    // arrived before the previous URL or player heading was retired.
    if (candidates.some(other => other.key === key && other.url !== url)) continue;
    if (candidates.some(other => other.url === url && other.key !== key)) continue;
    replacements.set(target, { title: target.title, url });
  }
  return replacements.size ? unique(rows.map(row => replacements.get(row) ?? row)) : rows;
}

export async function rememberOpenedReplay(title: string, url: string): Promise<void> {
  const opened = entry({ title, url });
  if (!opened?.url || !replayKey(opened)) return;
  await serialize(async () => {
    const before = await load();
    const entries = await completeReplays(before, [opened], opened);
    if (entries !== before) await chrome.storage.local.set({ [CATALOG_KEY]: entries });
  });
}

// Called only after a user-selected card has opened a verified player. Never
// recreate a cleared entry, change its class, or relabel another known lesson.
export async function confirmCatalogReplay(title: string, source: string, url: string): Promise<void> {
  const parent = parseCourse(source)?.url === home ? home : replay(source);
  const link = replay(url);
  if (!parent || !link || typeof title !== 'string' || link === parent) return;
  if (parent !== home && teachingGroup(link) !== teachingGroup(parent)) return;
  return serialize(async () => {
    const rows = await load();
    const matches = rows.filter((x) => !x.url && compact(x.title) === compact(title)
      && (x.source === parent || (parent !== home && x.kind === 'catalogue' && teachingGroup(x.source!) === teachingGroup(parent))));
    if (matches.length !== 1) return;
    const target = matches[0];
    const known = rows.find((x) => x.url === link);
    if (known) {
      if (compact(known.name) !== compact(target.name) || (known.day && known.day !== target.day)) return;
      if (known.day && weekly.test(known.title) === weekly.test(target.title) && titleKey(known) !== titleKey(target)) return;
    }
    const entries = unique(rows.map((x) => x === target ? { title: target.title, url: link } : x));
    await chrome.storage.local.set({ [CATALOG_KEY]: entries });
  });
}

// Match only player headings whose exact class, date and period were present
// in the directory the user asked us to identify. Ignore other open courses.
async function openReplays(tabId: number, source: string, titles: Set<string>): Promise<CatalogEntry[]> {
  if (!titles.size) return [];
  const tabs = await chrome.tabs.query({ currentWindow: true, url: home + 'livingroom*' });
  const matches = await Promise.all(tabs.map(async (tab) => {
    const id = tab.id;
    const url = replay(tab.url ?? '');
    if (!url || id === undefined || id === tabId || tab.pendingUrl || tab.discarded || tab.incognito || tab.frozen
      || teachingGroup(url) !== teachingGroup(source)) return;
    try {
      const [page] = await chrome.scripting.executeScript({ target: { tabId: id }, func: scanTongji, injectImmediately: true });
      const current = await chrome.tabs.get(id);
      if (current.pendingUrl || current.url !== tab.url) return;
      const row = entry(page?.result?.find((link) => link.url === tab.url));
      if (row && row.url === url && titles.has(titleKey(row))) return row;
    } catch { /* A background tab may have closed. */ }
  }));
  return matches.filter((row): row is CatalogEntry => !!row);
}

// This operation runs in the worker, so the carousel can return to its
// original position even if the user dismisses the popup during the scan.
export async function previewDirectory(tabId: number, doc: string, expected: string) {
  return serialize(async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!doc || !expected || !tab.url || tab.incognito || tab.discarded || tab.pendingUrl || replay(tab.url) !== expected) {
      throw new Error('回放页已切换，请重新打开插件。');
    }
    const cards = await scanCataloguePages(tabId, doc, tab.url);
    const current = await chrome.tabs.get(tabId);
    if (current.pendingUrl || current.url !== tab.url) throw new Error('回放页已切换，请重新打开插件。');
    // The carousel has returned to its starting page. Keep unique direct
    // addresses from the other pages for this selection, without saving them.
    const links = new Map<string, Set<string>>();
    for (const card of cards) {
      const url = replay(card.resolved ?? '');
      if (card.kind !== 'catalogue' || card.unavailable || !url || url === expected
        || teachingGroup(url) !== teachingGroup(expected)) continue;
      const key = compact(card.title);
      const candidates = links.get(key) ?? new Set<string>();
      candidates.add(url);
      links.set(key, candidates);
    }
    return cards.filter((card) => card.kind === 'catalogue').map(({ title, name, key, kind, unavailable }) => {
      const candidates = links.get(compact(title));
      const resolved = !unavailable && candidates?.size === 1 ? [...candidates][0] : undefined;
      return { title, name, key, kind, unavailable, resolved };
    });
  });
}

export async function identifyCourses(tabId: number) {
  return serialize(async () => {
    const tab = await chrome.tabs.get(tabId);
    const parent = parseCourse(tab.url ?? '')?.url;
    if (!parent?.startsWith(home) || tab.incognito || tab.discarded || tab.pendingUrl) {
      throw new Error('请先在普通窗口打开已登录的同济课程页，等待页面加载后再识别。');
    }
    const [page] = await chrome.scripting.executeScript({ target: { tabId }, func: scanTongji, injectImmediately: true });
    if (!page?.documentId) throw new Error('未能读取同济页面，请刷新后再识别。');
    const source = new URL(parent).pathname === '/' ? home : replay(parent);
    const rows: unknown[] = [...(page.result ?? [])];
    const blocked = new Set<string>();
    const titles = new Set<string>();
    if (source === home) {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [page.documentId] }, func: tongjiCards, injectImmediately: true,
      });
      if (frame?.documentId !== page.documentId) throw new Error('同济页面已切换，请重新识别。');
      for (const card of frame.result ?? []) {
        if (card.kind !== 'catalogue') rows.push({ title: card.title, url: replay(card.resolved ?? ''), source, kind: card.kind });
      }
    } else if (source) {
      for (const card of await scanCataloguePages(tabId, page.documentId, tab.url!)) {
        if (card.kind !== 'catalogue') continue;
        let url = replay(card.resolved ?? '');
        if (url && (url === source || teachingGroup(url) !== teachingGroup(source))) url = '';
        const item = entry({ title: card.title, url, source, kind: card.kind });
        if (!item) continue;
        if (card.unavailable) blocked.add(titleKey(item));
        else {
          titles.add(titleKey(item));
          rows.push(item);
        }
      }
      rows.push(...await openReplays(tabId, source, titles));
    }
    const current = await chrome.tabs.get(tabId);
    if (current.pendingUrl || current.url !== tab.url) throw new Error('同济页面已切换，请重新识别。');
    const found = unique(rows);
    const before = await load();
    // Remove obsolete placeholders only for explicitly unavailable dates in
    // this teaching group. A partially loaded page must never erase history.
    const retained = before.filter((item) => item.kind !== 'catalogue' || !blocked.has(titleKey(item))
      || titles.has(titleKey(item)) || teachingGroup(item.source!) !== teachingGroup(source));
    const entries = await completeReplays(unique([...retained, ...rows]), found.filter(item => item.kind === 'catalogue'));
    const unchanged = new Set(entries.map((row) => JSON.stringify(row)));
    const updated = before.filter((row) => !unchanged.has(JSON.stringify(row))).length;
    const added = Math.max(0, entries.length - before.length);
    if (added || updated) await chrome.storage.local.set({ [CATALOG_KEY]: entries });
    return { entries, added, updated, found: found.length, pending: entries.filter((row) => !row.url).length };
  });
}
