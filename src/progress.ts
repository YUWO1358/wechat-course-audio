import { parseCourse } from './courses.js';
import type { Course } from './courses.js';

export const PROGRESS_KEY = 'courseProgress';
const limit = 30;

export interface Progress {
  url: string;
  title: string;
  seconds: number;
  duration: number;
  updated: number;
}

// Only the lesson identity is persistent. Never retain a full page URL or a card reference.
function progressCourse(url: string, title?: string): Course | null {
  const course = parseCourse(url, title);
  if (!course) return null;
  const page = new URL(course.url);
  if (page.origin === 'https://www.youtube.com' && page.pathname === '/watch') {
    const source = new URL(url);
    if (/^\/watch\/?$/.test(source.pathname) && source.searchParams.getAll('v').length !== 1) return null;
    page.searchParams.delete('t');
  } else if (page.origin === 'https://www.bilibili.com') {
    // parseCourse has already folded P1 into the base URL. Other parts
    // keep their own progress even when opened at a different timestamp.
    page.searchParams.delete('t');
  } else if (page.origin === 'https://look.tongji.edu.cn' && page.pathname === '/livingroom') {
    const identity = new URLSearchParams();
    for (const key of ['course_id', 'sub_id', 'tenant_code']) {
      const values = page.searchParams.getAll(key);
      if (values.length !== 1 || !/^\d+$/.test(values[0])) return null;
      identity.set(key, values[0]);
    }
    page.search = identity.toString();
    page.hash = '';
  } else return null;
  return { url: page.href, title: course.title };
}

export function progressUrl(url: string): string | null {
  return progressCourse(url)?.url ?? null;
}

export function formatTime(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(whole / 3600);
  const pair = (value: number) => String(value).padStart(2, '0');
  return (hours ? `${hours}:` : '') + `${pair(Math.floor(whole / 60) % 60)}:${pair(whole % 60)}`;
}

function normalize(value: unknown): Progress | null {
  if (!value || typeof value !== 'object') return null;
  const { url, title, seconds, duration, updated } = value as Partial<Progress>;
  if (typeof url !== 'string' || typeof title !== 'string'
    || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 2
    || typeof duration !== 'number' || !Number.isFinite(duration) || seconds > duration
    || typeof updated !== 'number' || !Number.isSafeInteger(updated) || updated < 0) return null;
  const course = progressCourse(url, title);
  return course ? { ...course, seconds, duration, updated } : null;
}

const newest = (a: Progress, b: Progress) => b.updated - a.updated;

async function load(): Promise<Progress[]> {
  const stored = (await chrome.storage.local.get(PROGRESS_KEY))[PROGRESS_KEY];
  if (!Array.isArray(stored)) return [];
  const unique = new Map<string, Progress>();
  for (const item of stored) {
    const entry = normalize(item);
    if (!entry) continue;
    const previous = unique.get(entry.url);
    if (!previous || entry.updated > previous.updated) unique.set(entry.url, entry);
  }
  return [...unique.values()].filter((p) => p.seconds < p.duration).sort(newest).slice(0, limit);
}

// The service worker is the sole writer. A failed write must not block subsequent updates.
let pending = Promise.resolve();
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const result = pending.then(task);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

export function readProgress(): Promise<Progress[]> {
  return serialize(load);
}

// A late timeupdate can follow ended. Keep that ordering only in memory.
const finished = new Map<string, number>();

export function saveProgress(entry: Progress, ended = false): Promise<void> {
  const progress = normalize(entry);
  if (!progress) return Promise.resolve();
  return serialize(async () => {
    const { url, updated } = progress;
    if ((finished.get(url) ?? -1) >= updated) return;
    const list = await load();
    const previous = list.find((p) => p.url === url);
    if (previous && previous.updated > updated) return;

    const remaining = list.filter((p) => p.url !== url);
    const complete = ended === true || progress.seconds === progress.duration;
    if (!complete) remaining.unshift(progress);
    await chrome.storage.local.set({ [PROGRESS_KEY]: remaining.sort(newest).slice(0, limit) });
    finished.delete(url);
    if (complete) {
      finished.set(url, updated);
      if (finished.size > limit) finished.delete(finished.keys().next().value!);
    }
  });
}

export function forgetProgress(url?: string): Promise<void> {
  return serialize(async () => {
    if (url === undefined) {
      await chrome.storage.local.remove(PROGRESS_KEY);
      finished.clear();
      return;
    }
    const key = progressUrl(url);
    if (!key) return;
    const list = await load();
    await chrome.storage.local.set({ [PROGRESS_KEY]: list.filter((p) => p.url !== key) });
    finished.delete(key);
  });
}
