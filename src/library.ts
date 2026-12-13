import { parseCourse, scanTongji } from './courses.js';
import type { Course } from './courses.js';
import { tongjiCards } from './tongji.js';

const favoritesKey = 'courseFavorites';
const tongjiHome = 'https://look.tongji.edu.cn/';
const isYoutube = (course: Course) => course.url.startsWith('https://www.youtube.com/');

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

export function initLibrary(onPlay: (course: Course) => void): (disabled: boolean) => void {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const tongji = element<HTMLButtonElement>('source-tongji');
  const youtube = element<HTMLButtonElement>('source-youtube');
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

  let favorites = new Map<string, Course>();
  let scanned = new Map<string, Course>();
  let cards: Course[] = [];
  let currentVideo: Course | null = null;
  let interacted = false;
  let scanHint = '正在查找课程…';
  let showYoutube = false;
  let playDisabled = true;
  let saving = false;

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

  function row(course: Course, pinned: boolean): HTMLLIElement {
    const item = document.createElement('li');
    const pin = document.createElement('button');
    pin.className = 'text-button course-pin';
    pin.textContent = pinned ? '★' : '☆';
    pin.title = pinned ? '取消收藏' : '收藏并置顶';
    pin.setAttribute('aria-label', `${pin.title} · ${course.title}`);
    pin.setAttribute('aria-pressed', String(pinned));
    pin.onclick = () => void updateFavorites(course, pinned ? 'remove' : 'pin');

    const link = document.createElement('button');
    link.className = 'course-open';
    link.textContent = course.title;
    link.title = `${course.title}\n仅打开新标签页，不录音`;
    link.onclick = async () => {
      const card = course.card;
      if (!card) return open(course.url);
      try {
        const [frame] = await chrome.scripting.executeScript({
          target: { tabId: card.tabId, documentIds: [card.doc] }, func: tongjiCards, args: [card.key],
        });
        if (!frame?.result?.length) throw new Error();
      } catch {
        notify('课表已变化，请刷新课程。', true);
      }
    };

    const play = document.createElement('button');
    play.className = 'button primary course-play';
    play.textContent = '播放并录音';
    play.setAttribute('aria-describedby', 'course-help');
    play.disabled = playDisabled;
    play.onclick = () => onPlay(course);
    if (course.card) {
      const tag = document.createElement('span');
      tag.className = 'course-source';
      tag.textContent = { recent: '最近', week: '课表', catalogue: '目录' }[course.card.kind];
      link.title = course.title + '\n打开回放后可收藏当前页';
      item.append(tag, link, play);
    } else item.append(pin, link, play);
    return item;
  }

  function render(): void {
    const query = search.value.trim().toLowerCase();
    const fragment = document.createDocumentFragment();
    const append = (course: Course, pinned: boolean) => {
      if (showYoutube !== isYoutube(course)) return;
      if (query && !course.title.toLowerCase().includes(query)) return;
      fragment.append(row(course, pinned));
    };
    if (showYoutube && currentVideo) {
      append(favorites.get(currentVideo.url) ?? currentVideo, favorites.has(currentVideo.url));
    }
    for (const course of favorites.values()) {
      if (course.url !== currentVideo?.url) append(course, true);
    }
    if (!showYoutube) {
      for (const course of scanned.values()) {
        if (!favorites.has(course.url)) append(course, false);
      }
      for (const course of cards) append(course, false);
    }
    list.replaceChildren(fragment);
    empty.hidden = list.childElementCount > 0;
    help.hidden = !empty.hidden;
    empty.textContent = query ? '未找到匹配的课程，请换个关键词。'
      : showYoutube ? '在 YouTube 视频页点「收藏当前页」，也可以直接添加视频链接。' : scanHint;
  }

  function showSource(selectYoutube: boolean): void {
    showYoutube = selectYoutube;
    tongji.setAttribute('aria-pressed', String(!showYoutube));
    youtube.setAttribute('aria-pressed', String(showYoutube));
    home.hidden = refresh.hidden = showYoutube;
    browser.hidden = false;
    form.hidden = true;
    search.value = '';
    list.scrollTop = 0;
    notify();
    render();
  }

  async function scan(manual = false): Promise<void> {
    refresh.disabled = true;
    refresh.textContent = '查找中';
    scanHint = '正在查找课程…';
    const failed = '无法读取同济页面，请检查扩展的网站访问权限后刷新。';
    try {
      const tabs = await chrome.tabs.query({ url: `${tongjiHome}*` });
      const results = await Promise.allSettled(tabs.filter((tab) => !tab.discarded && tab.id !== undefined)
        .map(async (tab) => {
          const [page] = await chrome.scripting.executeScript({
            target: { tabId: tab.id! }, func: scanTongji, injectImmediately: true,
          });
          const parent = parseCourse(tab.url ?? '');
          const doc = page?.documentId;
          const lessons: Course[] = [];
          if (parent && doc) {
            const [frame] = await chrome.scripting.executeScript({
              target: { tabId: tab.id!, documentIds: [doc] }, func: tongjiCards, injectImmediately: true,
            }).catch(() => []);
            for (const { key, title, kind, name } of frame?.result ?? []) {
              lessons.push({ title, url: parent.url, card: { tabId: tab.id!, doc, key, kind, name } });
            }
          }
          return { links: page?.result ?? [], lessons };
        }));
      const pages = results.filter((result) => result.status === 'fulfilled');
      scanned = readCourses(pages.flatMap((page) => page.value.links));
      const seen = new Set([...favorites.values(), ...scanned.values()].map((course) => course.title));
      cards = pages.flatMap((page) => page.value.lessons).filter((lesson) => {
        if (seen.has(lesson.title)) return false;
        seen.add(lesson.title);
        return true;
      });
      scanHint = !results.length ? '打开同济，登录并进入课程列表后，点「刷新」。'
        : !pages.length ? failed : '未找到课程链接。可在课程页收藏当前页，或手动添加链接。';
    } catch {
      scanned.clear();
      cards = [];
      scanHint = failed;
    } finally {
      refresh.textContent = '刷新';
      refresh.disabled = false;
      if (!showYoutube) {
        render();
        if (manual && empty.hidden && !scanned.size && !cards.length) notify(scanHint, scanHint === failed);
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
      showSource(isYoutube(course));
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
      else notify('请切换到同济课程页或 YouTube 视频页后再收藏。', true);
    } catch {
      notify('无法读取当前页，请手动添加课程链接。', true);
    }
  }

  tongji.onclick = () => showSource(false);
  youtube.onclick = () => showSource(true);
  home.onclick = () => void open(tongjiHome);
  refresh.onclick = () => { notify(); void scan(true); };
  search.oninput = () => { notify(); render(); };
  current.onclick = () => void saveCurrent();
  add.onclick = () => {
    notify();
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
    else notify('请粘贴同济课程或 YouTube 视频的 HTTPS 链接，勿使用登录链接。', true);
  };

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
    if (!course || !isYoutube(course)) return;
    currentVideo = course;
    if (!interacted) showSource(true);
    else render();
  }).catch(() => undefined);
  void scan();

  return (disabled) => {
    if (playDisabled === disabled) return;
    playDisabled = disabled;
    for (const button of list.querySelectorAll<HTMLButtonElement>('.course-play')) button.disabled = disabled;
  };
}
