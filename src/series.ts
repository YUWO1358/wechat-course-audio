import { parseCourse } from './courses.js';
import type { Course } from './courses.js';
import { progressUrl } from './progress.js';

const site = 'https://look.tongji.edu.cn/';
const clean = (s: string) => s.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
const fold = (s: string) => clean(s).replace(/\s/g, '').toLowerCase();
const pair = (n: number) => String(n).padStart(2, '0');
const thermalAliases = new Set(['热工学', '热工基础', '工程热力学与传热学']);

// Call with a canonical course URL. Keep the video identity separate from
// the part number and from any explicit starting point on a bookmark.
export function biliPart(url: string) {
  if (!url.startsWith('https://www.bilibili.com/video/')) return;
  const page = new URL(url);
  return { id: page.pathname.split('/')[2], part: Number(page.searchParams.get('p') ?? 1),
    time: page.searchParams.get('t') };
}

export function biliTitle(course: Course): string {
  const info = biliPart(course.url);
  if (!info) return course.title;
  const name = course.title.replace(/(?:_哔哩哔哩(?:_bilibili)?|\s*[-_]\s*bilibili)$/i, '')
    .replace(/^P\d+(?:\s*[·:：-]\s*|\s+)/i, '').replace(/\s*·\s*P\d+$/i, '');
  return 'P' + info.part + ' · ' + (name.trim() || info.id);
}

export function biliSeries(query: string, courses: Course[], current: Course | null) {
  const videos = new Map<string, Map<number, Course>>();
  for (const course of courses) {
    const info = biliPart(course.url);
    if (!info || info.time !== null) continue;
    const parts = videos.get(info.id) ?? new Map<number, Course>();
    parts.set(info.part, course);
    videos.set(info.id, parts);
  }
  const groups = [];
  for (const [id, parts] of videos) {
    if (parts.size < 2) continue;
    const lessons = [...parts.entries()].sort(([a], [b]) => a - b).map(([, lesson]) => lesson);
    const video = current && biliPart(current.url)?.id === id ? current : lessons[0];
    const name = biliTitle(video).replace(/^P\d+ · /, '').trim() || id;
    if (!fold(name + id).includes(fold(query)) && !lessons.some(course => fold(biliTitle(course)).includes(fold(query)))) continue;
    groups.push({ name, lessons });
  }
  return groups;
}

// Catalogue rows have a lesson date and period. Weekly cards only specify a month, day and time.
export const tongjiPeriod = /(?:(\d{4})[-./年])?(\d{1,2})[-./月](\d{1,2})日?\s*第\s*(?:(\d{1,2})(?:\s*[-–—~至]\s*(\d{1,2}))?\s*节|((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d))$/;
const weekly = /^(\d{1,2})\/(\d{1,2})\s+周[一二三四五六日天]\s+(.+?)\s+(\d{1,2}):(\d{2})$/;

function lessonInfo(course: Course) {
  const title = clean(course.title);
  const slot = tongjiPeriod.exec(title);
  const week = weekly.exec(title);
  const name = clean(course.card?.name || week?.[3] || title.slice(0, slot?.index))
    .replace(/[\s·|—-]+$/, '');
  const start = Number(slot?.[4]);
  const end = Number(slot?.[5] ?? start);
  const year = Number(slot?.[1]) || 0;
  const cardDay = course.card?.day?.split('-');
  const month = Number(slot?.[2] ?? cardDay?.[0] ?? week?.[1]);
  const date = Number(slot?.[3] ?? cardDay?.[1] ?? week?.[2]);
  const day = pair(month) + '-' + pair(date);
  const valid = month >= 1 && month <= 12 && date >= 1 && date <= 31
    && new Date(Date.UTC(year || 2000, month - 1, date)).toISOString().slice(5, 10) === day;
  const time = slot?.[6];
  const key = time && valid ? [year, day, 'time', time].join(':') : slot && valid && start > 0 && end >= start
    ? [year, day, start, end].join(':')
    : course.card?.key ?? progressUrl(course.url) ?? '';
  const order = week ? Number(week[4]) * 60 + Number(week[5])
    : time ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) + Number(time.slice(-2)) / 60 : start || 0;
  return { course, key, name, year, day: valid ? day : '', order, week: !!week || course.card?.kind === 'week' };
}

// Date keys are scoped to one teaching group. A catalogue card's URL is its parent, not its lesson.
export function lessonKey(course: Course): string {
  return lessonInfo(course).key;
}

export function courseName(course: Course): string {
  return lessonInfo(course).name || course.title;
}

type Entry = ReturnType<typeof lessonInfo>;

function orderedLessons(rows: Entry[]): Course[] {
  const days = new Set(rows.filter((entry) => !entry.week && entry.day).map((entry) => entry.day));
  const keys = new Set<string>();
  const links = new Set<string>();
  // Keep distinct direct sub_ids. Only unresolved cards can be replaced by a matching dated lesson.
  const unique = rows.sort((a, b) => Number(!!a.course.card) - Number(!!b.course.card)
    || Number(!a.day) - Number(!b.day)).filter(({ course, key, week, day }) => {
    if (course.card) {
      if (keys.has(key) || (week && days.has(day))) return false;
    } else {
      const link = progressUrl(course.url)!;
      if (links.has(link)) return false;
      links.add(link);
    }
    keys.add(key);
    return true;
  });
  // For yearless timetable rows, use the closest academic term to the latest dated lesson.
  const anchor = unique.reduce((last, row) => row.year ? Math.max(last, row.year * 10000 + Number(row.day.replace('-', ''))) : last, 0);
  const dateOrder = (row: Entry) => {
    if (!row.day) return Infinity;
    const md = Number(row.day.replace('-', ''));
    if (row.year || !anchor) return row.year * 10000 + md;
    const delta = md - anchor % 10000;
    return anchor + delta + (delta < -600 ? 10000 : delta > 600 ? -10000 : 0);
  };
  return unique.sort((a, b) => dateOrder(a) - dateOrder(b) || a.order - b.order).map(({ course }) => course);
}

export function findSeries(query: string, courses: Course[], showAll = false): { name: string; lessons: Course[] }[] {
  const search = fold(query);
  if (!search && !showAll) return [];
  const subjects = new Map<string, Map<string, Entry[]>>();
  for (const course of courses) {
    const url = progressUrl(course.url);
    const home = course.card && course.card.kind !== 'catalogue' && parseCourse(course.url)?.url === site;
    if (!home && !url?.startsWith(site)) continue;
    const row = lessonInfo(course);
    const subject = fold(row.name);
    if (!subject || !row.key || /登录|目录|无回放|^(同济课程|当前回放|课堂回放)$/.test(subject)) continue;
    if (!subject.includes(search) && !(search === '热工学' && thermalAliases.has(subject))) continue;
    const params = url && new URL(url).searchParams;
    const id = params ? [params.get('tenant_code'), params.get('course_id')].join('/') : '';
    const groups = subjects.get(subject) ?? new Map<string, Entry[]>();
    const rows = groups.get(id) ?? [];
    rows.push(row);
    groups.set(id, rows);
    subjects.set(subject, groups);
  }

  const result = [];
  for (const groups of subjects.values()) {
    // Home cards have no course ID. Never guess which of two same-name classes they belong to.
    const home = groups.get('') ?? [];
    if (groups.size > 1) {
      groups.delete('');
      if (groups.size === 1) groups.forEach((rows) => rows.push(...home));
    }
    for (const rows of groups.values()) {
      result.push({ name: rows[0].name, lessons: orderedLessons(rows) });
    }
  }
  return result;
}
