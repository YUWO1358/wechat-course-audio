import { parseCourse, scanTongji } from './courses.js';
import type { Course } from './courses.js';
import { formatTime, PROGRESS_KEY, progressUrl, readProgress } from './progress.js';
import type { Progress } from './progress.js';
import { biliPart, biliSeries, biliTitle, courseName, findSeries, lessonKey } from './series.js';
import { tongjiCards } from './tongji.js';
import { CATALOG_KEY, readCatalog, teachingGroup } from './catalog.js';
import type { CatalogEntry, identifyCourses, previewDirectory } from './catalog.js';
import { folderStatus } from './notes.js';
import { readSettings } from './protocol.js';
import type { ResumePoint } from './protocol.js';
import { pausePage } from './tracking.js';

const favoritesKey = 'courseFavorites';
const tongjiHome = 'https://look.tongji.edu.cn/';
const biliHome = 'https://www.bilibili.com/';
type Source = 'tongji' | 'youtube' | 'bilibili';
function sourceOf(course: Course): Source {
  if (course.url.startsWith(biliHome)) return 'bilibili';
  return course.url.startsWith('https://www.youtube.com/') ? 'youtube' : 'tongji';
}

// Injected into the active video page. Do not click anything or extract
// media URLs. A Bilibili collection may contain unrelated videos.
function scanBiliParts(expected: string): Course[] {
  if (location.href !== expected) return [];
  const id = location.pathname.split('/')[2];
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
      || page.pathname.replace(/\/$/, '') !== '/video/' + id
      || page.searchParams.has('t') || page.searchParams.getAll('p').length > 1) continue;
    const title = (link.querySelector('.part, .title, .title-txt')?.textContent || link.title || link.innerText || '')
      .replace(/\s+/g, ' ').trim().slice(0, 160);
    if (title) parts.push({ url: page.href, title });
  }
  return parts;
}

// A timestamped video bookmark is a deliberate starting point. A Tongji
// card, by contrast, carries its parent page's URL, not the lesson's.
function courseKey(course: Course): string {
  if (course.card?.kind === 'catalogue') {
    return 'directory:' + teachingGroup(course.url) + ':' + courseName(course).replace(/\s/g, '') + ':' + lessonKey(course);
  }
  if (course.card) return course.card.key;
  return sourceOf(course) === 'tongji' ? progressUrl(course.url) ?? course.url : course.url;
}

function elapsed(entry: Progress): string {
  return `已听 ${formatTime(entry.seconds)} / ${formatTime(entry.duration)}`;
}

function readCourses(values: unknown): Map<string, Course> {
  const courses = new Map<string, Course>();
  if (Array.isArray(values)) {
    for (const item of values) {
      const course = parseCourse(item?.url, item?.title);
      if (course && !courses.has(course.url)) courses.set(course.url, course);
    }
  }
  return courses;
}

async function readFavorites(): Promise<Map<string, Course>> {
  return readCourses((await chrome.storage.local.get(favoritesKey))[favoritesKey]);
}

export function initLibrary(
  onPlay: (course: Course, saveNote: boolean) => void,
  onBatch: (courseName: string, lessons: Course[], resumeFirst?: ResumePoint) => void,
): (disabled: boolean) => void {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const header = element('library-header');
  const tongji = element<HTMLButtonElement>('source-tongji');
  const youtube = element<HTMLButtonElement>('source-youtube');
  const bilibili = element<HTMLButtonElement>('source-bilibili');
  const openBili = element<HTMLButtonElement>('open-bilibili');
  const home = element<HTMLButtonElement>('open-tongji');
  const refresh = element<HTMLButtonElement>('refresh-courses');
  const browser = element('course-browser');
  const search = element<HTMLInputElement>('course-search');
  const current = element<HTMLButtonElement>('save-current');
  const add = element<HTMLButtonElement>('add-course');
  const list = element('course-list');
  const empty = element('course-empty');
  const help = element('course-help');
  const form = element<HTMLFormElement>('course-form');
  const url = element<HTMLInputElement>('course-url');
  const name = element<HTMLInputElement>('course-name');
  const save = element<HTMLButtonElement>('save-course');
  const message = element('course-message');
  const batch = element('batch-panel');
  const group = element('batch-group');
  const inputStatus = element('recorder-check-status');
  const retryInput = element<HTMLButtonElement>('recheck-recorder');
  const expanded = new Map<string, boolean>();
  let groupIndex = 0;
  let inputReady = false;
  let checkRevision = 0;
  let mutedPage: { id: number; url: string } | undefined;
  const lessons = element('batch-lessons');
  const selectAll = element<HTMLButtonElement>('batch-all');
  const count = element('batch-count');
  const startBatch = element<HTMLButtonElement>('batch-start');
  const resumeFirst = element<HTMLInputElement>('resume-first');
  let firstPoint: ResumePoint | undefined;
  const single = element<HTMLInputElement>('save-single');
  const destination = element('note-destination');
  const setupNotes = element<HTMLButtonElement>('setup-notes');
  const folderHint = element('folder-hint');
  let folderReady = false;
  let folderRevision = 0;
  let catalog: CatalogEntry[] = [];

  let favorites = new Map<string, Course>();
  let scanned = new Map<string, Course>();
  let cards: Course[] = [];
  let progress = new Map<string, Progress>();
  let groups: ReturnType<typeof findSeries> = [];
  const checked = new Set<Course>();
  let activeReplay = '';
  let directory: { tabId: number; doc: string; url: string } | undefined;
  let readingDirectory = false;
  let currentVideo: Course | null = null;
  let parts = new Map<string, Course>();
  let interacted = false;
  let scanHint = '正在查找课程…';
  let source: Source = 'tongji';
  let playDisabled = true;
  let saving = false;

  // A normal play or recording must never query directory permissions.
  async function showDestination(): Promise<void> {
    const revision = ++folderRevision;
    folderReady = false;
    destination.hidden = batch.hidden && (!single.checked || browser.hidden);
    syncBatch();
    if (destination.hidden) return;
    folderHint.textContent = '检查笔记库…';
    setupNotes.hidden = true;
    try {
      const result = await folderStatus();
      if (revision !== folderRevision) return;
      folderReady = result.writable;
      folderHint.textContent = folderReady ? `保存到「${result.name}」` : result.name ? '文件夹需要重新授权' : '请先选择笔记文件夹';
      setupNotes.textContent = folderReady ? '更换' : result.name ? '重新授权' : '选择文件夹';
    } catch {
      if (revision !== folderRevision) return;
      folderHint.textContent = '无法读取笔记文件夹';
      setupNotes.textContent = '检查设置';
    }
    setupNotes.hidden = false;
    syncBatch();
    syncButtons();
  }
  function resetSingle(): void {
    single.checked = false;
    void showDestination();
    syncButtons();
  }
  single.onchange = () => { void showDestination(); syncButtons(); };
  setupNotes.onclick = () => void open(chrome.runtime.getURL('options.html#notes'));

  function syncButtons(): void {
    single.disabled = playDisabled || readingDirectory;
    for (const button of list.querySelectorAll<HTMLButtonElement>('.course-play')) {
      button.disabled = playDisabled || readingDirectory || (single.checked && !folderReady);
    }
  }

  function setCatalog(entries: CatalogEntry[]): void {
    catalog = entries;
    render();
  }

  function notify(text = '', error = false): void {
    message.hidden = !text;
    message.textContent = text;
    message.dataset.tone = error ? 'error' : '';
  }

  async function open(url: string): Promise<void> {
    try {
      await chrome.tabs.create({ url });
    } catch {
      notify('无法打开新标签页，请检查浏览器设置。', true);
    }
  }

  async function progressAction(type: 'listen' | 'forget', url: string, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    notify();
    try {
      const reply: { ok: true } | { failure: string } | undefined =
        await chrome.runtime.sendMessage({ target: 'background', type, url });
      if (!reply) throw new Error('无法更新续听状态，请重试。');
      if ('failure' in reply) throw new Error(reply.failure);
      if (type === 'forget') notify('已移除这条续听进度。');
    } catch (error) {
      notify(error instanceof Error ? error.message : '无法连接扩展后台。', true);
    } finally {
      button.disabled = false;
    }
  }

  // A folder is a view of links stored in the browser, not a disk directory.
  // Identically named classes have independent expansion and playlist state.
  function folderKey(series: typeof groups[number]): string {
    const lesson = series.lessons.find((item) => progressUrl(item.url));
    return series.name + ':' + (lesson ? biliPart(lesson.url)?.id ?? teachingGroup(lesson.url) : 'home');
  }

  function folder(series: typeof groups[number], index: number, current: boolean): HTMLElement {
    const id = folderKey(series);
    const section = document.createElement('section');
    section.className = 'course-folder';
    const wrapper = document.createElement('div');
    wrapper.className = 'folder-head';
    const toggle = document.createElement('button');
    toggle.className = 'folder-toggle';
    const icon = document.createElement('span');
    icon.className = 'folder-icon';
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'folder-name';
    const sameName = groups.filter((other) => other.name === series.name);
    title.textContent = sameName.length > 1
      ? series.name + (source === 'bilibili' ? ' · ' + biliPart(series.lessons[0].url)!.id : ' · 班级 ' + id.split('/').at(-1))
      : series.name;
    title.title = title.textContent;
    const size = document.createElement('span');
    size.className = 'folder-size';
    size.textContent = series.lessons.length + (source === 'bilibili' ? ' P' : ' 节');
    toggle.append(icon, title, size);
    const openBatch = document.createElement('button');
    openBatch.className = 'button folder-batch';
    openBatch.textContent = '连播';
    openBatch.setAttribute('aria-label', '勾选连播 · ' + title.textContent);
    openBatch.disabled = source === 'tongji' && refresh.disabled;
    openBatch.onclick = () => void chooseSeries(index, openBatch);
    const rows = document.createElement('ul');
    rows.id = 'lessons-' + index;
    toggle.setAttribute('aria-controls', rows.id);
    const update = (open: boolean) => {
      toggle.setAttribute('aria-expanded', String(open));
      rows.hidden = !open;
    };
    const selected = current ? series.lessons.find((course) => !course.card && progressUrl(course.url) === activeUrl()) : null;
    const ordered = selected && source === 'tongji' ? [selected, ...series.lessons.filter((item) => item !== selected)] : series.lessons;
    for (const course of ordered) {
      const child = row(courseKey(course), course, true);
      if (course === selected) {
        child.classList.add('active-lesson');
        child.querySelector('.course-open')?.setAttribute('aria-current', 'page');
      }
      rows.append(child);
    }
    update(expanded.get(id) ?? (current || groups.length === 1));
    toggle.onclick = () => {
      expanded.set(id, rows.hidden);
      update(rows.hidden);
    };
    wrapper.append(toggle, openBatch);
    section.append(wrapper, rows);
    return section;
  }

  function lessonLabel(course: Course, node: HTMLElement): void {
    if (sourceOf(course) === 'bilibili') {
      node.textContent = biliTitle(course);
      return;
    }
    const name = courseName(course);
    const start = course.title.indexOf(name);
    if (start < 0 || name === course.title) {
      node.textContent = course.title;
      return;
    }
    const prefix = document.createElement('span');
    prefix.className = 'sr-only';
    prefix.textContent = name;
    node.append(course.title.slice(0, start), prefix, course.title.slice(start + name.length));
  }

  function row(key: string, course: Course, grouped = false): HTMLLIElement {
    const item = document.createElement('li');
    item.dataset.key = key;
    const pinned = favorites.has(course.url);
    const entry = progress.get(key);
    const pin = document.createElement('button');
    pin.className = 'text-button course-pin';
    pin.textContent = pinned ? '★' : '☆';
    pin.title = pinned ? '取消收藏' : '收藏并置顶';
    pin.setAttribute('aria-label', `${pin.title} · ${course.title}`);
    pin.setAttribute('aria-pressed', String(pinned));
    pin.onclick = () => void updateFavorites(course, pinned ? 'remove' : 'pin');

    const link = document.createElement('button');
    link.className = 'course-open';
    const parts = /^(.+?)(\s*(?:\d{4}[-年])?\d{1,2}[-月]\d{1,2}日?\s*第\s*\d+(?:\s*[-–—至]\s*\d+)?\s*节)$/.exec(course.title);
    const part = biliPart(course.url);
    if (part) {
      link.textContent = (part.time !== null ? formatTime(Number(part.time)) + ' · ' : '') + biliTitle(course);
    } else if (grouped) {
      lessonLabel(course, link);
    } else if (parts && sourceOf(course) === 'tongji') {
      const date = document.createElement('span');
      date.className = 'course-date';
      date.textContent = parts[2];
      link.append(parts[1], date);
    } else link.textContent = course.title;
    link.title = `${part ? link.textContent : course.title}\n仅打开新标签页，不录音`;
    link.onclick = async () => {
      const card = course.card;
      if (card?.tabId === -1) return open(course.url);
      if (!card) return open(course.url);
      try {
        const [frame] = await chrome.scripting.executeScript({
          target: { tabId: card.tabId, documentIds: [card.doc] }, func: tongjiCards, args: [card.key],
        });
        if (!frame?.result?.length) throw new Error();
      } catch {
        notify('课表已变化，请重新识别课程。', true);
      }
    };

    const play = document.createElement('button');
    play.className = 'button primary course-play';
    play.textContent = entry ? '续听并录音' : '播放并录音';
    play.setAttribute('aria-describedby', 'course-help');
    play.disabled = playDisabled || readingDirectory || (single.checked && !folderReady);
    play.onclick = () => {
      const enabled = single.checked;
      resetSingle();
      onPlay(course, enabled);
    };
    if (entry) {
      item.className = 'with-progress';
      const time = document.createElement('span');
      time.className = 'course-elapsed';
      time.textContent = elapsed(entry);
      const resume = document.createElement('button');
      resume.className = 'button course-resume';
      resume.textContent = '只继续听';
      resume.title = '从上次进度继续播放，不录音';
      resume.onclick = () => void progressAction('listen', entry.url, resume);
      const forget = document.createElement('button');
      forget.className = 'text-button course-forget';
      forget.textContent = '移除进度';
      forget.title = '仅移除续听进度，保留收藏';
      forget.onclick = () => void progressAction('forget', entry.url, forget);
      item.append(pin, link, forget, time, resume, play);
    } else if (course.card) {
      const tag = document.createElement('span');
      tag.className = 'course-source';
      const saved = course.card.tabId === -1;
      tag.textContent = saved ? '自动找' : { recent: '最近', week: '课表', catalogue: '目录' }[course.card.kind];
      if (saved) {
        tag.classList.add('pending-link');
        tag.title = play.title = '已识别课次，播放前自动查找回放链接';
      }
      link.title = course.title + (saved ? '\n打开来源页面，不录音' : '\n打开回放后可收藏当前页');
      item.append(tag, link, play);
    } else item.append(pin, link, play);
    return item;
  }

  function render(): void {
    // Keep the exact group, lesson order and checkboxes the user is editing.
    if (!batch.hidden || readingDirectory) return;
    const query = search.value.trim().toLowerCase();
    const courses = new Map<string, Course>();
    for (const entry of progress.values()) {
      if (source === sourceOf(entry)) courses.set(entry.url, { url: entry.url, title: entry.title });
    }
    if (currentVideo && source === sourceOf(currentVideo)) {
      const key = progressUrl(currentVideo.url);
      if (!key || !progress.has(key) || key !== currentVideo.url) courses.set(currentVideo.url, currentVideo);
    }
    if (source === 'bilibili') for (const part of parts.values()) courses.set(part.url, part);
    // Map.set preserves recency order while using the favorite's custom name.
    for (const course of favorites.values()) {
      if (source === sourceOf(course)) courses.set(courseKey(course), course);
    }
    if (source === 'tongji') {
      const saved = catalog.filter((entry) => entry.url).map(({ title, url }) => ({ title, url }));
      const references: Course[] = [];
      for (const item of catalog) {
        if (item.url || !item.source || !item.kind) continue;
        references.push({ title: item.title, url: item.source, card: { tabId: -1, doc: '',
          key: 'saved:' + item.source + ':' + item.title, kind: item.kind, name: item.name, day: item.day } });
      }
      const direct = [...saved, ...scanned.values()];
      const slots = new Map<string, Set<string>>();
      const slot = (course: Course) => courseName(course).replace(/\s/g, '') + ':' + lessonKey(course);
      for (const course of [...courses.values(), ...direct]) {
        const url = progressUrl(course.url);
        if (url && /^\d{4}:/.test(lessonKey(course))) {
          const id = slot(course);
          const classes = slots.get(id) ?? new Set<string>();
          classes.add(teachingGroup(url));
          slots.set(id, classes);
        }
        const key = courseKey(course);
        if (!courses.has(key)) courses.set(key, course);
      }
      // The URL on a carousel card is the parent lesson. Compare the class,
      // date and period so the same card can appear on many different pages.
      const seen = new Set<string>();
      for (const course of [...cards, ...references]) {
        const card = course.card!;
        const classes = slots.get(slot(course));
        if (card.kind === 'catalogue' ? classes?.has(teachingGroup(course.url)) : classes?.size === 1) continue;
        const key = courseKey(course);
        const id = card.kind === 'catalogue' ? key : card.kind + ':' + course.title.replace(/\s/g, '');
        if (seen.has(id)) continue;
        seen.add(id);
        if (!courses.has(key)) courses.set(key, course);
      }
    }

    groups = source === 'bilibili' ? biliSeries(query, [...courses.values()], currentVideo)
      : source === 'tongji' ? findSeries(query, [...courses.values()], true) : [];
    const inFolder = new Set(groups.flatMap((series) => series.lessons));
    const preferred = activeGroup();
    const active = document.activeElement;
    const focused = active instanceof HTMLButtonElement && list.contains(active)
      ? { key: active.parentElement?.dataset.key, action: active.className } : null;
    const fragment = document.createDocumentFragment();
    if (preferred >= 0) fragment.append(folder(groups[preferred], preferred, true));
    groups.forEach((series, index) => {
      if (index !== preferred) fragment.append(folder(series, index, false));
    });
    const other = document.createElement('ul');
    for (const [key, course] of courses) {
      if (inFolder.has(course)) continue;
      if (course.card && groups.some((item) => item.name === courseName(course))) continue;
      if (!query || biliTitle(course).toLowerCase().includes(query)) other.append(row(key, course));
    }
    if (other.childElementCount) fragment.append(other);
    list.replaceChildren(fragment);
    if (focused) {
      [...list.querySelectorAll('button')].find((button) =>
        button.parentElement?.dataset.key === focused.key && button.className === focused.action)?.focus({ preventScroll: true });
    }
    empty.hidden = list.childElementCount > 0;
    help.hidden = !empty.hidden || source === 'youtube' || (source === 'tongji' && !!catalog.length);
    element('single-option').hidden = !empty.hidden;
    help.textContent = source === 'bilibili'
      ? groups.length ? '连播前请关闭 B 站自动连播，避免网站自行换 P。' : '收藏当前页可保留分 P。录音时请勿切换视频。'
      : '点课名展开课次，点「识别课程」保存在本机。';
    if (!empty.hidden && single.checked) resetSingle();
    empty.textContent = query
      ? source !== 'tongji' ? '未找到匹配的视频，请换个关键词。' : '没有匹配的课次。打开同济课程目录，再点「识别课程」。'
      : source === 'bilibili' ? '在 B 站普通视频页打开插件，或添加 BV、av 完整链接。短链请先在浏览器打开。'
      : source === 'youtube' ? '在 YouTube 视频页点「收藏当前页」，也可以直接添加视频链接。' : scanHint;
  }

  async function refreshProgress(): Promise<void> {
    try {
      const entries = await readProgress();
      const previous = [...progress.values()];
      progress = new Map(entries.map((entry) => [entry.url, entry]));
      if (!batch.hidden) return;
      if (entries.length !== previous.length || entries.some((entry, i) =>
        entry.url !== previous[i].url || entry.title !== previous[i].title)) {
        render();
        return;
      }
      // A periodic clock update should not rebuild the list under the pointer.
      for (const time of list.querySelectorAll<HTMLElement>('.course-elapsed')) {
        const entry = progress.get(time.parentElement!.dataset.key!);
        if (entry) time.textContent = elapsed(entry);
      }
    } catch {
      notify('无法读取本机续听进度，请重新打开弹窗。', true);
    }
  }

  function chosen(): Course[] {
    return groups[groupIndex].lessons.filter((course) => checked.has(course));
  }

  function syncBatch(): void {
    if (batch.hidden) return;
    const total = groups[groupIndex].lessons.length;
    const selection = chosen();
    const size = selection.length;
    const first = selection[0];
    const url = first && !first.card ? progressUrl(first.url) : null;
    // Freeze the advertised position while this course is selected. A
    // timeupdate in a tab behind the popup must not move the requested seek.
    if (url !== firstPoint?.url) {
      const entry = url && progress.get(url);
      resumeFirst.checked = false;
      firstPoint = entry && entry.seconds > 5
        ? { url: entry.url, seconds: Math.floor(entry.seconds - 5), duration: entry.duration } : undefined;
      element('resume-first-option').hidden = !firstPoint;
      if (firstPoint) element('resume-first-label').textContent =
        `首节从 ${formatTime(firstPoint.seconds)} 续录（回退 5 秒）`;
    }
    count.textContent = `已选 ${size} / ${total} ${source === 'bilibili' ? 'P' : '课次'}`;
    selectAll.textContent = size === total ? '取消全选' : '全选';
    startBatch.disabled = playDisabled || !size || !folderReady || !inputReady;
    startBatch.textContent = size ? `连播并录音 · ${size} 节` : '开始连播并录音';
  }

  function showLessons(): void {
    const fragment = document.createDocumentFragment();
    for (const course of groups[groupIndex].lessons) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked.has(course);
      input.onchange = () => {
        if (input.checked) checked.add(course);
        else checked.delete(course);
        syncBatch();
      };
      const date = document.createElement('span');
      lessonLabel(course, date);
      label.append(input, date);
      if (!course.card && progressUrl(course.url) === activeUrl()) {
        const here = document.createElement('span');
        here.textContent = '当前页';
        here.className = 'current-replay';
        label.append(here);
      }
      fragment.append(label);
    }
    lessons.replaceChildren(fragment);
    syncBatch();
  }

  function activeUrl() {
    return source === 'bilibili' ? progressUrl(currentVideo?.url ?? '') : activeReplay;
  }

  function activeGroup() {
    const url = activeUrl();
    return url ? groups.findIndex((series) => series.lessons.some((course) =>
      !course.card && progressUrl(course.url) === url)) : -1;
  }

  // The live directory is authoritative for the open class. Keep other
  // classes available, and prefer dated direct links to old home timetable rows.
  async function previewActiveClass(page: NonNullable<typeof directory>): Promise<void> {
    const reply: Awaited<ReturnType<typeof previewDirectory>> | { failure: string } | undefined =
      await chrome.runtime.sendMessage({ target: 'background', type: 'previewDirectory', ...page });
    if (!reply || 'failure' in reply) throw new Error(reply?.failure || '未能读取课程目录，请重试。');
    const index = activeGroup();
    if (!reply.length || index < 0) return;
    const live: Course[] = reply.filter((row) => !row.unavailable).map(({ title, name, key, kind, resolved }) => ({
      title, url: page.url, card: { name, key, kind, tabId: page.tabId, doc: page.doc, resolved },
    }));
    const current = [...scanned.values()].find((course) => progressUrl(course.url) === page.url);
    if (current && !reply.some((row) => row.unavailable && lessonKey({ title: row.title, url: '' }) === lessonKey(current))) {
      live.push(current);
    }
    if (!live.length) throw new Error('本班目录中暂时没有可选的回放。');
    const slots = new Set(live.map(lessonKey));
    for (const lesson of groups[index].lessons) {
      if (!lesson.card && teachingGroup(lesson.url) === teachingGroup(page.url) && slots.has(lessonKey(lesson))) live.push(lesson);
    }
    const series = findSeries('', live, true).find((group) => group.name === reply[0].name);
    if (series) groups[index] = series;
  }

  async function checkRecorder(unmute?: typeof mutedPage): Promise<void> {
    const revision = ++checkRevision;
    mutedPage = undefined;
    retryInput.textContent = '重新检查';
    inputReady = false;
    retryInput.disabled = true;
    inputStatus.dataset.tone = 'waiting';
    inputStatus.textContent = '正在检查微信录音输入…';
    syncBatch();
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (revision !== checkRevision || batch.hidden) return;
      if (unmute && (tab?.id !== unmute.id || tab.url !== unmute.url || tab.pendingUrl)) {
        throw new Error('当前页已切换，请返回课程页重新检查。');
      }
      if (tab?.mutedInfo?.muted) {
        if (tab.mutedInfo.reason === 'capture') throw new Error('当前页正在被采集，请先停止原任务。');
        if (tab.id === undefined || !tab.url?.startsWith(tongjiHome) || tab.incognito || tab.pendingUrl) {
          throw new Error('标签页已静音，请取消静音后重新检查。');
        }
        if (!unmute) {
          mutedPage = { id: tab.id, url: tab.url };
          retryInput.textContent = '取消本页静音';
          throw new Error('课程标签页已静音');
        }
        if (!(await readSettings())?.monitorVolume) {
          const result = await pausePage(tab.id, tab.url).catch(() => 'changed');
          if (['playing', 'multiple', 'changed', 'advert', 'frame'].includes(result)) {
            throw new Error('请先暂停网页中的播放，再取消本页静音。');
          }
          if (revision !== checkRevision || batch.hidden) return;
        }
        const updated = await chrome.tabs.update(tab.id, { muted: false }).catch(() => undefined);
        if (!updated || updated.mutedInfo?.muted) throw new Error('请在浏览器标签页上取消静音，再重新检查。');
        if (revision !== checkRevision || batch.hidden) return;
      }
      const reply = await chrome.runtime.sendMessage({ target: 'background', type: 'checkRecorder' });
      if (revision !== checkRevision || batch.hidden) return;
      if (!reply?.ready) throw new Error(reply?.failure || '无法连接录音助手，请检查设备设置。');
      inputReady = true;
      inputStatus.textContent = '录音输入就绪';
      inputStatus.dataset.tone = 'ready';
    } catch (error) {
      if (revision !== checkRevision || batch.hidden) return;
      const detail = error instanceof Error ? error.message : '录音助手未连接。';
      inputStatus.textContent = detail.includes('默认录音设备') && detail.includes('CABLE Output')
        ? '请在 Windows「设置 → 系统 → 声音 → 输入」选择 CABLE Output，再重新检查。' : detail;
      inputStatus.dataset.tone = 'error';
    } finally {
      if (revision === checkRevision) {
        retryInput.disabled = false;
        syncBatch();
      }
    }
  }
  retryInput.onclick = () => void checkRecorder(mutedPage);

  async function chooseSeries(index: number, button: HTMLButtonElement): Promise<void> {
    if (!groups[index] || readingDirectory || !batch.hidden) return;
    interacted = true;
    notify();
    if (source === 'tongji' && directory && activeGroup() === index) {
      readingDirectory = refresh.disabled = true;
      for (const other of list.querySelectorAll<HTMLButtonElement>('.folder-batch')) other.disabled = true;
      button.textContent = '读取中';
      syncButtons();
      try {
        await previewActiveClass(directory);
      } catch (error) {
        notify(error instanceof Error ? error.message : '读取目录失败，请重试。', true);
        return;
      } finally {
        readingDirectory = refresh.disabled = false;
        button.textContent = '连播';
        for (const other of list.querySelectorAll<HTMLButtonElement>('.folder-batch')) other.disabled = false;
        syncButtons();
      }
      if (source !== 'tongji' || !groups[index] || browser.hidden) return;
    }
    checked.clear();
    groupIndex = index;
    firstPoint = undefined;
    resumeFirst.checked = false;
    element('resume-first-option').hidden = true;
    group.textContent = groups[index].name;
    element('batch-help').textContent = source === 'bilibili'
      ? '按分 P 顺序从头录，每 P 一份笔记。请先关闭 B 站自动连播。'
      : '默认从头录，长课约每 2 小时分段，合存一份笔记。';
    header.hidden = browser.hidden = true;
    batch.hidden = false;
    element('batch-destination').append(destination);
    inputReady = false;
    resetSingle();
    lessons.scrollTop = 0;
    showLessons();
    group.focus();
    void checkRecorder();
  }
  selectAll.onclick = () => {
    const rows = groups[groupIndex].lessons;
    const all = chosen().length === rows.length;
    for (const course of rows) {
      if (all) checked.delete(course);
      else checked.add(course);
    }
    showLessons();
  };
  element('batch-back').onclick = () => {
    batch.hidden = true;
    checkRevision++;
    inputReady = false;
    message.before(destination);
    resetSingle();
    header.hidden = browser.hidden = false;
    checked.clear();
    render();
    (list.querySelectorAll<HTMLButtonElement>('.folder-batch')[groupIndex] || search).focus({ preventScroll: true });
  };
  startBatch.onclick = () => {
    const selection = chosen();
    if (selection.length && !startBatch.disabled) onBatch(groups[groupIndex].name, selection,
      resumeFirst.checked ? firstPoint : undefined);
  };

  function showSource(next: Source): void {
    if (!batch.hidden) return;
    source = next;
    tongji.setAttribute('aria-pressed', String(source === 'tongji'));
    youtube.setAttribute('aria-pressed', String(source === 'youtube'));
    bilibili.setAttribute('aria-pressed', String(source === 'bilibili'));
    home.hidden = refresh.hidden = source !== 'tongji';
    openBili.hidden = source !== 'bilibili';
    browser.hidden = false;
    form.hidden = true;
    search.value = '';
    resetSingle();
    search.placeholder = source === 'tongji' ? '搜索课程，如热工学' : source === 'bilibili' ? '搜索视频或分 P' : '搜索视频';
    list.scrollTop = 0;
    notify();
    render();
  }

  async function scan(manual = false): Promise<void> {
    refresh.disabled = true;
    for (const button of list.querySelectorAll<HTMLButtonElement>('.folder-batch')) button.disabled = true;
    refresh.textContent = manual ? '识别中…' : '查找中…';
    scanHint = '正在查找课程…';
    const failed = '无法读取同济页面，请检查网站访问权限。';
    try {
      const tabs = (await chrome.tabs.query({ url: `${tongjiHome}*`, currentWindow: true }))
        .filter((tab) => !tab.incognito && !tab.discarded && tab.id !== undefined);
      const target = tabs.find((tab) => tab.active) ?? (tabs.length === 1 ? tabs[0] : undefined);
      activeReplay = progressUrl(target?.url ?? '') ?? '';
      directory = undefined;
      if (manual) {
        if (target?.id === undefined) {
          notify(tabs.length ? '打开要识别的同济标签页，再从工具栏点「识别课程」。' : '先打开同济并登录，再点「识别课程」。', true);
          return;
        }
        const reply: Awaited<ReturnType<typeof identifyCourses>> | { failure: string } =
          await chrome.runtime.sendMessage({ target: 'background', type: 'identify', tabId: target.id });
        if (!reply || 'failure' in reply) {
          notify(reply?.failure || failed, true);
          return;
        }
        setCatalog(reply.entries);
        const current = activeReplay && reply.entries.find((row) => row.url === activeReplay);
        if (current && source === 'tongji' && !search.value.trim()) {
          search.value = current.name;
          list.scrollTop = 0;
        }
        notify(reply.found ? `已按课程保存 ${reply.found} 节。`
          : '没有识别到课次。请打开有回放的课程目录后重试。', !reply.found);
      }
      const results = await Promise.allSettled((target ? [target] : tabs)
        .map(async (tab) => {
          const [page] = await chrome.scripting.executeScript({
            target: { tabId: tab.id! }, func: scanTongji, injectImmediately: true,
          });
          const parent = parseCourse(tab.url ?? '');
          const doc = page?.documentId;
          const lessons: Course[] = [];
          if (parent && doc) {
            if (tab === target && activeReplay) directory = { tabId: tab.id!, doc, url: activeReplay };
            const [frame] = await chrome.scripting.executeScript({
              target: { tabId: tab.id!, documentIds: [doc] }, func: tongjiCards, injectImmediately: true,
            }).catch(() => []);
            for (const { key, title, kind, name, day } of frame?.result ?? []) {
              lessons.push({ title, url: parent.url, card: { tabId: tab.id!, doc, key, kind, name, day } });
            }
          }
          return { links: page?.result ?? [], lessons };
        }));
      const pages = results.filter((result) => result.status === 'fulfilled');
      scanned = readCourses(pages.flatMap((page) => page.value.links));
      cards = pages.flatMap((page) => page.value.lessons);
      scanHint = !results.length ? '① 打开同济并登录　② 点「识别课程」\n下次直接在这里选课。'
        : !pages.length ? failed : '未找到课程链接。可在课程页收藏当前页，或手动添加链接。';
    } catch {
      scanned.clear();
      cards = [];
      scanHint = failed;
    } finally {
      refresh.textContent = '识别课程';
      refresh.disabled = false;
      if (source === 'tongji') {
        render();
      }
    }
  }

  async function updateFavorites(course: Course, action: 'pin' | 'remove' | 'add'): Promise<void> {
    if (saving) return;
    current.disabled = save.disabled = saving = true;
    notify();
    try {
      // Re-read before editing so a failed initial read cannot overwrite saved courses.
      const saved = await readFavorites();
      const previous = saved.get(course.url);
      saved.delete(course.url);
      const next = [...saved.values()];
      if (action !== 'remove') {
        const rename = !form.hidden && name.value.trim();
        next.unshift(previous && !rename ? previous : course);
      }
      await chrome.storage.local.set({ [favoritesKey]: next });
      favorites = new Map(next.map((item) => [item.url, item]));
    } catch {
      notify('收藏未更新，请检查浏览器存储后重试。', true);
      return;
    } finally {
      current.disabled = save.disabled = saving = false;
    }
    if (action === 'add') {
      form.reset();
      showSource(sourceOf(course));
      notify('已收藏到本机。');
    } else {
      if (action === 'pin') list.scrollTop = 0;
      render();
    }
  }

  async function saveCurrent(): Promise<void> {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const course = parseCourse(tab?.url ?? '', tab?.title);
      if (course) await updateFavorites(course, 'add');
      else notify('请打开同济课程、B 站普通视频或 YouTube 视频后再收藏。', true);
    } catch {
      notify('无法读取当前页，请手动添加课程链接。', true);
    }
  }

  tongji.onclick = () => showSource('tongji');
  youtube.onclick = () => showSource('youtube');
  bilibili.onclick = () => showSource('bilibili');
  openBili.onclick = () => void open(biliHome);
  home.onclick = () => void open(tongjiHome);
  refresh.onclick = () => { notify(); void scan(true); };
  search.oninput = () => { notify(); list.scrollTop = 0; render(); };
  current.onclick = () => void saveCurrent();
  add.onclick = () => {
    notify();
    resetSingle();
    browser.hidden = true;
    form.hidden = false;
    url.focus();
  };
  element('cancel-course').onclick = () => {
    form.reset();
    form.hidden = true;
    browser.hidden = false;
    notify();
    add.focus();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const course = parseCourse(url.value, name.value);
    if (course) void updateFavorites(course, 'add');
    else notify(/^https?:\/\/b23\.tv\//i.test(url.value.trim())
      ? '请先在浏览器打开短链，等视频加载后点「收藏当前页」。'
      : '请用同济、B 站普通视频或 YouTube 的完整 HTTPS 链接。', true);
  };

  let progressTimer: number | undefined;
  const loadCatalog = () => void readCatalog().then(setCatalog,
    () => notify('无法读取已识别课程，请重新打开插件。', true));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && CATALOG_KEY in changes) loadCatalog();
    if (area !== 'local' || !(PROGRESS_KEY in changes)) return;
    progressTimer ??= window.setTimeout(() => {
      progressTimer = undefined;
      void refreshProgress();
    }, 180);
  });
  loadCatalog();
  window.addEventListener('focus', () => { if (!destination.hidden) void showDestination(); });
  void refreshProgress();
  void readFavorites().then((courses) => {
    favorites = courses;
    render();
  }, () => notify('无法读取本机收藏，请重新打开弹窗。', true));
  // Surface an already open video without persisting browsing history or
  // switching sources after the user has begun interacting with the popup.
  const interactedWithPopup = () => { interacted = true; };
  document.addEventListener('pointerdown', interactedWithPopup, { once: true });
  document.addEventListener('keydown', interactedWithPopup, { once: true });
  void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    const course = parseCourse(tab?.url ?? '', tab?.title);
    if (!course || sourceOf(course) === 'tongji') {
      if (!interacted && /^https:\/\/(?:(?:www|m)\.)?bilibili\.com\//i.test(tab?.url ?? '')) showSource('bilibili');
      return;
    }
    currentVideo = course;
    if (!interacted) showSource(sourceOf(course));
    else render();
    const video = biliPart(course.url);
    if (!video || tab.id === undefined || !tab.url || tab.incognito || tab.pendingUrl) return;
    void chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] }, func: scanBiliParts, args: [tab.url],
    }).then(([frame]) => {
      parts = readCourses((frame?.result ?? []).filter(item => {
        const parsed = parseCourse(item.url);
        return parsed && biliPart(parsed.url)?.id === video.id;
      }));
      if (source === 'bilibili') render();
    }).catch(() => undefined);
  }).catch(() => undefined);
  void scan();

  return (disabled) => {
    if (playDisabled === disabled) return;
    playDisabled = disabled;
    syncBatch();
    syncButtons();
  };
}
